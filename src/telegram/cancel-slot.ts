import type { Sql } from "../db/client.js";
import { TelegramError } from "./errors.js";

/** accepted — флаг поставлен сейчас. already — время уже стояло. none — цели нет. */
export type CancelSlotResult = "accepted" | "already" | "none";

/**
 * Одна цель: running арендатора local на живом слоте с меньшим slot_index.
 * Аргумент модели выбор не расширяет. Чужой арендатор, очередь и просроченный слот не цель.
 * SELECT материализуется: иначе Postgres заново исполняет LIMIT 1 после первой правки
 * и помечает каждый живой слот.
 */
export async function cancelLiveSlot(sql: Sql): Promise<CancelSlotResult> {
  const rows = await sql<{ freshly: boolean }[]>`
    with chosen as materialized (
      select runs.id as id, runs.cancel_requested_at as previous
      from model_slots
      join runs on runs.id = model_slots.run_id
      where runs.status = 'running'
        and runs.tenant_id = 'local'
        and model_slots.locked_until is not null
        and model_slots.locked_until >= now()
      order by model_slots.slot_index
      limit 1
      for update of runs
    )
    update runs
    set cancel_requested_at = coalesce(runs.cancel_requested_at, now())
    from chosen
    where runs.id = chosen.id
    returning (chosen.previous is null) as freshly
  `;
  const row = rows[0];
  if (row === undefined) {
    return "none";
  }
  if (row.freshly === true) {
    return "accepted";
  }
  if (row.freshly === false) {
    return "already";
  }
  throw new TelegramError("cancel_shape", "cancel result is invalid");
}
