import { Bot, type Context } from "grammy";

import { logger } from "../config.js";
import type { Sql } from "../db/client.js";
import type { DialogMessage } from "./buffer.js";
import { decimalFromSafeInteger } from "./chat-id.js";
import {
  INVALID_UPDATE_TEXT,
  partsFromMessage,
  viewFromParts,
  type ChatModelAlias,
  type RunSnapshot,
} from "./decide.js";
import { commitRunDelivery } from "./delivery.js";
import { followRun, type DeliveryMemory, type FollowDeps } from "./follow.js";
import { handleTelegramUpdate, type HandleResult, type TelegramEnqueue } from "./handle.js";
import { isUuid } from "./ids.js";

/** Лимит одного сообщения Bot API. Длинный итог уходит несколькими частями. */
const TELEGRAM_MESSAGE_LIMIT = 4096;

const ENQUEUE_FAILED_TEXT = "Не удалось принять сообщение.";

export interface FollowBridge {
  follow: (runId: string, chatId: string) => void;
}

/** Обход недоставленных итогов. createTelegramBot записывает функцию, как в followBridge. */
export interface ResumeBridge {
  resumeUndelivered: () => Promise<void>;
}

export interface TelegramBotOptions {
  token: string;
  allowedUserIds: readonly string[];
  agentId: string;
  enqueue: TelegramEnqueue;
  readRun: (runId: string) => Promise<RunSnapshot | null>;
  delivery: DeliveryMemory;
  isStopped: () => boolean;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  track: (task: Promise<void>) => void;
  fetch?: typeof fetch;
  rememberBusy?: (message: DialogMessage) => Promise<void>;
  hasPendingBuffer?: (agentId: string, chatId: bigint) => Promise<boolean>;
  findExistingRun?: (agentId: string, idempotencyKey: string) => Promise<string | null>;
  prepareDelivery?: FollowDeps["prepareDelivery"];
  releaseBuffered?: (chatId: string) => Promise<string | null>;
  followBridge?: FollowBridge;
  resumeBridge?: ResumeBridge;
  saveChatModel?: (chatId: bigint, modelAlias: ChatModelAlias) => Promise<void>;
  /** Уже созданный пул процесса. Бот второй пул не открывает. */
  sql?: Sql;
  /** Список collectSecrets. Обработчик окружение не читает. */
  secrets?: readonly string[];
}

/** grammY только переводит апдейт в чистую функцию и отправляет уже готовый текст. */
export function createTelegramBot(options: TelegramBotOptions): Bot {
  const bot = new Bot(
    options.token,
    options.fetch === undefined ? undefined : { client: { fetch: options.fetch } },
  );
  bot.catch((botError) => {
    logger.error({ err: botError.error }, "telegram update failed");
  });

  const send = (chatId: string, text: string): Promise<void> =>
    sendPlainText(bot.api, chatId, text);

  function startFollow(runId: string, chatId: string): void {
    if (options.isStopped()) {
      return;
    }
    const task = followRun(runId, chatId, deliveryDeps(runId, chatId)).catch((error: unknown) => {
      logger.error({ err: error, run_id: runId }, "telegram poll failed");
    });
    options.track(task);
  }

  function deliveryDeps(runId: string, chatId: string): FollowDeps {
    const db = options.sql;
    return {
      readRun: options.readRun,
      send,
      sleep: options.sleep,
      now: options.now,
      isStopped: options.isStopped,
      delivery: options.delivery,
      prepareDelivery: options.prepareDelivery,
      commitDelivery: db === undefined ? undefined : (sent) => commitRunDelivery(db, runId, sent),
      onSettled: async () => {
        await wakeChat(options, chatId, startFollow);
      },
    };
  }

  // Не зовёт startFollow: каждая строка ждёт свой followRun. Второй процесс бота не поднимается.
  async function resumeUndelivered(): Promise<void> {
    const db = options.sql;
    if (db === undefined) {
      return;
    }
    const rows = await db<Record<string, unknown>[]>`
      select runs.id, runs.chat_id
      from runs
      left join run_deliveries on run_deliveries.run_id = runs.id
      where runs.source = 'telegram'
        and runs.tenant_id = 'local'
        and runs.status in ('succeeded', 'failed', 'cancelled')
        and runs.chat_id is not null
        and runs.finished_at > now() - interval '11 minutes'
        and (
          run_deliveries.run_id is null
          or (run_deliveries.sent_at is null and run_deliveries.attempts < 3)
        )
      order by runs.finished_at asc
      limit 20
    `;
    let followed = 0;
    for (const row of rows) {
      if (followed >= 20 || options.isStopped()) {
        return;
      }
      const runId = row.id;
      const chatId = row.chat_id;
      // oid 20 уже строка той же формы, что update.chatId. Number() для неё не вызывается.
      if (typeof runId !== "string" || !isUuid(runId)) {
        continue;
      }
      if (typeof chatId !== "string" || chatId.length === 0) {
        continue;
      }
      followed += 1;
      try {
        await followRun(runId, chatId, deliveryDeps(runId, chatId));
      } catch (error: unknown) {
        logger.error({ err: error, run_id: runId }, "telegram recovery failed");
      }
    }
  }

  if (options.followBridge !== undefined) {
    options.followBridge.follow = startFollow;
  }
  if (options.resumeBridge !== undefined) {
    options.resumeBridge.resumeUndelivered = () => resumeUndelivered();
  }

  bot.on("message", async (ctx) => {
    await onMessage(ctx, options, startFollow);
  });
  return bot;
}

async function onMessage(
  ctx: Context,
  options: TelegramBotOptions,
  startFollow: (runId: string, chatId: string) => void,
): Promise<void> {
  const message = ctx.message;
  if (message === undefined) {
    return;
  }
  // Небезопасный chat id уже искажён JSON-числом. В такой чат не отвечаем и не ставим запуск.
  const chatId = decimalFromSafeInteger(message.chat.id);
  if (chatId === null) {
    return;
  }
  const view = viewFromParts(partsFromMessage(ctx.update.update_id, message));
  if (view === null) {
    await sendPlainText(ctx.api, chatId, INVALID_UPDATE_TEXT);
    return;
  }

  let result: HandleResult;
  try {
    result = await handleTelegramUpdate(view, {
      allowedUserIds: options.allowedUserIds,
      agentId: options.agentId,
      enqueue: options.enqueue,
      rememberBusy: options.rememberBusy,
      hasPendingBuffer: options.hasPendingBuffer,
      findExistingRun: options.findExistingRun,
      saveChatModel: options.saveChatModel,
      sql: options.sql,
      secrets: options.secrets,
    });
  } catch (error) {
    logger.error({ err: error }, "telegram enqueue failed");
    await sendPlainText(ctx.api, chatId, ENQUEUE_FAILED_TEXT);
    return;
  }

  if (result.chatId !== null && !options.isStopped()) {
    if (result.followRunId !== null) {
      startFollow(result.followRunId, result.chatId);
    } else if (result.wakeBuffer) {
      await wakeChat(options, result.chatId, startFollow);
    }
  }

  if (result.followRunId !== null) {
    logger.info({ run_id: result.followRunId }, "telegram update handled");
  }
  if (result.text !== null) {
    await sendPlainText(ctx.api, view.chatId, result.text);
  }
}

async function wakeChat(
  options: TelegramBotOptions,
  chatId: string,
  startFollow: (runId: string, chatId: string) => void,
): Promise<void> {
  if (options.releaseBuffered === undefined || options.isStopped()) {
    return;
  }
  const nextId = await options.releaseBuffered(chatId);
  if (nextId === null || options.isStopped()) {
    return;
  }
  startFollow(nextId, chatId);
}

/** parse_mode не задаётся: текст запуска не разбирается как разметка. */
async function sendPlainText(api: Context["api"], chatId: string, text: string): Promise<void> {
  if (text.length === 0) {
    return;
  }
  let offset = 0;
  while (offset < text.length) {
    const part = text.slice(offset, offset + TELEGRAM_MESSAGE_LIMIT);
    await api.sendMessage(chatId, part);
    offset += TELEGRAM_MESSAGE_LIMIT;
  }
}
