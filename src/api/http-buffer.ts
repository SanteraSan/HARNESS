import { errorCode, logger } from "../config.js";
import { redact } from "../model/redact.js";
import type { EnqueueInput, RunQueue, RunStatus } from "../contracts/types.js";
import { RUN_STATUSES } from "../contracts/types.js";
import type { Sql } from "../db/client.js";
import { parseDecimalChatId } from "./chat-id.js";
import { ApiError } from "./errors.js";

/** Потолок строк на пару агент и чат. Живой запуск в это число не входит. */
const HTTP_DIALOG_BUFFER_LIMIT = 8;

/** Пауза выпуска в процессе API. То же число, что у насоса Telegram; модуль бота не импортируется. */
export const HTTP_BUFFER_PAUSE_MS = 2_000;

const KEY_LIMIT = 200;
const MESSAGE_LIMIT = 8_000;

export interface HttpBufferEnqueueResult {
  runId: string;
  reason: "created" | "replay" | "dialog_busy";
  runStatus: RunStatus;
}

export type HttpBufferEnqueue = (input: EnqueueInput) => Promise<HttpBufferEnqueueResult>;

export interface HttpDialogPostInput {
  agentId: string;
  idempotencyKey: string;
  message: string;
  chatId: bigint | null;
}

export type HttpDialogPostOutcome =
  | {
      kind: "run";
      httpStatus: 200 | 201 | 409;
      id: string;
      reason: "created" | "replay" | "dialog_busy";
      runStatus: RunStatus;
    }
  | { kind: "buffered" }
  | { kind: "buffer_full" };

export interface ReleasedHttpDialog {
  runId: string;
  /** Десятичная строка int8. В число JS не переводится. */
  chatId: string;
}

type SaveResult = "inserted" | "exists" | "full" | "rejected";

interface BufferedRow {
  id: string;
  agentId: string;
  chatId: bigint;
  idempotencyKey: string;
  message: string;
}

export function httpBufferEnqueue(queue: RunQueue): HttpBufferEnqueue {
  return async (input) => {
    const result = await queue.enqueue(input);
    return {
      runId: result.run.id,
      reason: result.reason,
      runStatus: result.run.status,
    };
  };
}

/**
 * Порядок POST /v1/runs при непустом chat_id.
 * Пустой chat_id буфер не включает: ответ постановки как раньше.
 * dialog_busy наружу с id остаётся только если строку в буфер положить нельзя.
 */
export async function handleHttpDialogPost(
  sql: Sql,
  enqueue: HttpBufferEnqueue,
  input: HttpDialogPostInput,
): Promise<HttpDialogPostOutcome> {
  if (!isUuid(input.agentId)) {
    throw new ApiError("internal_error");
  }
  if (input.chatId === null) {
    return fromEnqueue(await enqueue(enqueueInput(input)));
  }
  const chatId = input.chatId;

  return withHttpDialogLock(sql, input.agentId, chatId, () =>
    decideHttpDialogPost(sql, enqueue, { ...input, chatId }),
  );
}

/**
 * Чтение буфера, постановка и запись строки идут под одним замком пары.
 * Иначе второй запрос успевает создать запуск по уже устаревшей проверке
 * и стереть текст, который первый запрос уже принял в буфер.
 */
async function decideHttpDialogPost(
  sql: Sql,
  enqueue: HttpBufferEnqueue,
  input: HttpDialogPostInput & { chatId: bigint },
): Promise<HttpDialogPostOutcome> {
  const existing = await findExistingRun(sql, input.agentId, input.idempotencyKey);
  if (existing !== null) {
    await deleteBufferKey(sql, input.agentId, input.idempotencyKey);
    return {
      kind: "run",
      httpStatus: 200,
      id: existing.id,
      reason: "replay",
      runStatus: existing.status,
    };
  }

  if (await findBufferKey(sql, input.agentId, input.idempotencyKey)) {
    return { kind: "buffered" };
  }

  if (await chatHasBuffer(sql, input.agentId, input.chatId)) {
    return outcomeFromSave(
      await saveHttpDialogMessage(sql, input.agentId, input.chatId, input.idempotencyKey, input.message),
    );
  }

  const result = await enqueue(enqueueInput(input));
  if (result.reason === "created" || result.reason === "replay") {
    await deleteBufferKey(sql, input.agentId, input.idempotencyKey);
    return fromEnqueue(result);
  }

  const saved = await saveHttpDialogMessage(
    sql,
    input.agentId,
    input.chatId,
    input.idempotencyKey,
    input.message,
  );
  if (saved === "rejected") {
    return fromEnqueue(result);
  }
  return outcomeFromSave(saved);
}

/**
 * Одно самое старое сообщение чата, и только когда нет queued или running.
 * created и replay снимают строку. Повторный dialog_busy её оставляет.
 * finish отсюда не вызывается.
 */
export async function releaseNextHttpDialog(
  sql: Sql,
  enqueue: HttpBufferEnqueue,
  agentId: string,
  chatId: bigint,
): Promise<ReleasedHttpDialog | null> {
  if (!isUuid(agentId)) {
    throw new ApiError("internal_error");
  }
  return withHttpDialogLock(sql, agentId, chatId, () =>
    releaseHeldHttpDialog(sql, enqueue, agentId, chatId),
  );
}

async function releaseHeldHttpDialog(
  sql: Sql,
  enqueue: HttpBufferEnqueue,
  agentId: string,
  chatId: bigint,
): Promise<ReleasedHttpDialog | null> {
  const chat = chatText(chatId);
  const chatParam = sql.types.chat_id(chat);
  const rows = await sql<Record<string, unknown>[]>`
    select id, tenant_id, agent_id, chat_id, idempotency_key, message
    from http_dialog_buffer
    where agent_id = ${agentId}
      and chat_id = ${chatParam}
    order by buffer_seq asc
    limit 1
  `;
  const raw = rows[0];
  if (raw === undefined) {
    return null;
  }

  const live = await sql<{ id: string }[]>`
    select id
    from runs
    where agent_id = ${agentId}
      and chat_id = ${chatParam}
      and status in ('queued', 'running')
    limit 1
  `;
  if (live.length > 0) {
    return null;
  }

  const row = mapBuffered(raw);
  const result = await enqueue({
    tenantId: "local",
    agentId: row.agentId,
    source: "api",
    idempotencyKey: row.idempotencyKey,
    message: row.message,
    chatId: row.chatId,
  });
  if (result.reason === "dialog_busy") {
    return null;
  }
  if (!isUuid(result.runId)) {
    throw new ApiError("internal_error");
  }
  await sql`
    delete from http_dialog_buffer
    where id = ${row.id}
  `;
  logger.info(
    {
      reason: result.reason,
      run_id: result.runId,
      idempotency_key: loggedIdempotencyKey(row.idempotencyKey),
      chat_id: row.chatId.toString(),
    },
    "http dialog released",
  );
  return { runId: result.runId, chatId: row.chatId.toString() };
}

/**
 * Цикл процесса API. Дочерний процесс не порождается, модель не вызывается.
 * Сон обрывается по abort: SIGTERM и SIGINT ставят его снаружи. finish не вызывается.
 */
export async function pumpHttpDialogBuffer(
  sql: Sql,
  enqueue: HttpBufferEnqueue,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    try {
      await releaseReadyHttpDialogs(sql, enqueue, signal);
    } catch (error) {
      logger.error({ code: errorCode(error) }, "http buffer pump failed");
    }
    if (signal.aborted) {
      return;
    }
    await sleepFor(HTTP_BUFFER_PAUSE_MS, signal);
  }
}

async function releaseReadyHttpDialogs(
  sql: Sql,
  enqueue: HttpBufferEnqueue,
  signal: AbortSignal,
): Promise<void> {
  const chats = await sql<{ agent_id: string; chat_id: string }[]>`
    select distinct agent_id, chat_id
    from http_dialog_buffer
  `;
  for (const entry of chats) {
    if (signal.aborted) {
      return;
    }
    const chatId = parseDecimalChatId(entry.chat_id);
    if (!isUuid(entry.agent_id) || chatId === null) {
      throw new ApiError("internal_error");
    }
    await releaseNextHttpDialog(sql, enqueue, entry.agent_id, chatId);
  }
}

/**
 * Замок только на пару агент и чат этого буфера. Способ замка H4-P2 он не выбирает.
 * Транзакция держит его на всё решение: чтение, постановка и запись строки.
 * Постановка идёт своим соединением и свой замок берёт сама.
 */
async function withHttpDialogLock<T>(
  sql: Sql,
  agentId: string,
  chatId: bigint,
  body: () => Promise<T>,
): Promise<T> {
  const lockKey = `http:${agentId}:${chatText(chatId)}`;
  let result!: T;
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
    result = await body();
  });
  return result;
}

/** В лог ключ попадает без шаблонов секрета. В базу пишется исходная строка. */
function loggedIdempotencyKey(idempotencyKey: string): string {
  return redact(idempotencyKey, []);
}

function outcomeFromSave(saved: SaveResult): HttpDialogPostOutcome {
  if (saved === "full") {
    return { kind: "buffer_full" };
  }
  if (saved === "rejected") {
    throw new ApiError("invalid_body");
  }
  return { kind: "buffered" };
}

function enqueueInput(input: HttpDialogPostInput): EnqueueInput {
  return {
    tenantId: "local",
    agentId: input.agentId,
    source: "api",
    idempotencyKey: input.idempotencyKey,
    message: input.message,
    chatId: input.chatId,
  };
}

function fromEnqueue(result: HttpBufferEnqueueResult): HttpDialogPostOutcome {
  if (!isUuid(result.runId) || !isRunStatus(result.runStatus)) {
    throw new ApiError("internal_error");
  }
  if (result.reason === "created") {
    return {
      kind: "run",
      httpStatus: 201,
      id: result.runId,
      reason: "created",
      runStatus: result.runStatus,
    };
  }
  if (result.reason === "replay") {
    return {
      kind: "run",
      httpStatus: 200,
      id: result.runId,
      reason: "replay",
      runStatus: result.runStatus,
    };
  }
  return {
    kind: "run",
    httpStatus: 409,
    id: result.runId,
    reason: "dialog_busy",
    runStatus: result.runStatus,
  };
}

/**
 * Вставка и подсчёт — одна транзакция.
 * Замок пары уже держит вызывающий: повторный замок с другого соединения встал бы в тупик.
 * buffer_full строку не пишет. Уже лежащий ключ текст не заменяет.
 */
async function saveHttpDialogMessage(
  sql: Sql,
  agentId: string,
  chatId: bigint,
  idempotencyKey: string,
  message: string,
): Promise<SaveResult> {
  if (!fitsBuffer(idempotencyKey, message)) {
    return "rejected";
  }
  const chat = chatText(chatId);
  try {
    return await sql.begin(async (tx) => {
      const existing = await tx<{ id: string }[]>`
        select id
        from http_dialog_buffer
        where agent_id = ${agentId}
          and idempotency_key = ${idempotencyKey}
        limit 1
      `;
      if (existing.length === 1) {
        return "exists";
      }
      const counted = await tx<{ count: number }[]>`
        select count(*)::int as count
        from http_dialog_buffer
        where agent_id = ${agentId}
          and chat_id = ${tx.types.chat_id(chat)}
      `;
      const count = counted[0]?.count;
      if (typeof count !== "number" || !Number.isSafeInteger(count)) {
        throw new ApiError("internal_error");
      }
      if (count >= HTTP_DIALOG_BUFFER_LIMIT) {
        return "full";
      }
      await tx`
        insert into http_dialog_buffer (
          tenant_id,
          agent_id,
          chat_id,
          idempotency_key,
          message
        ) values (
          'local',
          ${agentId},
          ${tx.types.chat_id(chat)},
          ${idempotencyKey},
          ${message}
        )
      `;
      return "inserted";
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return "exists";
    }
    throw error;
  }
}

async function findExistingRun(
  sql: Sql,
  agentId: string,
  idempotencyKey: string,
): Promise<{ id: string; status: RunStatus } | null> {
  const rows = await sql<{ id: string; status: string }[]>`
    select id, status
    from runs
    where agent_id = ${agentId}
      and idempotency_key = ${idempotencyKey}
    limit 1
  `;
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  if (!isUuid(row.id) || !isRunStatus(row.status)) {
    throw new ApiError("internal_error");
  }
  return { id: row.id, status: row.status };
}

async function findBufferKey(sql: Sql, agentId: string, idempotencyKey: string): Promise<boolean> {
  const rows = await sql<{ id: string }[]>`
    select id
    from http_dialog_buffer
    where agent_id = ${agentId}
      and idempotency_key = ${idempotencyKey}
    limit 1
  `;
  return rows.length === 1;
}

async function chatHasBuffer(sql: Sql, agentId: string, chatId: bigint): Promise<boolean> {
  const chat = chatText(chatId);
  const rows = await sql<{ id: string }[]>`
    select id
    from http_dialog_buffer
    where agent_id = ${agentId}
      and chat_id = ${sql.types.chat_id(chat)}
    limit 1
  `;
  return rows.length === 1;
}

async function deleteBufferKey(sql: Sql, agentId: string, idempotencyKey: string): Promise<void> {
  await sql`
    delete from http_dialog_buffer
    where agent_id = ${agentId}
      and idempotency_key = ${idempotencyKey}
  `;
}

function mapBuffered(value: Record<string, unknown>): BufferedRow {
  const id = requireText(value.id);
  if (!isUuid(id)) {
    throw new ApiError("internal_error");
  }
  const tenantId = requireText(value.tenant_id);
  if (tenantId !== "local") {
    throw new ApiError("internal_error");
  }
  const agentId = requireText(value.agent_id);
  if (!isUuid(agentId)) {
    throw new ApiError("internal_error");
  }
  const chatRaw = requireText(value.chat_id);
  const chatId = parseDecimalChatId(chatRaw);
  if (chatId === null) {
    throw new ApiError("internal_error");
  }
  const idempotencyKey = requireText(value.idempotency_key);
  const message = requireText(value.message);
  if (!fitsBuffer(idempotencyKey, message)) {
    throw new ApiError("internal_error");
  }
  return { id, agentId, chatId, idempotencyKey, message };
}

function fitsBuffer(idempotencyKey: string, message: string): boolean {
  return (
    idempotencyKey.length >= 1 &&
    idempotencyKey.length <= KEY_LIMIT &&
    message.length >= 1 &&
    message.length <= MESSAGE_LIMIT
  );
}

function chatText(chatId: bigint): string {
  if (typeof chatId !== "bigint") {
    throw new ApiError("internal_error");
  }
  const text = chatId.toString();
  if (parseDecimalChatId(text) !== chatId) {
    throw new ApiError("internal_error");
  }
  return text;
}

function requireText(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ApiError("internal_error");
  }
  return value;
}

function isRunStatus(value: string): value is RunStatus {
  for (const status of RUN_STATUSES) {
    if (status === value) {
      return true;
    }
  }
  return false;
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "23505";
}

function isUuid(value: string): boolean {
  if (value.length !== 36) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const dash = index === 8 || index === 13 || index === 18 || index === 23;
    if (dash) {
      if (code !== 45) {
        return false;
      }
      continue;
    }
    const hex =
      (code >= 48 && code <= 57) || (code >= 97 && code <= 102) || (code >= 65 && code <= 70);
    if (!hex) {
      return false;
    }
  }
  return true;
}

/** Пауза выпуска. Abort обрывает сон и не помечает запуск succeeded. */
function sleepFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(settle, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      settle();
    };
    let settled = false;
    function settle(): void {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
