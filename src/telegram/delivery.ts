import type { Sql } from "../db/client.js";
import { isTerminalStatus, outgoingText, type RunSnapshot } from "./decide.js";
import { TelegramError } from "./errors.js";
import { isUuid } from "./ids.js";

export interface DeliveryPreparation {
  /** true — запуск ещё не конечный, строку доставки не пишем. */
  pending: boolean;
  text: string | null;
}

/** Сколько попыток send уже записано. Больше трёх проверка таблицы не пускает. */
export interface DeliveryCommitResult {
  attempts: number;
}

interface DeliveryMark {
  sentAt: Date | null;
  attempts: number;
}

/**
 * Строка run_deliveries — место попыток, не факт доставки.
 * sent_at пишется только в commitRunDelivery после успешного send.
 * Конечный запуск с уже записанным sent_at или с attempts >= 3 текст не готовит.
 */
export async function prepareRunDelivery(
  sql: Sql,
  run: RunSnapshot,
): Promise<DeliveryPreparation> {
  if (!isTerminalStatus(run.status)) {
    return { pending: true, text: null };
  }
  if (!isUuid(run.id)) {
    throw new TelegramError("invalid_run_row", "run id is invalid");
  }
  const existing = await readDelivery(sql, run.id);
  if (existing !== null && (existing.sentAt !== null || existing.attempts >= 3)) {
    return { pending: false, text: null };
  }
  const text = outgoingText(run);
  if (text === null) {
    return { pending: false, text: null };
  }
  if (existing === null) {
    const inserted = await sql<{ run_id: string }[]>`
      insert into run_deliveries (run_id)
      values (${run.id})
      on conflict (run_id) do nothing
      returning run_id
    `;
    if (inserted.length === 0) {
      const again = await readDelivery(sql, run.id);
      if (again === null || again.sentAt !== null || again.attempts >= 3) {
        return { pending: false, text: null };
      }
    }
  }
  return { pending: false, text };
}

/**
 * Успешный send ставит sent_at = now() и увеличивает attempts.
 * Ошибка send оставляет sent_at пустым и увеличивает attempts, пока их меньше трёх.
 */
export async function commitRunDelivery(
  sql: Sql,
  runId: string,
  sent: boolean,
): Promise<DeliveryCommitResult> {
  if (!isUuid(runId)) {
    throw new TelegramError("invalid_run_row", "run id is invalid");
  }
  const updated = await sql<{ attempts: number }[]>`
    update run_deliveries
    set attempts = attempts + 1,
        sent_at = case when ${sent} then now() else sent_at end
    where run_id = ${runId}
      and sent_at is null
      and attempts < 3
    returning attempts
  `;
  const attempts = updated[0]?.attempts;
  if (attempts !== undefined) {
    return { attempts: requireAttempts(attempts) };
  }
  const current = await readDelivery(sql, runId);
  if (current === null) {
    throw new TelegramError("invalid_delivery", "delivery row is missing");
  }
  return { attempts: current.attempts };
}

async function readDelivery(sql: Sql, runId: string): Promise<DeliveryMark | null> {
  const rows = await sql<Record<string, unknown>[]>`
    select sent_at, attempts
    from run_deliveries
    where run_id = ${runId}
  `;
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  return {
    sentAt: requireSentAt(row.sent_at),
    attempts: requireAttempts(row.attempts),
  };
}

function requireSentAt(value: unknown): Date | null {
  if (value === null) {
    return null;
  }
  if (value instanceof Date) {
    return value;
  }
  throw new TelegramError("invalid_delivery", "delivery sent_at is invalid");
}

function requireAttempts(value: unknown): number {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 3) {
    return value;
  }
  throw new TelegramError("invalid_delivery", "delivery attempts are invalid");
}
