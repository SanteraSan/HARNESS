import { randomUUID } from "node:crypto";

import type postgres from "postgres";

import { runPayloadSchema, type RunPayload } from "../contracts/payload.js";
import type { Sql } from "../db/client.js";
import { redact } from "../model/redact.js";
import { isUuid } from "./ids.js";
import { maskPersonal, PersonalMaskRefusal } from "./personal-mask.js";

/** Ответ разметки длиннее этого не разбирается: синхронный JSON.parse не держит ход. */
const SPAN_PARSE_LIMIT = 65_536;

const PERSON_LABEL = "[PERSON]";

/** Системное сообщение разметки. Промпт клерка и фраза про инструменты сюда не входят. */
export const SPAN_SYSTEM_TEXT =
  "Найди в тексте подстроки, которые называют человека, адрес, здоровье или иной факт о человеке. Верни только JSON-массив этих подстрок. Если таких нет, верни []. Не объясняй. Не переписывай текст.";

export const CLOUD_NOT_PREPARED_TEXT = "Внешний ход не подготовлен.";

const DRAFT_STATUSES = ["pending_span", "pending_confirm", "sent", "rejected", "expired"] as const;

type DraftStatus = (typeof DRAFT_STATUSES)[number];

type ChatTypes = { chat_id: string };

/** Пул и транзакция умеют помеченный шаблон. Отдельный клиент не открывается. */
type DraftSql = postgres.Sql<ChatTypes> | postgres.TransactionSql<ChatTypes>;

export class CloudDraftError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "CloudDraftError";
    this.code = code;
  }
}

class CloudDraftBusy extends Error {
  constructor() {
    super("chat is busy");
    this.name = "CloudDraftBusy";
  }
}

export type CloudPrepareResult =
  | { kind: "busy" }
  | { kind: "created" | "replay"; runId: string };

export type CloudSendResult =
  | { kind: "busy" }
  | { kind: "not_sent" }
  | { kind: "created" | "replay"; runId: string };

export type CloudDropResult = { kind: "dropped" } | { kind: "not_sent" };

interface DraftLock {
  id: string;
  tenantId: string;
  chatId: string;
  status: DraftStatus;
  scrubbedText: string;
  fresh: boolean;
}

interface PreparedDraft {
  agentId: string;
  chatId: bigint;
  idempotencyKey: string;
  scrubbed: string;
}

interface AddressedDraft {
  agentId: string;
  chatId: bigint;
  draftId: string;
}

/**
 * Маска, затем redact. Пустой результат черновик не создаёт.
 * Исходный текст в базу и в эту строку не пишется.
 */
export function scrubCloudText(tail: string, secrets: readonly string[]): string | null {
  if (tail.length === 0 || tail.length > 8000) {
    return null;
  }
  let masked: string;
  try {
    masked = maskPersonal(tail);
  } catch (error) {
    if (error instanceof PersonalMaskRefusal) {
      return null;
    }
    throw error;
  }
  const scrubbed = redact(masked, secrets);
  if (scrubbed.length === 0 || scrubbed.length > 8000) {
    return null;
  }
  return scrubbed;
}

/**
 * Черновик и запуск разметки — одна транзакция.
 * Сначала уже существующий ключ, затем живой чат: повтор updateId не получает «чат занят».
 * Уникальный span_idempotency_key возвращает тот же запуск, а не отказ приёма.
 */
export async function prepareCloudDraft(sql: Sql, input: PreparedDraft): Promise<CloudPrepareResult> {
  requireAgent(input.agentId);
  requireKey(input.idempotencyKey);
  if (input.scrubbed.length === 0 || input.scrubbed.length > 8000) {
    throw new CloudDraftError("invalid_payload");
  }
  const chatText = chatTextOf(input.chatId);
  try {
    return await sql.begin((tx) => insertPrepared(tx, input, chatText));
  } catch (error) {
    if (error instanceof CloudDraftBusy) {
      return { kind: "busy" };
    }
    if (isUniqueViolation(error)) {
      const existing = await findRunId(sql, input.agentId, input.idempotencyKey);
      if (existing !== null) {
        return { kind: "replay", runId: existing };
      }
    }
    throw storedError(error);
  }
}

export async function sendCloudDraft(
  sql: Sql,
  input: AddressedDraft & { bufferPending: () => Promise<boolean> },
): Promise<CloudSendResult> {
  requireAgent(input.agentId);
  if (!isUuid(input.draftId)) {
    return { kind: "not_sent" };
  }
  const chatText = chatTextOf(input.chatId);
  try {
    return await sql.begin((tx) => sendLocked(tx, input, chatText));
  } catch (error) {
    if (isUniqueViolation(error)) {
      const existing = await findRunId(sql, input.agentId, `cloud:${input.draftId}`);
      if (existing !== null) {
        return { kind: "replay", runId: existing };
      }
    }
    throw storedError(error);
  }
}

/** Буфер и живой запуск /drop не смотрит. Просроченный pending становится expired. */
export async function dropCloudDraft(sql: Sql, input: AddressedDraft): Promise<CloudDropResult> {
  requireAgent(input.agentId);
  if (!isUuid(input.draftId)) {
    return { kind: "not_sent" };
  }
  const chatText = chatTextOf(input.chatId);
  try {
    return await sql.begin((tx) => dropLocked(tx, input.draftId, chatText));
  } catch (error) {
    throw storedError(error);
  }
}

/**
 * Меняет черновик только из pending_span.
 * Ответ модели в final_text не собирается: сюда возвращается фраза отказа или текст просмотра.
 */
export async function settleSpanDraft(
  sql: Sql,
  idempotencyKey: string,
  maskedText: string,
  model: { content: string | null; toolCallCount: number } | null,
  conceal: (text: string) => string,
): Promise<string> {
  requireKey(idempotencyKey);
  const replaced = replacementText(maskedText, model);
  const cleaned = replaced === null ? null : conceal(replaced);
  try {
    if (cleaned === null || cleaned.length === 0 || cleaned.length > 8000) {
      await rejectIfPending(sql, idempotencyKey);
      return CLOUD_NOT_PREPARED_TEXT;
    }
    const updated = await sql<{ id: string }[]>`
      update cloud_drafts
      set status = 'pending_confirm',
          scrubbed_text = ${cleaned}
      where span_idempotency_key = ${idempotencyKey}
        and status = 'pending_span'
        and expires_at > now()
      returning id::text as id
    `;
    const id = updated[0]?.id;
    if (id === undefined || !isUuid(id)) {
      return CLOUD_NOT_PREPARED_TEXT;
    }
    return preview(cleaned, id.toLowerCase());
  } catch (error) {
    throw storedError(error);
  }
}

/**
 * Внешний ход разрешён только у своего sent-черновика с тем же текстом.
 * Срок здесь не перепроверяется. Текст черновика в ошибку не кладётся.
 */
export async function cloudDraftAllowsTurn(
  sql: Sql,
  claimed: {
    tenantId: string;
    chatId: bigint | null;
    idempotencyKey: string;
    payload: { message: string };
  },
): Promise<boolean> {
  if (claimed.tenantId !== "local" || claimed.chatId === null) {
    return false;
  }
  const prefix = "cloud:";
  if (!claimed.idempotencyKey.startsWith(prefix)) {
    return false;
  }
  const id = claimed.idempotencyKey.slice(prefix.length);
  if (!isUuid(id)) {
    return false;
  }
  const rows = await sql<Record<string, unknown>[]>`
    select tenant_id,
           chat_id::text as chat_id,
           status,
           scrubbed_text
    from cloud_drafts
    where id = ${id.toLowerCase()}
    limit 1
  `;
  const row = rows[0];
  if (row === undefined) {
    return false;
  }
  if (row.tenant_id !== "local" || row.status !== "sent") {
    return false;
  }
  if (row.chat_id !== claimed.chatId.toString()) {
    return false;
  }
  return row.scrubbed_text === claimed.payload.message;
}

async function insertPrepared(
  tx: DraftSql,
  input: PreparedDraft,
  chatText: string,
): Promise<CloudPrepareResult> {
  const existing = await findRunId(tx, input.agentId, input.idempotencyKey, true);
  if (existing !== null) {
    return { kind: "replay", runId: existing };
  }
  if (await chatIsLive(tx, input.agentId, chatText)) {
    throw new CloudDraftBusy();
  }
  const draftId = randomUUID();
  await tx`
    insert into cloud_drafts (
      id,
      tenant_id,
      chat_id,
      span_idempotency_key,
      scrubbed_text,
      status,
      created_at,
      expires_at
    ) values (
      ${draftId},
      'local',
      ${tx.types.chat_id(chatText)},
      ${input.idempotencyKey},
      ${input.scrubbed},
      'pending_span',
      now(),
      now() + interval '10 minutes'
    )
  `;
  const runId = await insertQueuedRun(tx, {
    agentId: input.agentId,
    chatText,
    message: input.scrubbed,
    purpose: "span",
    idempotencyKey: input.idempotencyKey,
  });
  return { kind: "created", runId };
}

async function sendLocked(
  tx: DraftSql,
  input: AddressedDraft & { bufferPending: () => Promise<boolean> },
  chatText: string,
): Promise<CloudSendResult> {
  const row = await lockDraft(tx, input.draftId);
  if (row === null || !ownsDraft(row, chatText)) {
    return { kind: "not_sent" };
  }
  if (isOpenStatus(row.status) && !row.fresh) {
    await markExpired(tx, row.id, row.status);
    return { kind: "not_sent" };
  }
  if (row.status === "pending_span" || row.status === "rejected" || row.status === "expired") {
    return { kind: "not_sent" };
  }
  if (row.status === "sent") {
    const runId = await findRunId(tx, input.agentId, `cloud:${row.id}`, false);
    if (runId === null) {
      return { kind: "not_sent" };
    }
    return { kind: "replay", runId };
  }
  if (row.status !== "pending_confirm") {
    return { kind: "not_sent" };
  }
  if (await input.bufferPending()) {
    return { kind: "busy" };
  }
  if (await chatIsLive(tx, input.agentId, chatText)) {
    return { kind: "busy" };
  }
  const updated = await tx<{ scrubbed_text: string }[]>`
    update cloud_drafts
    set status = 'sent'
    where id = ${row.id}
      and status = 'pending_confirm'
      and tenant_id = 'local'
      and chat_id = ${tx.types.chat_id(chatText)}
      and expires_at > now()
    returning scrubbed_text
  `;
  const scrubbed = updated[0]?.scrubbed_text;
  if (scrubbed === undefined || scrubbed.length === 0) {
    return { kind: "not_sent" };
  }
  const runId = await insertQueuedRun(tx, {
    agentId: input.agentId,
    chatText,
    message: scrubbed,
    purpose: "cloud",
    idempotencyKey: `cloud:${row.id}`,
  });
  return { kind: "created", runId };
}

async function dropLocked(tx: DraftSql, draftId: string, chatText: string): Promise<CloudDropResult> {
  const row = await lockDraft(tx, draftId);
  if (row === null || !ownsDraft(row, chatText)) {
    return { kind: "not_sent" };
  }
  if (isOpenStatus(row.status) && !row.fresh) {
    await markExpired(tx, row.id, row.status);
    return { kind: "not_sent" };
  }
  if (row.status !== "pending_span" && row.status !== "pending_confirm") {
    return { kind: "not_sent" };
  }
  const updated = await tx<{ id: string }[]>`
    update cloud_drafts
    set status = 'rejected'
    where id = ${row.id}
      and tenant_id = 'local'
      and chat_id = ${tx.types.chat_id(chatText)}
      and status in ('pending_span', 'pending_confirm')
      and expires_at > now()
    returning id::text as id
  `;
  if (updated.length !== 1) {
    return { kind: "not_sent" };
  }
  return { kind: "dropped" };
}

async function lockDraft(tx: DraftSql, draftId: string): Promise<DraftLock | null> {
  const rows = await tx<Record<string, unknown>[]>`
    select id::text as id,
           tenant_id,
           chat_id::text as chat_id,
           status,
           scrubbed_text,
           (expires_at > now()) as fresh
    from cloud_drafts
    where id = ${draftId}
    for update
  `;
  return readDraft(rows[0]);
}

function readDraft(row: Record<string, unknown> | undefined): DraftLock | null {
  if (row === undefined) {
    return null;
  }
  const id = row.id;
  const tenantId = row.tenant_id;
  const chatId = row.chat_id;
  const status = row.status;
  const scrubbedText = row.scrubbed_text;
  const fresh = row.fresh;
  if (typeof id !== "string" || !isUuid(id)) {
    return null;
  }
  if (typeof tenantId !== "string" || tenantId.length === 0) {
    return null;
  }
  if (typeof chatId !== "string" || chatId.length === 0) {
    return null;
  }
  if (typeof status !== "string" || !isDraftStatus(status)) {
    return null;
  }
  if (typeof scrubbedText !== "string" || scrubbedText.length === 0 || scrubbedText.length > 8000) {
    return null;
  }
  if (typeof fresh !== "boolean") {
    return null;
  }
  return { id: id.toLowerCase(), tenantId, chatId, status, scrubbedText, fresh };
}

function ownsDraft(row: DraftLock, chatText: string): boolean {
  return row.tenantId === "local" && row.chatId === chatText;
}

function isOpenStatus(status: DraftStatus): boolean {
  return status === "pending_span" || status === "pending_confirm";
}

function isDraftStatus(value: string): value is DraftStatus {
  return (DRAFT_STATUSES as readonly string[]).includes(value);
}

async function markExpired(tx: DraftSql, id: string, status: DraftStatus): Promise<void> {
  await tx`
    update cloud_drafts
    set status = 'expired'
    where id = ${id}
      and status = ${status}
      and expires_at <= now()
  `;
}

async function rejectIfPending(sql: DraftSql, idempotencyKey: string): Promise<void> {
  await sql`
    update cloud_drafts
    set status = 'rejected'
    where span_idempotency_key = ${idempotencyKey}
      and status = 'pending_span'
  `;
}

async function chatIsLive(tx: DraftSql, agentId: string, chatText: string): Promise<boolean> {
  const rows = await tx<{ id: string }[]>`
    select id
    from runs
    where agent_id = ${agentId}
      and chat_id = ${tx.types.chat_id(chatText)}
      and status in ('queued', 'running')
    order by created_at asc
    for update
  `;
  return rows.length > 0;
}

async function findRunId(
  sql: DraftSql,
  agentId: string,
  key: string,
  lock = false,
): Promise<string | null> {
  const rows = lock
    ? await sql<{ id: string }[]>`
        select id::text as id
        from runs
        where agent_id = ${agentId}
          and idempotency_key = ${key}
        for update
      `
    : await sql<{ id: string }[]>`
        select id::text as id
        from runs
        where agent_id = ${agentId}
          and idempotency_key = ${key}
        limit 1
      `;
  const id = rows[0]?.id;
  if (id === undefined) {
    return null;
  }
  if (!isUuid(id)) {
    throw new CloudDraftError("invalid_run_row");
  }
  return id;
}

async function insertQueuedRun(
  tx: DraftSql,
  input: {
    agentId: string;
    chatText: string;
    message: string;
    purpose: "span" | "cloud";
    idempotencyKey: string;
  },
): Promise<string> {
  const payload = payloadOf(input.message, input.purpose);
  const inserted = await tx<{ id: string }[]>`
    insert into runs (
      tenant_id,
      agent_id,
      parent_run_id,
      source,
      status,
      priority,
      chat_id,
      payload,
      idempotency_key,
      attempt
    ) values (
      'local',
      ${input.agentId},
      ${null},
      'telegram',
      'queued',
      100,
      ${tx.types.chat_id(input.chatText)},
      ${tx.json(payload)},
      ${input.idempotencyKey},
      0
    )
    returning id::text as id
  `;
  const id = inserted[0]?.id;
  if (id === undefined || !isUuid(id)) {
    throw new CloudDraftError("invalid_run_row");
  }
  return id;
}

function payloadOf(message: string, purpose: "span" | "cloud"): RunPayload {
  const parsed = runPayloadSchema.safeParse({ message, purpose });
  if (!parsed.success) {
    throw new CloudDraftError("invalid_payload");
  }
  return parsed.data;
}

function replacementText(
  maskedText: string,
  model: { content: string | null; toolCallCount: number } | null,
): string | null {
  if (model === null || model.toolCallCount > 0 || model.content === null) {
    return null;
  }
  const parts = spanParts(maskedText, model.content);
  if (parts === null) {
    return null;
  }
  const cleaned = applySpans(maskedText, parts);
  if (cleaned === null || cleaned.length === 0 || cleaned.length > 8000) {
    return null;
  }
  return cleaned;
}

function spanParts(maskedText: string, content: string): string[] | null {
  if (content.length > SPAN_PARSE_LIMIT) {
    return null;
  }
  const trimmed = content.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length > 8000) {
    return null;
  }
  const unique: string[] = [];
  for (const item of parsed) {
    if (typeof item !== "string" || item.length === 0 || item.length > maskedText.length) {
      return null;
    }
    if (maskedText.indexOf(item) === -1) {
      return null;
    }
    if (!unique.includes(item)) {
      unique.push(item);
    }
  }
  if (rangesOverlap(maskedText, unique)) {
    return null;
  }
  return unique;
}

function rangesOverlap(text: string, parts: readonly string[]): boolean {
  const ranges: { start: number; end: number }[] = [];
  for (const part of parts) {
    const found = occurrenceRanges(text, part);
    if (found === null) {
      return true;
    }
    for (const range of found) {
      for (const previous of ranges) {
        if (range.start < previous.end && previous.start < range.end) {
          return true;
        }
      }
      ranges.push(range);
    }
  }
  return false;
}

function occurrenceRanges(text: string, part: string): { start: number; end: number }[] | null {
  if (part.length === 0) {
    return null;
  }
  const ranges: { start: number; end: number }[] = [];
  let from = 0;
  while (from <= text.length) {
    const start = text.indexOf(part, from);
    if (start === -1) {
      break;
    }
    ranges.push({ start, end: start + part.length });
    const next = start + part.length;
    if (next <= from) {
      break;
    }
    from = next;
  }
  if (ranges.length === 0) {
    return null;
  }
  return ranges;
}

/**
 * Диапазоны считаются по исходному тексту.
 * Повторный поиск по уже вставленной метке съел бы букву внутри [PERSON].
 */
function applySpans(text: string, parts: readonly string[]): string | null {
  const ranges: { start: number; end: number }[] = [];
  for (const part of parts) {
    const found = occurrenceRanges(text, part);
    if (found === null) {
      return null;
    }
    for (const range of found) {
      ranges.push(range);
    }
  }
  const ordered = [...ranges].sort((left, right) => right.start - left.start);
  let cleaned = text;
  for (const range of ordered) {
    cleaned = cleaned.slice(0, range.start) + PERSON_LABEL + cleaned.slice(range.end);
  }
  return cleaned;
}

function preview(text: string, id: string): string {
  return `${text}\nid ${id}\nПодтвердить: /send ${id}\nОтменить: /drop ${id}`;
}

function requireAgent(agentId: string): void {
  if (!isUuid(agentId)) {
    throw new CloudDraftError("invalid_agent");
  }
}

function requireKey(key: string): void {
  if (key.length < 1 || key.length > 200) {
    throw new CloudDraftError("invalid_key");
  }
}

function chatTextOf(chatId: bigint): string {
  return chatId.toString();
}

function storedError(error: unknown): CloudDraftError {
  if (error instanceof CloudDraftError) {
    return error;
  }
  return new CloudDraftError(sqlState(error));
}

function isUniqueViolation(error: unknown): boolean {
  return sqlState(error) === "23505" || sqlState(causeOf(error)) === "23505";
}

function causeOf(error: unknown): unknown {
  if (typeof error !== "object" || error === null || !("cause" in error)) {
    return undefined;
  }
  return error.cause;
}

function sqlState(error: unknown): string {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return "cloud_draft_failed";
  }
  const code = error.code;
  if (typeof code !== "string" || code.length !== 5 || !isDigits(code)) {
    return "cloud_draft_failed";
  }
  return code;
}

function isDigits(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const digit = value.charCodeAt(index);
    if (digit < 48 || digit > 57) {
      return false;
    }
  }
  return true;
}
