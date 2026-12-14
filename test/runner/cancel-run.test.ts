import { describe, expect, it } from "vitest";

import type { ChatModel, ModelInput, ModelOutput } from "../../src/contracts/types.js";
import { createRunJournal } from "../../src/journal/index.js";
import { createModelSlots, createRunQueue } from "../../src/queue/index.js";
import { OpenAICompatRunner } from "../../src/runner/index.js";
import { loadRunnerAgent, runWorker, type WorkerLoopOptions } from "../../src/worker.js";
import { sql } from "../helpers/db.js";

const AGENT_ID = "00000000-0000-4000-8000-000000000001";
const WORKER_ID = "worker-cancel";
const MODEL_TEXT = "MODEL_TEXT_MUST_NOT_LAND";

const queue = createRunQueue(sql);
const journal = createRunJournal(sql, []);

describe("cancel run", () => {
  it("должен при флаге отмены оборвать ход, записать cancelled с пустыми final_text и error и отпустить слот", async () => {
    await insertSlot();
    const created = await enqueueRun("abort-flag");
    await sql`
      update runs
      set cancel_requested_at = now()
      where id = ${created.run.id}
    `;

    await runWorker(
      options(hangUntilAbort(), {
        heartbeatSeconds: 1,
      }),
    );

    const row = await stored(created.run.id);
    expect(row.status).toBe("cancelled");
    expect(row.final_text).toBeNull();
    expect(row.error).toBeNull();
    expect(row.model_alias).toBeNull();
    expect(row.provider).toBeNull();
    expect(row.prompt_tokens).toBeNull();
    expect(row.completion_tokens).toBeNull();
    expect(row.locked_by).toBeNull();
    expect(await slotLockedBy()).toBeNull();
  });

  it("должен не записывать текст ответа модели в final_text, если флаг уже стоит к моменту финиша", async () => {
    await insertSlot();
    const created = await enqueueRun("finish-flag");
    const model: ChatModel = {
      async complete(): Promise<ModelOutput> {
        await sql`
          update runs
          set cancel_requested_at = now()
          where id = ${created.run.id}
        `;
        return {
          content: MODEL_TEXT,
          toolCalls: [],
          promptTokens: 4,
          completionTokens: 5,
          model: "agent",
        };
      },
    };

    await runWorker(
      options(model, {
        heartbeatSeconds: 3600,
      }),
    );

    const row = await stored(created.run.id);
    expect(row.status).toBe("cancelled");
    expect(row.final_text).toBeNull();
    expect(row.final_text).not.toBe(MODEL_TEXT);
    expect(row.error).toBeNull();
    expect(row.model_alias).toBeNull();
    expect(row.provider).toBeNull();
    expect(row.prompt_tokens).toBeNull();
    expect(row.completion_tokens).toBeNull();
  });

  it("должен не ставить cancelled и не ставить succeeded, если heartbeat вернул ноль строк", async () => {
    await insertSlot();
    const created = await enqueueRun("lost-flag");
    await sql`
      update runs
      set cancel_requested_at = now()
      where id = ${created.run.id}
    `;
    const model: ChatModel = {
      complete(input: ModelInput): Promise<ModelOutput> {
        return stealThenWait(created.run.id, input.signal);
      },
    };

    await runWorker(
      options(model, {
        heartbeatSeconds: 1,
      }),
    );

    const row = await stored(created.run.id);
    expect(row.status).toBe("running");
    expect(row.status).not.toBe("cancelled");
    expect(row.status).not.toBe("succeeded");
    expect(row.final_text).toBeNull();
    expect(row.error).toBeNull();
    expect(row.locked_by).toBe("intruder");
  });
});

function hangUntilAbort(): ChatModel {
  return {
    complete(input: ModelInput): Promise<ModelOutput> {
      return waitForAbort(input.signal);
    },
  };
}

function stealThenWait(runId: string, signal: AbortSignal | undefined): Promise<ModelOutput> {
  return sql`
    update runs
    set locked_by = 'intruder'
    where id = ${runId}
  `.then(() => waitForAbort(signal));
}

function waitForAbort(signal: AbortSignal | undefined): Promise<ModelOutput> {
  return new Promise((_resolve, reject) => {
    if (signal === undefined) {
      reject(new Error("signal missing"));
      return;
    }
    const fail = (): void => {
      reject(new Error("aborted"));
    };
    if (signal.aborted) {
      fail();
      return;
    }
    signal.addEventListener("abort", fail, { once: true });
  });
}

function options(
  model: ChatModel,
  patch: { heartbeatSeconds: number },
): WorkerLoopOptions {
  const controller = new AbortController();
  const runner = new OpenAICompatRunner({
    loadAgent: () => loadRunnerAgent(sql, AGENT_ID),
    fileRoot: "./workspace",
    secrets: [],
  });
  return {
    queue,
    runner,
    journal,
    model,
    tools: [],
    workerId: WORKER_ID,
    leaseSeconds: 30,
    heartbeatSeconds: patch.heartbeatSeconds,
    signal: controller.signal,
    slots: createModelSlots(sql),
    sleep(_milliseconds: number, signal: AbortSignal): Promise<void> {
      if (!signal.aborted) {
        controller.abort();
      }
      return Promise.resolve();
    },
  };
}

function enqueueRun(idempotencyKey: string) {
  return queue.enqueue({
    tenantId: "local",
    agentId: AGENT_ID,
    source: "api" as const,
    idempotencyKey,
    message: idempotencyKey,
    chatId: null,
  });
}

async function insertSlot(): Promise<void> {
  await sql`insert into model_slots (slot_index) values (1)`;
}

interface StoredRun {
  status: string;
  final_text: string | null;
  error: string | null;
  model_alias: string | null;
  provider: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  locked_by: string | null;
}

async function stored(id: string): Promise<StoredRun> {
  const rows = await sql<StoredRun[]>`
    select status, final_text, error, model_alias, provider,
           prompt_tokens, completion_tokens, locked_by
    from runs
    where id = ${id}
  `;
  const row = rows[0];
  if (row === undefined) {
    throw new Error("run is missing");
  }
  return row;
}

async function slotLockedBy(): Promise<string | null> {
  const rows = await sql<{ locked_by: string | null }[]>`
    select locked_by from model_slots where slot_index = 1
  `;
  const row = rows[0];
  if (row === undefined) {
    throw new Error("slot is missing");
  }
  return row.locked_by;
}
