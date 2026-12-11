import { logger } from "../config.js";
import { isTerminalStatus, POLL_INTERVAL_MS, POLL_LIMIT_MS, pollStep, type RunSnapshot } from "./decide.js";
import type { DeliveryCommitResult, DeliveryPreparation } from "./delivery.js";
import { TelegramError } from "./errors.js";

export interface DeliveryMemory {
  sent: ReadonlySet<string>;
}

export interface FollowDeps {
  readRun: (runId: string) => Promise<RunSnapshot | null>;
  send: (chatId: string, text: string) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  isStopped: () => boolean;
  delivery: DeliveryMemory;
  /**
   * Готовит текст конечного запуска. Отметку sent_at не пишет:
   * её пишет commitDelivery после ответа Bot API.
   */
  prepareDelivery?: (run: RunSnapshot) => Promise<DeliveryPreparation>;
  /**
   * Обязателен, если задан prepareDelivery и текст уже пора отправлять.
   * Нет функции — TelegramError delivery_commit_missing до send.
   */
  commitDelivery?: (sent: boolean) => Promise<DeliveryCommitResult>;
  /** После конечного статуса: поставить одно сообщение из буфера этого чата. */
  onSettled?: (run: RunSnapshot) => Promise<void>;
}

/**
 * Читает один запуск короткими запросами и отпускает соединение на время сна.
 * Модель этот процесс не вызывает.
 * Успешный send пишет sent_at. Ошибка повторяет тот же текст, пока attempts < 3.
 * onSettled у конечного запуска — один раз: sent_at записан, третья ошибка или срок опроса.
 */
export async function followRun(runId: string, chatId: string, deps: FollowDeps): Promise<void> {
  const started = deps.now();
  let attempted = false;
  while (!deps.isStopped()) {
    let run: RunSnapshot | null;
    try {
      run = await deps.readRun(runId);
    } catch (error) {
      logger.error({ err: error, run_id: runId }, "telegram poll read failed");
      if (
        error instanceof TelegramError ||
        deps.isStopped() ||
        deps.now() - started >= POLL_LIMIT_MS
      ) {
        return;
      }
      await deps.sleep(POLL_INTERVAL_MS);
      continue;
    }
    if (deps.isStopped()) {
      return;
    }
    if (run === null) {
      logger.info({ run_id: runId }, "telegram run missing");
      return;
    }

    if (deps.prepareDelivery !== undefined) {
      const step = await deliverPrepared(run, chatId, started, attempted, deps);
      if (step === "again") {
        attempted = true;
        continue;
      }
      if (step === "done") {
        return;
      }
    } else {
      const step = pollStep(run, deps.delivery.sent, deps.now() - started);
      if (step.text !== null) {
        deps.delivery.sent = step.delivered;
        try {
          await deps.send(chatId, step.text);
        } catch (error) {
          logger.error({ err: error, run_id: runId }, "telegram send failed");
        }
        await settle(run, deps);
        return;
      }
      deps.delivery.sent = step.delivered;
      if (!step.keepWaiting || deps.isStopped()) {
        return;
      }
      await deps.sleep(POLL_INTERVAL_MS);
      continue;
    }

    const waiting = pollStep(run, deps.delivery.sent, deps.now() - started);
    if (waiting.text !== null) {
      return;
    }
    deps.delivery.sent = waiting.delivered;
    if (!waiting.keepWaiting || deps.isStopped()) {
      return;
    }
    await deps.sleep(POLL_INTERVAL_MS);
  }
}

/**
 * "wait" — запуск ещё не конечный, опрос продолжается без send.
 * Пока статус не конечный, выход по POLL_LIMIT_MS буфер не выпускает.
 */
async function deliverPrepared(
  run: RunSnapshot,
  chatId: string,
  started: number,
  attempted: boolean,
  deps: FollowDeps,
): Promise<"done" | "again" | "wait"> {
  const prepare = deps.prepareDelivery;
  if (prepare === undefined) {
    return "wait";
  }
  if (
    attempted &&
    isTerminalStatus(run.status) &&
    deps.now() - started >= POLL_LIMIT_MS
  ) {
    remember(deps, run.id);
    await settle(run, deps);
    return "done";
  }
  if (deps.delivery.sent.has(run.id)) {
    return "done";
  }
  const prepared = await prepare(run);
  if (prepared.pending) {
    return "wait";
  }
  if (prepared.text === null) {
    remember(deps, run.id);
    await settle(run, deps);
    return "done";
  }
  if (deps.commitDelivery === undefined) {
    throw new TelegramError("delivery_commit_missing", "delivery commit is missing");
  }
  let sentOk = false;
  try {
    await deps.send(chatId, prepared.text);
    sentOk = true;
  } catch (error) {
    logger.error({ err: error, run_id: run.id }, "telegram send failed");
  }
  const committed = await deps.commitDelivery(sentOk);
  if (sentOk || committed.attempts >= 3) {
    remember(deps, run.id);
    await settle(run, deps);
    return "done";
  }
  if (deps.now() - started >= POLL_LIMIT_MS) {
    remember(deps, run.id);
    await settle(run, deps);
    return "done";
  }
  if (deps.isStopped()) {
    return "done";
  }
  await deps.sleep(POLL_INTERVAL_MS);
  return "again";
}

function remember(deps: FollowDeps, runId: string): void {
  if (deps.delivery.sent.has(runId)) {
    return;
  }
  const next = new Set(deps.delivery.sent);
  next.add(runId);
  deps.delivery.sent = next;
}

async function settle(run: RunSnapshot, deps: FollowDeps): Promise<void> {
  if (deps.onSettled === undefined) {
    return;
  }
  try {
    await deps.onSettled(run);
  } catch (error) {
    logger.error({ err: error, run_id: run.id }, "telegram buffer release failed");
  }
}
