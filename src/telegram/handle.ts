import { logger } from "../config.js";
import type { EnqueueInput } from "../contracts/types.js";
import type { Sql } from "../db/client.js";
import type { DialogMessage } from "./buffer.js";
import {
  CLOUD_BUSY_TEXT,
  CLOUD_DROPPED_TEXT,
  CLOUD_NOT_SENT_TEXT,
  BUFFER_BEHIND_TEXT,
  BUFFER_FULL_TEXT,
  decideUpdate,
  replyForBuffered,
  replyForEnqueue,
  type ChatModelAlias,
  type TelegramUpdateView,
  type UpdateDecision,
} from "./decide.js";
import {
  dropCloudDraft,
  prepareCloudDraft,
  scrubCloudText,
  sendCloudDraft,
} from "./cloud-draft.js";
import { cancelLiveSlot } from "./cancel-slot.js";
import { TelegramError } from "./errors.js";
import { isUuid } from "./ids.js";

/** M1 знает один арендатор. Постановка Telegram всегда source = telegram. */
const LOCAL_TENANT = "local";

export interface TelegramEnqueueResult {
  runId: string;
  reason: "created" | "replay" | "dialog_busy";
}

export type TelegramEnqueue = (input: EnqueueInput) => Promise<TelegramEnqueueResult>;

export interface HandleResult {
  text: string | null;
  followRunId: string | null;
  chatId: string | null;
  /**
   * Буфер уже держал хвост, а чат мог освободиться.
   * Процесс ставит самое старое сообщение, не текущее.
   */
  wakeBuffer: boolean;
}

/**
 * Ветка решает отказ, просьбу прислать текст, выбор модели или параметры enqueue.
 * Очередь вызывается в ветке enqueue. Модель отсюда не вызывается.
 * /local записывает agent и отвечает текстом процесса. Запуск не создаётся.
 * Точное /cloud отвечает текстом процесса, алиас не пишет и запуск не создаёт.
 * /cloud с текстом, /send и /drop решаются до буфера и в rememberBusy не пишутся.
 * rememberBusy есть только у бота. Без него фраза прежняя: живой запуск и то, что новый не создан.
 * HTTP в этот модуль не заходит и по-прежнему получает 409 dialog_busy.
 */
export async function handleTelegramUpdate(
  update: TelegramUpdateView,
  options: {
    allowedUserIds: readonly string[];
    agentId: string;
    enqueue: TelegramEnqueue;
    rememberBusy?: (message: DialogMessage) => Promise<void>;
    hasPendingBuffer?: (agentId: string, chatId: bigint) => Promise<boolean>;
    findExistingRun?: (agentId: string, idempotencyKey: string) => Promise<string | null>;
    saveChatModel?: (chatId: bigint, modelAlias: ChatModelAlias) => Promise<void>;
    /** Нет пула — команда черновика не превращается в обычный запуск. */
    sql?: Sql;
    secrets?: readonly string[];
  },
): Promise<HandleResult> {
  const decision = decideUpdate(update, options.allowedUserIds, options.agentId);
  if (decision.kind === "ignore") {
    return { text: null, followRunId: null, chatId: null, wakeBuffer: false };
  }
  if (decision.kind === "deny" || decision.kind === "need_text" || decision.kind === "reply") {
    return { text: decision.text, followRunId: null, chatId: null, wakeBuffer: false };
  }
  if (decision.kind === "choose_model") {
    const save = options.saveChatModel;
    if (save !== undefined) {
      await save(decision.chatId, decision.modelAlias);
    }
    return { text: decision.text, followRunId: null, chatId: null, wakeBuffer: false };
  }
  if (decision.kind === "cancel") {
    return performCancel(options.sql);
  }
  if (
    decision.kind === "cloud_prepare" ||
    decision.kind === "cloud_send" ||
    decision.kind === "cloud_drop"
  ) {
    return performCloud(update, decision, options);
  }

  const remembered = options.rememberBusy;
  const pending = options.hasPendingBuffer;
  const existingRun = options.findExistingRun;
  if (remembered !== undefined && pending !== undefined && existingRun !== undefined) {
    const existingId = await existingRun(options.agentId, decision.idempotencyKey);
    if (existingId !== null) {
      return {
        text: replyForEnqueue({ runId: existingId, reason: "replay" }),
        followRunId: existingId,
        chatId: update.chatId,
        wakeBuffer: false,
      };
    }
    if (await pending(options.agentId, decision.chatId)) {
      const saved = await rememberUnlessFull(remembered, busyMessage(decision, options.agentId));
      if (!saved) {
        return bufferFull(update.chatId);
      }
      return {
        text: BUFFER_BEHIND_TEXT,
        followRunId: null,
        chatId: update.chatId,
        wakeBuffer: true,
      };
    }
  }

  const queued = await options.enqueue({
    tenantId: LOCAL_TENANT,
    agentId: options.agentId,
    source: "telegram",
    idempotencyKey: decision.idempotencyKey,
    message: decision.message,
    chatId: decision.chatId,
  });
  if (queued.reason === "dialog_busy" && remembered !== undefined) {
    const saved = await rememberUnlessFull(remembered, busyMessage(decision, options.agentId));
    if (!saved) {
      return bufferFull(update.chatId);
    }
    logger.info({ run_id: queued.runId }, "telegram message buffered");
    return {
      text: replyForBuffered(queued.runId),
      followRunId: queued.runId,
      chatId: update.chatId,
      wakeBuffer: false,
    };
  }
  return {
    text: replyForEnqueue(queued),
    followRunId: queued.runId,
    chatId: update.chatId,
    wakeBuffer: false,
  };
}

/**
 * Отмена раньше буфера и enqueue. Второй пул не открывается.
 * Нет sql — запуск не создаётся.
 */
async function performCancel(db: Sql | undefined): Promise<HandleResult> {
  if (db === undefined) {
    throw new TelegramError("cancel_unavailable", "cancel store is unavailable");
  }
  const result = await cancelLiveSlot(db);
  if (result === "accepted") {
    return cancelReply("Отмена принята.");
  }
  if (result === "already") {
    return cancelReply("Отмена уже принята.");
  }
  return cancelReply("Отменять нечего.");
}

function cancelReply(text: string): HandleResult {
  return { text, followRunId: null, chatId: null, wakeBuffer: false };
}

function bufferFull(chatId: string | null): HandleResult {
  return { text: BUFFER_FULL_TEXT, followRunId: null, chatId, wakeBuffer: false };
}

/** false — потолок буфера, строка не записана. Прочие ошибки пробрасываются. */
async function rememberUnlessFull(
  remembered: (message: DialogMessage) => Promise<void>,
  message: DialogMessage,
): Promise<boolean> {
  try {
    await remembered(message);
    return true;
  } catch (error) {
    if (error instanceof TelegramError && error.code === "buffer_full") {
      return false;
    }
    throw error;
  }
}

type CloudDecision = Extract<
  UpdateDecision,
  { kind: "cloud_prepare" | "cloud_send" | "cloud_drop" }
>;

/**
 * Команды черновика не попадают в dialog_buffer.
 * Без sql сырой текст в обычную очередь не ставится.
 */
async function performCloud(
  update: TelegramUpdateView,
  decision: CloudDecision,
  options: {
    agentId: string;
    sql?: Sql;
    secrets?: readonly string[];
    hasPendingBuffer?: (agentId: string, chatId: bigint) => Promise<boolean>;
    findExistingRun?: (agentId: string, idempotencyKey: string) => Promise<string | null>;
  },
): Promise<HandleResult> {
  const db = options.sql;
  if (db === undefined) {
    throw new TelegramError("cloud_draft_unavailable", "cloud draft store is unavailable");
  }
  if (decision.kind === "cloud_prepare") {
    // Сначала ключ tg:{agentId}:{updateId}, как у обычной очереди.
    // Фраза занятости буфера — только если запуска с этим ключом ещё нет.
    const existingId = await existingPrepareRun(options, decision.idempotencyKey);
    if (existingId !== null) {
      return cloudReply(
        update,
        replyForEnqueue({ runId: existingId, reason: "replay" }),
        existingId,
      );
    }
    if (await bufferIsPending(options, options.agentId, decision.chatId)) {
      return cloudReply(update, CLOUD_BUSY_TEXT, null);
    }
    const scrubbed = scrubCloudText(decision.message, options.secrets ?? []);
    if (scrubbed === null) {
      return { text: null, followRunId: null, chatId: null, wakeBuffer: false };
    }
    const prepared = await prepareCloudDraft(db, {
      agentId: options.agentId,
      chatId: decision.chatId,
      idempotencyKey: decision.idempotencyKey,
      scrubbed,
    });
    if (prepared.kind === "busy") {
      return cloudReply(update, CLOUD_BUSY_TEXT, null);
    }
    const reason = prepared.kind === "created" ? "created" : "replay";
    return cloudReply(update, replyForEnqueue({ runId: prepared.runId, reason }), prepared.runId);
  }
  if (decision.kind === "cloud_send") {
    const sent = await sendCloudDraft(db, {
      agentId: options.agentId,
      chatId: decision.chatId,
      draftId: decision.draftId,
      bufferPending: () => bufferIsPending(options, options.agentId, decision.chatId),
    });
    if (sent.kind === "busy") {
      return cloudReply(update, CLOUD_BUSY_TEXT, null);
    }
    if (sent.kind === "not_sent") {
      return cloudReply(update, CLOUD_NOT_SENT_TEXT, null);
    }
    const reason = sent.kind === "created" ? "created" : "replay";
    return cloudReply(update, replyForEnqueue({ runId: sent.runId, reason }), sent.runId);
  }
  const dropped = await dropCloudDraft(db, {
    agentId: options.agentId,
    chatId: decision.chatId,
    draftId: decision.draftId,
  });
  if (dropped.kind === "dropped") {
    return cloudReply(update, CLOUD_DROPPED_TEXT, null);
  }
  return cloudReply(update, CLOUD_NOT_SENT_TEXT, null);
}

function cloudReply(update: TelegramUpdateView, text: string, followRunId: string | null): HandleResult {
  return {
    text,
    followRunId,
    chatId: update.chatId,
    wakeBuffer: false,
  };
}

async function existingPrepareRun(
  options: {
    agentId: string;
    sql?: Sql;
    findExistingRun?: (agentId: string, idempotencyKey: string) => Promise<string | null>;
  },
  idempotencyKey: string,
): Promise<string | null> {
  const lookup = options.findExistingRun;
  if (lookup !== undefined) {
    return lookup(options.agentId, idempotencyKey);
  }
  const db = options.sql;
  if (db === undefined) {
    return null;
  }
  const rows = await db<{ id: string }[]>`
    select id
    from runs
    where agent_id = ${options.agentId}
      and idempotency_key = ${idempotencyKey}
    limit 1
  `;
  const id = rows[0]?.id;
  if (id === undefined || !isUuid(id)) {
    return null;
  }
  return id;
}

function bufferIsPending(
  options: { hasPendingBuffer?: (agentId: string, chatId: bigint) => Promise<boolean> },
  agentId: string,
  chatId: bigint,
): Promise<boolean> {
  const pending = options.hasPendingBuffer;
  if (pending === undefined) {
    return Promise.resolve(false);
  }
  return pending(agentId, chatId);
}

function busyMessage(
  decision: { idempotencyKey: string; message: string; chatId: bigint },
  agentId: string,
): DialogMessage {
  return {
    tenantId: LOCAL_TENANT,
    agentId,
    chatId: decision.chatId,
    idempotencyKey: decision.idempotencyKey,
    message: decision.message,
  };
}
