import { afterEach, describe, expect, it, vi } from "vitest";

import { createApi } from "../../src/api/app.js";
import { parseDecimalChatId } from "../../src/api/chat-id.js";
import {
  handleHttpDialogPost,
  httpBufferEnqueue,
  releaseNextHttpDialog,
  type HttpBufferEnqueue,
  type HttpBufferEnqueueResult,
} from "../../src/api/http-buffer.js";
import { logger } from "../../src/config.js";
import type { EnqueueInput } from "../../src/contracts/types.js";
import { createRunQueue } from "../../src/queue/index.js";
import { sql } from "../helpers/db.js";

const TOKEN = "test-secret-value";
const AGENT_ID = "00000000-0000-4000-8000-000000000001";
const CHAT_ID = "424242424242424242";

const app = createApi({ sql, token: TOKEN });

interface HttpApp {
  request(input: string, init?: RequestInit): Promise<Response> | Response;
}

interface BufferRow {
  idempotency_key: string;
  message: string;
  chat_id: string;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("httpDialogBuffer", () => {
  it("должен при живом чате сохранить текст и ответить 202 buffered без id и без status", async () => {
    const live = await postRuns(chatBody("live-1", "первый"));
    expect(live.status).toBe(201);
    expect(await countRuns()).toBe(1);

    const saved = await postRuns(chatBody("live-2", "текст живого чата"));
    expect(saved.status).toBe(202);
    const body = await readObject(saved);
    expect(body).toEqual({ reason: "buffered" });
    expect(Object.hasOwn(body, "id")).toBe(false);
    expect(Object.hasOwn(body, "status")).toBe(false);

    const rows = await bufferRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.message).toBe("текст живого чата");
    expect(rows[0]?.idempotency_key).toBe("live-2");
    expect(rows[0]?.chat_id).toBe(CHAT_ID);
    expect(typeof rows[0]?.chat_id).toBe("string");
    expect(await countRuns()).toBe(1);
  });

  it("должен на повтор того же ключа снова отдать 202 и не создать вторую строку", async () => {
    const live = await postRuns(chatBody("repeat-live", "живой"));
    expect(live.status).toBe(201);
    const first = await postRuns(chatBody("repeat-key", "первый текст"));
    expect(first.status).toBe(202);

    const second = await postRuns(chatBody("repeat-key", "второй текст"));
    expect(second.status).toBe(202);
    expect(await readObject(second)).toEqual({ reason: "buffered" });
    expect(await countBuffer()).toBe(1);
    expect(await countRuns()).toBe(1);
  });

  it("должен не заменить текст первой строки тем же ключом", async () => {
    const live = await postRuns(chatBody("keep-live", "живой"));
    expect(live.status).toBe(201);
    const first = await postRuns(chatBody("keep-key", "исходный текст"));
    expect(first.status).toBe(202);

    const second = await postRuns(chatBody("keep-key", "подмена текста"));
    expect(second.status).toBe(202);
    const rows = await bufferRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.message).toBe("исходный текст");
    expect(rows[0]?.idempotency_key).toBe("keep-key");
  });

  it("должен девятый новый ключ ответить 409 buffer_full и не записать строку", async () => {
    const live = await postRuns(chatBody("full-live", "живой"));
    expect(live.status).toBe(201);
    for (let index = 0; index < 8; index += 1) {
      const saved = await postRuns(chatBody(`full-${index}`, `текст ${index}`));
      expect(saved.status).toBe(202);
    }
    expect(await countBuffer()).toBe(8);

    const ninth = await postRuns(chatBody("full-ninth", "девятый текст"));
    expect(ninth.status).toBe(409);
    const body = await readObject(ninth);
    expect(body).toEqual({ reason: "buffer_full" });
    expect(Object.hasOwn(body, "id")).toBe(false);
    expect(Object.hasOwn(body, "status")).toBe(false);
    expect(Object.hasOwn(body, "message")).toBe(false);
    expect(await countBuffer()).toBe(8);
    expect(await bufferKeys()).not.toContain("full-ninth");
    expect(await countRuns()).toBe(1);
  });

  it("должен ключ, уже лежащий в таблице, при восьми строках снова отдать 202", async () => {
    const live = await postRuns(chatBody("cap-live", "живой"));
    expect(live.status).toBe(201);
    for (let index = 0; index < 8; index += 1) {
      const saved = await postRuns(chatBody(`cap-${index}`, `текст ${index}`));
      expect(saved.status).toBe(202);
    }

    const again = await postRuns(chatBody("cap-0", "другой текст"));
    expect(again.status).toBe(202);
    expect(await readObject(again)).toEqual({ reason: "buffered" });
    expect(await countBuffer()).toBe(8);
    const rows = await bufferRows();
    const first = rows.find((row) => row.idempotency_key === "cap-0");
    expect(first?.message).toBe("текст 0");
  });

  it("должен ключ, у которого уже есть runs, отдать 200 replay и id и снять хвост буфера", async () => {
    const created = await postRuns(chatBody("has-run", "исходный"));
    expect(created.status).toBe(201);
    const id = requiredString((await readObject(created)).id);

    await insertBufferRow("has-run", "хвост этого ключа");
    await insertBufferRow("other-tail", "чужой хвост");

    const replay = await postRuns(chatBody("has-run", "повтор"));
    expect(replay.status).toBe(200);
    expect(await readObject(replay)).toEqual({
      id,
      reason: "replay",
      status: "queued",
    });

    const rows = await bufferRows();
    expect(rows.map((row) => row.idempotency_key)).toEqual(["other-tail"]);
    expect(rows[0]?.message).toBe("чужой хвост");
    expect(await countRuns()).toBe(1);

    const stored = await sql<{ payload: unknown }[]>`
      select payload from runs where id = ${id}
    `;
    expect(stored[0]?.payload).toEqual({ message: "исходный" });
  });

  it("должен пустой буфер и свободный чат отдать 201 и не класть строку в буфер", async () => {
    const created = await postRuns(chatBody("free-1", "свободный"));
    expect(created.status).toBe(201);
    const body = await readObject(created);
    expect(body.reason).toBe("created");
    expect(body.status).toBe("queued");
    expect(typeof body.id).toBe("string");
    expect(await countRuns()).toBe(1);
    expect(await countBuffer()).toBe(0);
  });

  it("должен выпустить самое старое с source api, когда живого запуска нет, и удалить строку", async () => {
    const live = await postRuns(chatBody("rel-live", "живой"));
    expect(live.status).toBe(201);
    const liveId = requiredString((await readObject(live)).id);
    const older = await postRuns(chatBody("rel-old", "самое старое"));
    const newer = await postRuns(chatBody("rel-new", "новее"));
    expect(older.status).toBe(202);
    expect(newer.status).toBe(202);

    await sql`update runs set status = 'succeeded' where id = ${liveId}`;

    const released = await releaseNextHttpDialog(
      sql,
      httpBufferEnqueue(createRunQueue(sql)),
      AGENT_ID,
      requiredChat(),
    );
    if (released === null) {
      throw new Error("buffer did not enqueue");
    }
    expect(released.chatId).toBe(CHAT_ID);
    expect(typeof released.chatId).toBe("string");
    expect(released.runId).not.toBe(liveId);

    const created = await sql<
      {
        source: string;
        tenant_id: string;
        status: string;
        payload: unknown;
        idempotency_key: string;
        chat_id: string;
      }[]
    >`
      select source, tenant_id, status, payload, idempotency_key, chat_id
      from runs
      where id = ${released.runId}
    `;
    expect(created).toHaveLength(1);
    expect(created[0]?.source).toBe("api");
    expect(created[0]?.tenant_id).toBe("local");
    expect(created[0]?.status).toBe("queued");
    expect(created[0]?.payload).toEqual({ message: "самое старое" });
    expect(created[0]?.idempotency_key).toBe("rel-old");
    expect(created[0]?.chat_id).toBe(CHAT_ID);
    expect(typeof created[0]?.chat_id).toBe("string");

    const left = await bufferRows();
    expect(left).toHaveLength(1);
    expect(left[0]?.idempotency_key).toBe("rel-new");
    expect(left[0]?.message).toBe("новее");
    expect(await countRuns()).toBe(2);
  });

  it("должен оставить строку, если выпуск снова получил dialog_busy", async () => {
    const live = await postRuns(chatBody("busy-live", "живой"));
    expect(live.status).toBe(201);
    const liveId = requiredString((await readObject(live)).id);
    const saved = await postRuns(chatBody("busy-key", "ждёт"));
    expect(saved.status).toBe(202);
    await sql`update runs set status = 'succeeded' where id = ${liveId}`;

    const calls: EnqueueInput[] = [];
    const enqueue: HttpBufferEnqueue = (input) => {
      calls.push(input);
      const result: HttpBufferEnqueueResult = {
        runId: "00000000-0000-4000-8000-000000000099",
        reason: "dialog_busy",
        runStatus: "queued",
      };
      return Promise.resolve(result);
    };

    const released = await releaseNextHttpDialog(sql, enqueue, AGENT_ID, requiredChat());
    expect(released).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.tenantId).toBe("local");
    expect(calls[0]?.source).toBe("api");
    expect(calls[0]?.idempotencyKey).toBe("busy-key");
    expect(calls[0]?.message).toBe("ждёт");
    expect(calls[0]?.chatId).toBe(requiredChat());

    const rows = await bufferRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.idempotency_key).toBe("busy-key");
    expect(rows[0]?.message).toBe("ждёт");
    expect(await countRuns()).toBe(1);
  });

  it("должен не писать текст сообщения в лог", async () => {
    const info = vi.spyOn(logger, "info");
    const warn = vi.spyOn(logger, "warn");
    const error = vi.spyOn(logger, "error");
    const marker = "НЕ-ПИСАТЬ-В-ЛОГ-7c1e";
    const fullMarker = "НЕ-ПИСАТЬ-ПОЛНЫЙ-7c1e";

    const live = await postRuns(chatBody("log-live", "живой"));
    expect(live.status).toBe(201);
    const saved = await postRuns(chatBody("log-key", marker));
    expect(saved.status).toBe(202);
    const secretKey = "Bearer test-secret-value";
    const masked = await postRuns(chatBody(secretKey, "секрет в ключе"));
    expect(masked.status).toBe(202);

    for (let index = 0; index < 6; index += 1) {
      const extra = await postRuns(chatBody(`log-extra-${index}`, `ряд ${index}`));
      expect(extra.status).toBe(202);
    }
    const full = await postRuns(chatBody("log-full", fullMarker));
    expect(full.status).toBe(409);
    expect(await readObject(full)).toEqual({ reason: "buffer_full" });

    const logged = JSON.stringify([info.mock.calls, warn.mock.calls, error.mock.calls]);
    expect(logged).not.toContain(marker);
    expect(logged).not.toContain(fullMarker);
    expect(logged).toContain("buffered");
    expect(logged).toContain("buffer_full");
    expect(logged).toContain("log-key");
    expect(logged).toContain(CHAT_ID);
    expect(logged).not.toContain(TOKEN);
    expect(logged).not.toContain(secretKey);
    const storedKey = await sql<{ idempotency_key: string }[]>`
      select idempotency_key
      from http_dialog_buffer
      where idempotency_key = ${secretKey}
    `;
    expect(storedKey).toEqual([{ idempotency_key: secretKey }]);
  });

  it("должен пустой chat_id не класть строку в буфер", async () => {
    const first = await postRuns({
      agent_slug: "clerk",
      idempotency_key: "no-chat-1",
      message: "без чата",
    });
    const second = await postRuns({
      agent_slug: "clerk",
      idempotency_key: "no-chat-2",
      message: "ещё без чата",
    });
    const explicitNull = await postRuns({
      agent_slug: "clerk",
      idempotency_key: "no-chat-3",
      message: "явный null",
      chat_id: null,
    });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(explicitNull.status).toBe(201);
    expect(await countRuns()).toBe(3);
    expect(await countBuffer()).toBe(0);
  });

  it("должен после buffer_full записать тот же ключ, когда место есть и запуска этого ключа нет", async () => {
    const live = await postRuns(chatBody("later-live", "живой"));
    expect(live.status).toBe(201);
    for (let index = 0; index < 8; index += 1) {
      const saved = await postRuns(chatBody(`later-${index}`, `текст ${index}`));
      expect(saved.status).toBe(202);
    }
    const refused = await postRuns(chatBody("later-key", "первый отказ"));
    expect(refused.status).toBe(409);
    expect(await bufferKeys()).not.toContain("later-key");

    await sql`
      delete from http_dialog_buffer
      where idempotency_key = ${"later-0"}
    `;
    expect(await countBuffer()).toBe(7);

    const accepted = await postRuns(chatBody("later-key", "первый отказ"));
    expect(accepted.status).toBe(202);
    expect(await readObject(accepted)).toEqual({ reason: "buffered" });
    const rows = await bufferRows();
    const stored = rows.find((row) => row.idempotency_key === "later-key");
    expect(stored?.message).toBe("первый отказ");
    expect(await countRuns()).toBe(1);
  });

  it("должен пустить только одну из двух одновременных записей на границе потолка", async () => {
    const live = await postRuns(chatBody("race-live", "живой"));
    expect(live.status).toBe(201);
    for (let index = 0; index < 7; index += 1) {
      const saved = await postRuns(chatBody(`race-${index}`, `текст ${index}`));
      expect(saved.status).toBe(202);
    }

    const pending = ["race-a", "race-b"].map((key) => postRuns(chatBody(key, key)));
    const results = await Promise.all(pending);
    const statuses = results.map((response) => response.status).sort((left, right) => left - right);
    expect(statuses).toEqual([202, 409]);
    const bodies = await Promise.all(results.map((response) => readObject(response)));
    const reasons = new Set(bodies.map((body) => body.reason));
    expect(reasons).toEqual(new Set(["buffer_full", "buffered"]));
    expect(await countBuffer()).toBe(8);
    expect(await countRuns()).toBe(1);
  });

  it("должен не пускать вторую постановку, пока первая держит замок буфера", async () => {
    const chatId = requiredChat();
    let started = 0;
    let releaseEnqueue = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseEnqueue = resolve;
    });
    const enqueue: HttpBufferEnqueue = () => {
      started += 1;
      if (started === 1) {
        return gate.then(() => ({
          runId: "00000000-0000-4000-8000-0000000000aa",
          reason: "dialog_busy" as const,
          runStatus: "running" as const,
        }));
      }
      return Promise.resolve({
        runId: "00000000-0000-4000-8000-0000000000aa",
        reason: "dialog_busy",
        runStatus: "running",
      });
    };

    const first = handleHttpDialogPost(sql, enqueue, {
      agentId: AGENT_ID,
      idempotencyKey: "lock-a",
      message: "первый",
      chatId,
    });
    await vi.waitFor(() => {
      expect(started).toBe(1);
    });
    const second = handleHttpDialogPost(sql, enqueue, {
      agentId: AGENT_ID,
      idempotencyKey: "lock-b",
      message: "второй",
      chatId,
    });
    const deadline = Date.now() + 200;
    while (Date.now() < deadline) {
      if (started > 1) {
        break;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
    }
    expect(started).toBe(1);
    releaseEnqueue();
    const outcomes = await Promise.all([first, second]);
    expect(outcomes.map((item) => item.kind).sort()).toEqual(["buffered", "buffered"]);
    expect(started).toBe(1);
    expect(await countBuffer()).toBe(2);
  });
});

function chatBody(idempotencyKey: string, message: string): Record<string, string> {
  return {
    agent_slug: "clerk",
    idempotency_key: idempotencyKey,
    message,
    chat_id: CHAT_ID,
  };
}

function postRuns(body: unknown): Promise<Response> {
  return send(app, "/v1/runs", {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function send(target: HttpApp, input: string, init?: RequestInit): Promise<Response> {
  const response = await target.request(input, init);
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  return response;
}

async function readObject(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  const value: unknown = JSON.parse(text);
  if (!isRecord(value)) {
    throw new Error("expected object");
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("expected string");
  }
  return value;
}

function requiredChat(): bigint {
  const chatId = parseDecimalChatId(CHAT_ID);
  if (chatId === null) {
    throw new Error("chat id is invalid");
  }
  return chatId;
}

async function countRuns(): Promise<number> {
  const rows = await sql<{ count: number }[]>`select count(*)::int as count from runs`;
  return requiredCount(rows[0]?.count);
}

async function countBuffer(): Promise<number> {
  const rows = await sql<{ count: number }[]>`
    select count(*)::int as count from http_dialog_buffer
  `;
  return requiredCount(rows[0]?.count);
}

function requiredCount(value: number | undefined): number {
  if (typeof value !== "number") {
    throw new Error("count missing");
  }
  return value;
}

async function bufferRows(): Promise<BufferRow[]> {
  const rows = await sql<BufferRow[]>`
    select idempotency_key, message, chat_id
    from http_dialog_buffer
    order by buffer_seq asc
  `;
  for (const row of rows) {
    if (typeof row.chat_id !== "string") {
      throw new Error("chat id must stay a string");
    }
  }
  return rows;
}

async function bufferKeys(): Promise<string[]> {
  const rows = await bufferRows();
  return rows.map((row) => row.idempotency_key);
}

async function insertBufferRow(idempotencyKey: string, message: string): Promise<void> {
  await sql`
    insert into http_dialog_buffer (
      tenant_id,
      agent_id,
      chat_id,
      idempotency_key,
      message
    ) values (
      'local',
      ${AGENT_ID},
      ${sql.types.chat_id(CHAT_ID)},
      ${idempotencyKey},
      ${message}
    )
  `;
}
