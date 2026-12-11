import { describe, expect, it } from "vitest";

import type { EnqueueInput, FinishOutcome } from "../../src/contracts/types.js";
import { createRunQueue } from "../../src/queue/index.js";
import type { TelegramUpdateView } from "../../src/telegram/decide.js";
import {
  handleTelegramUpdate,
  type TelegramEnqueue,
} from "../../src/telegram/handle.js";
import { sql } from "../helpers/db.js";

const AGENT_ID = "00000000-0000-4000-8000-000000000001";
const ALLOWED = ["7"];

const queue = createRunQueue(sql);

describe("telegram cancel", () => {
  it("должен по точному /cancel поставить cancel_requested_at запуску, который держит живой слот, ответить «Отмена принята.» и не создать строку runs", async () => {
    const held = await claimRun("hold-exact");
    await lockSlot(1, held.id, "future");
    const before = await countRuns();
    const recorded = recordingEnqueue();

    const result = await handleTelegramUpdate(textView("/cancel"), {
      allowedUserIds: ALLOWED,
      agentId: AGENT_ID,
      enqueue: recorded.enqueue,
      sql,
    });

    expect(result.text).toBe("Отмена принята.");
    expect(recorded.calls).toEqual([]);
    expect(await countRuns()).toBe(before);
    expect(await cancelAt(held.id)).not.toBeNull();
    expect((await stored(held.id)).status).toBe("running");
  });

  it("должен ответить «Отменять нечего.» когда живого слота нет, и не менять конечный запуск", async () => {
    const terminal = await claimRun("hold-terminal");
    await queue.finish(terminal.id, "holder", succeeded("итог"));
    const expired = await claimRun("hold-expired");
    await lockSlot(1, expired.id, "past");
    const foreign = await claimRun("hold-foreign", "other");
    await lockSlot(2, foreign.id, "future");
    await queue.enqueue(enqueueInput("hold-queued"));
    const before = await marks();
    const recorded = recordingEnqueue();

    const result = await handleTelegramUpdate(textView("/cancel"), {
      allowedUserIds: ALLOWED,
      agentId: AGENT_ID,
      enqueue: recorded.enqueue,
      sql,
    });

    expect(result.text).toBe("Отменять нечего.");
    expect(recorded.calls).toEqual([]);
    expect(await marks()).toEqual(before);
  });

  it("должен на повторный /cancel при уже стоящем флаге ответить «Отмена уже принята.» и не переписать время", async () => {
    const held = await claimRun("hold-again");
    await lockSlot(1, held.id, "future");
    await sql`
      update runs
      set cancel_requested_at = timestamptz '2020-01-01T00:00:00Z'
      where id = ${held.id}
    `;
    const before = await cancelAt(held.id);
    const recorded = recordingEnqueue();

    const result = await handleTelegramUpdate(textView("/cancel"), {
      allowedUserIds: ALLOWED,
      agentId: AGENT_ID,
      enqueue: recorded.enqueue,
      sql,
    });

    expect(result.text).toBe("Отмена уже принята.");
    expect(recorded.calls).toEqual([]);
    expect(before).not.toBeNull();
    expect(await cancelAt(held.id)).toBe(before);
  });

  it("должен на /cancel с хвостом ответить «Команда не принята.» и не создать запуск", async () => {
    const held = await claimRun("hold-tail");
    await lockSlot(1, held.id, "future");
    const before = await countRuns();
    const recorded = recordingEnqueue();

    const result = await handleTelegramUpdate(textView("/cancel хвост"), {
      allowedUserIds: ALLOWED,
      agentId: AGENT_ID,
      enqueue: recorded.enqueue,
      sql,
    });

    expect(result.text).toBe("Команда не принята.");
    expect(recorded.calls).toEqual([]);
    expect(await countRuns()).toBe(before);
    expect(await cancelAt(held.id)).toBeNull();
  });

  it("должен чужому пользователю ответить «Нет доступа.» и не ставить флаг", async () => {
    const held = await claimRun("hold-stranger");
    await lockSlot(1, held.id, "future");
    const before = await countRuns();
    const recorded = recordingEnqueue();

    const result = await handleTelegramUpdate(textView("/cancel", "8"), {
      allowedUserIds: ALLOWED,
      agentId: AGENT_ID,
      enqueue: recorded.enqueue,
      sql,
    });

    expect(result.text).toBe("Нет доступа.");
    expect(recorded.calls).toEqual([]);
    expect(await countRuns()).toBe(before);
    expect(await cancelAt(held.id)).toBeNull();
  });

  it("должен выбрать меньший slot_index, когда живых слота два, и не помечать второй", async () => {
    const first = await claimRun("hold-slot-1");
    const second = await claimRun("hold-slot-2");
    await lockSlot(2, second.id, "future");
    await lockSlot(1, first.id, "future");
    const recorded = recordingEnqueue();

    const result = await handleTelegramUpdate(textView("/cancel"), {
      allowedUserIds: ALLOWED,
      agentId: AGENT_ID,
      enqueue: recorded.enqueue,
      sql,
    });

    expect(result.text).toBe("Отмена принята.");
    expect(recorded.calls).toEqual([]);
    expect(await cancelAt(first.id)).not.toBeNull();
    expect(await cancelAt(second.id)).toBeNull();
    expect((await stored(second.id)).status).toBe("running");
  });
});

function textView(message: string, userId = "7"): TelegramUpdateView {
  return {
    updateId: "15",
    userId,
    chatId: "42",
    content: { type: "text", message },
  };
}

function recordingEnqueue(): { enqueue: TelegramEnqueue; calls: EnqueueInput[] } {
  const calls: EnqueueInput[] = [];
  return {
    calls,
    enqueue: (input) => {
      calls.push(input);
      return Promise.resolve({
        runId: "00000000-0000-4000-8000-000000000099",
        reason: "created",
      });
    },
  };
}

function enqueueInput(idempotencyKey: string, tenantId = "local"): EnqueueInput {
  return {
    tenantId,
    agentId: AGENT_ID,
    source: "api",
    idempotencyKey,
    message: idempotencyKey,
    chatId: null,
  };
}

async function claimRun(idempotencyKey: string, tenantId = "local"): Promise<{ id: string }> {
  const created = await queue.enqueue(enqueueInput(idempotencyKey, tenantId));
  const claimed = await queue.claimNext("holder", 60);
  if (claimed === null || claimed.id !== created.run.id) {
    throw new Error("claim is missing");
  }
  return { id: claimed.id };
}

async function lockSlot(slotIndex: number, runId: string, when: "future" | "past"): Promise<void> {
  if (when === "future") {
    await sql`
      insert into model_slots (slot_index, locked_by, locked_until, run_id)
      values (${slotIndex}, 'holder', now() + interval '5 minutes', ${runId})
    `;
    return;
  }
  await sql`
    insert into model_slots (slot_index, locked_by, locked_until, run_id)
    values (${slotIndex}, 'holder', now() - interval '1 minute', ${runId})
  `;
}

function succeeded(finalText: string): FinishOutcome {
  return {
    status: "succeeded",
    finalText,
    error: null,
    modelAlias: "agent",
    provider: "local",
    promptTokens: 1,
    completionTokens: 1,
  };
}

async function countRuns(): Promise<number> {
  const rows = await sql<{ count: number }[]>`select count(*)::int as count from runs`;
  const count = rows[0]?.count;
  if (typeof count !== "number") {
    throw new Error("count missing");
  }
  return count;
}

async function cancelAt(id: string): Promise<string | null> {
  const rows = await sql<{ cancel_requested_at: string | null }[]>`
    select cancel_requested_at::text as cancel_requested_at
    from runs
    where id = ${id}
  `;
  const value = rows[0]?.cancel_requested_at;
  if (value === undefined) {
    throw new Error("run is missing");
  }
  return value;
}

interface Mark {
  id: string;
  status: string;
  final_text: string | null;
  error: string | null;
  cancel_requested_at: string | null;
}

async function marks(): Promise<Mark[]> {
  return sql<Mark[]>`
    select id, status, final_text, error, cancel_requested_at::text as cancel_requested_at
    from runs
    order by id
  `;
}

async function stored(id: string): Promise<{ status: string }> {
  const rows = await sql<{ status: string }[]>`
    select status from runs where id = ${id}
  `;
  const row = rows[0];
  if (row === undefined) {
    throw new Error("run is missing");
  }
  return row;
}
