import { describe, expect, it } from "vitest";

import type { FinishOutcome } from "../../src/contracts/types.js";
import { createRunQueue } from "../../src/queue/index.js";
import { createTelegramBot } from "../../src/telegram/bot.js";
import { parseDecimalChatId } from "../../src/telegram/chat-id.js";
import { POLL_INTERVAL_MS, type RunSnapshot } from "../../src/telegram/decide.js";
import { commitRunDelivery, prepareRunDelivery } from "../../src/telegram/delivery.js";
import { followRun, type FollowDeps } from "../../src/telegram/follow.js";
import { readRunSnapshot } from "../../src/telegram/read-run.js";
import { sql } from "../helpers/db.js";

const AGENT_ID = "00000000-0000-4000-8000-000000000001";
const CHAT_ID = "9223372036854775807";
const TOKEN = "test-secret-value";

describe("delivery retry", () => {
  it("должен после ошибки send оставить sent_at пустым и отправить тот же текст на следующей попытке", async () => {
    const snapshot = await finishedSnapshot("retry-once");
    const sent: string[] = [];
    let failed = false;
    const settled: string[] = [];
    await followRun(snapshot.id, CHAT_ID, deps(snapshot, {
      send: (_chatId, text) => {
        sent.push(text);
        if (!failed) {
          failed = true;
          return Promise.reject(new Error("send failed"));
        }
        return Promise.resolve();
      },
      sleep: async () => {
        const row = await deliveryRow(snapshot.id);
        expect(row?.sent_at).toBeNull();
        expect(row?.attempts).toBe(1);
        expect(settled).toEqual([]);
      },
      onSettled: () => {
        settled.push("settled");
        return Promise.resolve();
      },
    }));

    expect(sent).toEqual(["итог", "итог"]);
    const row = await deliveryRow(snapshot.id);
    expect(row?.sent_at).not.toBeNull();
    expect(row?.attempts).toBe(2);
    expect(settled).toEqual(["settled"]);
    expect(await deliveryCount()).toBe(1);
  });

  it("должен после трёх ошибок send не звать send четвёртый раз и не писать sent_at", async () => {
    const snapshot = await finishedSnapshot("retry-three");
    let sends = 0;
    const sleeps: number[] = [];
    let settled = 0;
    await followRun(snapshot.id, CHAT_ID, deps(snapshot, {
      send: () => {
        sends += 1;
        return Promise.reject(new Error("send failed"));
      },
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      onSettled: () => {
        settled += 1;
        return Promise.resolve();
      },
    }));

    expect(sends).toBe(3);
    expect(sleeps).toEqual([POLL_INTERVAL_MS, POLL_INTERVAL_MS]);
    expect(settled).toBe(1);
    const row = await deliveryRow(snapshot.id);
    expect(row?.sent_at).toBeNull();
    expect(row?.attempts).toBe(3);
  });

  it("должен после нового процесса отправить итог, если sent_at пуст и attempts меньше 3", async () => {
    const snapshot = await finishedSnapshot("retry-new-open");
    await sql`
      insert into run_deliveries (run_id, attempts)
      values (${snapshot.id}, 2)
    `;
    const sent: string[] = [];
    await followRun(snapshot.id, CHAT_ID, deps(snapshot, {
      send: (_chatId, text) => {
        sent.push(text);
        return Promise.resolve();
      },
      delivery: { sent: new Set() },
    }));

    expect(sent).toEqual(["итог"]);
    const row = await deliveryRow(snapshot.id);
    expect(row?.sent_at).not.toBeNull();
    expect(row?.attempts).toBe(3);
    expect(await deliveryCount()).toBe(1);
  });

  it("должен после нового процесса не отправлять итог, если sent_at уже записан", async () => {
    const snapshot = await finishedSnapshot("retry-new-sent");
    await sql`
      insert into run_deliveries (run_id, sent_at, attempts)
      values (${snapshot.id}, now(), 1)
    `;
    const sent: string[] = [];
    await followRun(snapshot.id, CHAT_ID, deps(snapshot, {
      send: (_chatId, text) => {
        sent.push(text);
        return Promise.resolve();
      },
      delivery: { sent: new Set() },
    }));

    expect(sent).toEqual([]);
    const row = await deliveryRow(snapshot.id);
    expect(row?.sent_at).not.toBeNull();
    expect(row?.attempts).toBe(1);
    expect(await deliveryCount()).toBe(1);
  });
});

describe("resumeUndelivered", () => {
  it("должен на старте обойти только конечный telegram-запуск моложе 11 минут без успешной отметки и не подхватывать running", async () => {
    const successId = fixedId(1);
    const failedId = fixedId(2);
    const cancelledId = fixedId(3);
    const retryId = fixedId(4);
    const runningId = fixedId(5);
    const queuedId = fixedId(6);
    const staleId = fixedId(7);
    const sentId = fixedId(8);
    const exhaustedId = fixedId(9);
    const apiId = fixedId(10);
    const cronId = fixedId(11);
    const noChatId = fixedId(12);
    const foreignId = fixedId(13);
    const extraId = fixedId(14);
    const fillerIds = Array.from({ length: 16 }, (_item, index) => fixedId(20 + index));

    await insertRun({
      id: successId,
      key: "scan-success",
      source: "telegram",
      status: "succeeded",
      chatId: CHAT_ID,
      ageSeconds: 600,
      finalText: "успех",
      error: null,
    });
    await insertRun({
      id: failedId,
      key: "scan-failed",
      source: "telegram",
      status: "failed",
      chatId: CHAT_ID,
      ageSeconds: 590,
      finalText: null,
      error: "сбой",
    });
    await insertRun({
      id: cancelledId,
      key: "scan-cancelled",
      source: "telegram",
      status: "cancelled",
      chatId: CHAT_ID,
      ageSeconds: 580,
      finalText: null,
      error: null,
    });
    await insertRun({
      id: retryId,
      key: "scan-retry",
      source: "telegram",
      status: "succeeded",
      chatId: CHAT_ID,
      ageSeconds: 570,
      finalText: "повтор",
      error: null,
    });
    await sql`
      insert into run_deliveries (run_id, attempts)
      values (${retryId}, 2)
    `;
    for (let index = 0; index < fillerIds.length; index += 1) {
      const id = fillerIds[index];
      if (id === undefined) {
        throw new Error("filler id is missing");
      }
      await insertRun({
        id,
        key: `scan-filler-${index}`,
        source: "telegram",
        status: "succeeded",
        chatId: CHAT_ID,
        ageSeconds: 400 - index,
        finalText: `ряд-${String(index + 1).padStart(2, "0")}`,
        error: null,
      });
    }
    await insertRun({
      id: extraId,
      key: "scan-extra",
      source: "telegram",
      status: "succeeded",
      chatId: CHAT_ID,
      ageSeconds: 1,
      finalText: "лишний",
      error: null,
    });
    await insertRun({
      id: runningId,
      key: "scan-running",
      source: "telegram",
      status: "running",
      chatId: CHAT_ID,
      ageSeconds: null,
      finalText: "живой",
      error: null,
    });
    await insertRun({
      id: queuedId,
      key: "scan-queued",
      source: "telegram",
      status: "queued",
      chatId: CHAT_ID,
      ageSeconds: null,
      finalText: "очередь",
      error: null,
    });
    await insertRun({
      id: staleId,
      key: "scan-stale",
      source: "telegram",
      status: "succeeded",
      chatId: CHAT_ID,
      ageSeconds: 12 * 60,
      finalText: "старый",
      error: null,
    });
    await insertRun({
      id: sentId,
      key: "scan-sent",
      source: "telegram",
      status: "succeeded",
      chatId: CHAT_ID,
      ageSeconds: 30,
      finalText: "уже",
      error: null,
    });
    await sql`
      insert into run_deliveries (run_id, sent_at, attempts)
      values (${sentId}, now(), 1)
    `;
    await insertRun({
      id: exhaustedId,
      key: "scan-exhausted",
      source: "telegram",
      status: "succeeded",
      chatId: CHAT_ID,
      ageSeconds: 40,
      finalText: "исчерпан",
      error: null,
    });
    await sql`
      insert into run_deliveries (run_id, attempts)
      values (${exhaustedId}, 3)
    `;
    await insertRun({
      id: apiId,
      key: "scan-api",
      source: "api",
      status: "succeeded",
      chatId: CHAT_ID,
      ageSeconds: 50,
      finalText: "апи",
      error: null,
    });
    await insertRun({
      id: cronId,
      key: "scan-cron",
      source: "cron",
      status: "succeeded",
      chatId: CHAT_ID,
      ageSeconds: 60,
      finalText: "крон",
      error: null,
    });
    await insertRun({
      id: noChatId,
      key: "scan-no-chat",
      source: "telegram",
      status: "succeeded",
      chatId: null,
      ageSeconds: 70,
      finalText: "без-чата",
      error: null,
    });
    await insertRun({
      id: foreignId,
      key: "scan-foreign",
      source: "telegram",
      status: "succeeded",
      chatId: CHAT_ID,
      ageSeconds: 80,
      finalText: "чужой",
      error: null,
      tenantId: "other",
    });

    const bodies: string[] = [];
    const readIds: string[] = [];
    let active = 0;
    let maxActive = 0;
    let tracked = 0;
    const resumeBridge = {
      resumeUndelivered: (): Promise<void> => Promise.reject(new Error("resume was not installed")),
    };
    createTelegramBot({
      token: TOKEN,
      allowedUserIds: ["7"],
      agentId: AGENT_ID,
      enqueue: () => Promise.resolve({ runId: successId, reason: "created" }),
      readRun: async (runId) => {
        active += 1;
        if (active > maxActive) {
          maxActive = active;
        }
        readIds.push(runId);
        try {
          return await readRunSnapshot(sql, runId);
        } finally {
          active -= 1;
        }
      },
      delivery: { sent: new Set() },
      isStopped: () => false,
      sleep: () => Promise.reject(new Error("sleep")),
      now: () => 0,
      track: () => {
        tracked += 1;
      },
      fetch: (_input, init) => {
        bodies.push(typeof init?.body === "string" ? init.body : "");
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              result: {
                message_id: 2,
                date: 1,
                chat: { id: 1, type: "private" },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      },
      prepareDelivery: (run) => prepareRunDelivery(sql, run),
      sql,
      resumeBridge,
    });

    await resumeBridge.resumeUndelivered();

    const sent = bodies.map(parseSend);
    const fillerTexts = fillerIds.map((_id, index) => `ряд-${String(index + 1).padStart(2, "0")}`);
    expect(sent.map((item) => item.text)).toEqual([
      "успех",
      "Запуск не выполнен. сбой",
      "Запуск отменён.",
      "повтор",
      ...fillerTexts,
    ]);
    expect(sent.every((item) => item.chatId === CHAT_ID)).toBe(true);
    expect(typeof sent[0]?.chatId).toBe("string");
    expect(readIds).toEqual([successId, failedId, cancelledId, retryId, ...fillerIds]);
    expect(readIds).not.toContain(runningId);
    expect(maxActive).toBe(1);
    expect(tracked).toBe(0);

    const opened = await deliveryRow(successId);
    expect(opened?.sent_at).not.toBeNull();
    expect(opened?.attempts).toBe(1);
    expect(await deliveryRow(extraId)).toBeNull();
    expect(await deliveryRow(runningId)).toBeNull();
    const already = await deliveryRow(sentId);
    expect(already?.sent_at).not.toBeNull();
    expect(already?.attempts).toBe(1);
    const exhausted = await deliveryRow(exhaustedId);
    expect(exhausted?.sent_at).toBeNull();
    expect(exhausted?.attempts).toBe(3);
  });

  it("должен продолжить обход, если разбор одной строки бросил ошибку", async () => {
    const brokenId = fixedId(80);
    const okId = fixedId(81);
    await insertRun({
      id: brokenId,
      key: "scan-broken",
      source: "telegram",
      status: "succeeded",
      chatId: CHAT_ID,
      ageSeconds: 100,
      finalText: "сломанный",
      error: null,
    });
    await insertRun({
      id: okId,
      key: "scan-ok",
      source: "telegram",
      status: "succeeded",
      chatId: CHAT_ID,
      ageSeconds: 40,
      finalText: "целый",
      error: null,
    });

    const bodies: string[] = [];
    const resumeBridge = {
      resumeUndelivered: (): Promise<void> => Promise.reject(new Error("resume was not installed")),
    };
    createTelegramBot({
      token: TOKEN,
      allowedUserIds: ["7"],
      agentId: AGENT_ID,
      enqueue: () => Promise.resolve({ runId: okId, reason: "created" }),
      readRun: (runId) => readRunSnapshot(sql, runId),
      delivery: { sent: new Set() },
      isStopped: () => false,
      sleep: () => Promise.resolve(),
      now: () => 0,
      track: () => undefined,
      fetch: (_input, init) => {
        bodies.push(typeof init?.body === "string" ? init.body : "");
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              result: {
                message_id: 2,
                date: 1,
                chat: { id: 1, type: "private" },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      },
      prepareDelivery: (run) => {
        if (run.id === brokenId) {
          return Promise.reject(new Error("prepare failed"));
        }
        return prepareRunDelivery(sql, run);
      },
      sql,
      resumeBridge,
    });

    await resumeBridge.resumeUndelivered();
    const sent = bodies.map(parseSend);
    expect(sent.map((item) => item.text)).toEqual(["целый"]);
    expect(await deliveryRow(brokenId)).toBeNull();
    expect((await deliveryRow(okId))?.sent_at).not.toBeNull();
  });
});

function deps(snapshot: RunSnapshot, patch: Partial<FollowDeps> & Pick<FollowDeps, "send">): FollowDeps {
  return {
    readRun: patch.readRun ?? (() => Promise.resolve(snapshot)),
    send: patch.send,
    sleep: patch.sleep ?? (() => Promise.reject(new Error("sleep"))),
    now: patch.now ?? (() => 0),
    isStopped: patch.isStopped ?? (() => false),
    delivery: patch.delivery ?? { sent: new Set() },
    prepareDelivery: patch.prepareDelivery ?? ((run) => prepareRunDelivery(sql, run)),
    commitDelivery: patch.commitDelivery ?? ((sent) => commitRunDelivery(sql, snapshot.id, sent)),
    onSettled: patch.onSettled,
  };
}

async function finishedSnapshot(key: string): Promise<RunSnapshot> {
  const queue = createRunQueue(sql);
  const chatId = parseDecimalChatId(CHAT_ID);
  if (chatId === null) {
    throw new Error("chat id");
  }
  const created = await queue.enqueue({
    tenantId: "local",
    agentId: AGENT_ID,
    source: "telegram",
    idempotencyKey: key,
    message: "скажи итог",
    chatId,
  });
  const claimed = await queue.claimNext("delivery-worker", 30);
  if (claimed === null || claimed.id !== created.run.id) {
    throw new Error("claim returned no run");
  }
  const outcome: FinishOutcome = {
    status: "succeeded",
    finalText: "итог",
    error: null,
    modelAlias: "agent",
    provider: "local",
    promptTokens: null,
    completionTokens: null,
  };
  const finished = await queue.finish(claimed.id, "delivery-worker", outcome);
  if (!finished) {
    throw new Error("finish failed");
  }
  const snapshot = await readRunSnapshot(sql, created.run.id);
  if (snapshot === null) {
    throw new Error("run snapshot is missing");
  }
  return snapshot;
}

interface DeliveryMark {
  sent_at: Date | null;
  attempts: number;
}

async function deliveryRow(runId: string): Promise<DeliveryMark | null> {
  const rows = await sql<DeliveryMark[]>`
    select sent_at, attempts
    from run_deliveries
    where run_id = ${runId}
  `;
  return rows[0] ?? null;
}

async function deliveryCount(): Promise<number> {
  const rows = await sql<{ count: number }[]>`
    select count(*)::int as count from run_deliveries
  `;
  const count = rows[0]?.count;
  if (count === undefined) {
    throw new Error("count is missing");
  }
  return count;
}

function fixedId(n: number): string {
  return `00000000-0000-4000-8000-${(0x1000 + n).toString(16).padStart(12, "0")}`;
}

interface InsertRun {
  id: string;
  key: string;
  source: "api" | "telegram" | "cron";
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  chatId: string | null;
  ageSeconds: number | null;
  finalText: string | null;
  error: string | null;
  tenantId?: string;
}

async function insertRun(input: InsertRun): Promise<void> {
  const tenantId = input.tenantId ?? "local";
  const chatId = input.chatId === null ? null : sql.types.chat_id(input.chatId);
  if (input.ageSeconds === null) {
    await sql`
      insert into runs (
        id,
        tenant_id,
        agent_id,
        source,
        status,
        payload,
        idempotency_key,
        chat_id,
        final_text,
        error
      ) values (
        ${input.id},
        ${tenantId},
        ${AGENT_ID},
        ${input.source},
        ${input.status},
        ${sql.json({ message: "текст" })},
        ${input.key},
        ${chatId},
        ${input.finalText},
        ${input.error}
      )
    `;
    return;
  }
  await sql`
    insert into runs (
      id,
      tenant_id,
      agent_id,
      source,
      status,
      payload,
      idempotency_key,
      chat_id,
      final_text,
      error,
      finished_at
    ) values (
      ${input.id},
      ${tenantId},
      ${AGENT_ID},
      ${input.source},
      ${input.status},
      ${sql.json({ message: "текст" })},
      ${input.key},
      ${chatId},
      ${input.finalText},
      ${input.error},
      now() - make_interval(secs => ${input.ageSeconds})
    )
  `;
}

function parseSend(body: string): { chatId: string; text: string } {
  const parsed: unknown = JSON.parse(body);
  if (!isRecord(parsed) || !Object.hasOwn(parsed, "chat_id") || !Object.hasOwn(parsed, "text")) {
    throw new Error("send body");
  }
  const chatId = parsed.chat_id;
  const text = parsed.text;
  if (typeof chatId !== "string" || typeof text !== "string") {
    throw new Error("send body");
  }
  return { chatId, text };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
