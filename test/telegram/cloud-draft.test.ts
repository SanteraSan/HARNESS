import { randomUUID } from "node:crypto";

import { type Update, type UserFromGetMe } from "grammy/types";
import { beforeEach, describe, expect, it } from "vitest";

import { createRunQueue } from "../../src/queue/index.js";
import { createTelegramBot } from "../../src/telegram/bot.js";
import {
  hasPendingDialog,
  releaseNextBuffered,
  saveDialogMessage,
} from "../../src/telegram/buffer.js";
import { viewFromParts, type TelegramUpdateView } from "../../src/telegram/decide.js";
import { handleTelegramUpdate, type TelegramEnqueue } from "../../src/telegram/handle.js";
import { sql } from "../helpers/db.js";

const AGENT_ID = "00000000-0000-4000-8000-000000000001";
const CHAT = 42n;
const OTHER_CHAT = 43n;
const ALLOWED = ["7"];
const BUSY_TEXT = "Чат занят. Внешний ход не начат.";
const NOT_SENT_TEXT = "Черновик не отправлен.";
const DROPPED_TEXT = "Черновик отменён.";
const NOT_ACCEPTED_TEXT = "Команда не принята.";
const TOO_LONG_TEXT = "Сообщение длиннее 8000 символов.";
const ALREADY_TEXT = "Этот запуск уже есть.";

const queue = createRunQueue(sql);

describe("cloud draft commands", () => {
  beforeEach(async () => {
    const tables = await sql<{ name: string | null }[]>`
      select to_regclass('public.cloud_drafts')::text as name
    `;
    if (tables[0]?.name !== null) {
      await sql`delete from cloud_drafts`;
    }
  });

  it("должен при занятом чате не писать черновик и не класть сырой текст в очередь", async () => {
    const live = await send("обычный вопрос", "3100");
    expect(live.followRunId).not.toBeNull();

    const raw = "/cloud Иван, телефон +7 (999) 123-45-67";
    const cloud = await send(raw, "3101");

    expect(cloud.text).toBe(BUSY_TEXT);
    expect(cloud.followRunId).toBeNull();
    expect(cloud.wakeBuffer).toBe(false);
    expect(await countDrafts()).toBe(0);
    expect(await countBuffer()).toBe(0);
    const messages = await runMessages();
    expect(messages).toEqual(["обычный вопрос"]);
    expect(messages.join("\n")).not.toContain("+7");
    expect(messages.join("\n")).not.toContain("999");
    expect(messages.join("\n")).not.toContain("/cloud");
  });

  it("должен повтор того же updateId вернуть тот же запуск разметки и не создать второй черновик", async () => {
    const message = "/cloud\nповтор хвоста";
    const first = await send(message, "3201");
    const second = await send(message, "3201");

    expect(first.followRunId).not.toBeNull();
    expect(second.followRunId).toBe(first.followRunId);
    expect(await countDrafts()).toBe(1);
    expect(await countRunsByKey(`tg:${AGENT_ID}:3201`)).toBe(1);
    const draft = await draftByKey(`tg:${AGENT_ID}:3201`);
    expect(draft.status).toBe("pending_span");
    expect(draft.scrubbed_text).toBe("повтор хвоста");
  });

  it("должен удалить из dialog_buffer строку, которая начинается с /cloud, и не поставить её в очередь", async () => {
    const chatId = CHAT;
    await saveDialogMessage(sql, {
      tenantId: "local",
      agentId: AGENT_ID,
      chatId,
      idempotencyKey: "buffered-cloud",
      message: "/cloud сырой текст",
    });
    await saveDialogMessage(sql, {
      tenantId: "local",
      agentId: AGENT_ID,
      chatId,
      idempotencyKey: "buffered-next",
      message: "следующий вопрос",
    });

    const released = await releaseNextBuffered(sql, enqueue, AGENT_ID, chatId);

    expect(released).not.toBeNull();
    expect(await bufferMessages()).toEqual([]);
    const messages = await runMessages();
    expect(messages).toEqual(["следующий вопрос"]);
    expect(messages.join("\n")).not.toContain("/cloud");
  });

  it("должен на /cloud с двумя пробелами ответить «Команда не принята.» и не создать запуск", async () => {
    const rejected = [
      "/cloud  два",
      "/cloud\n\nдва",
      "/cloud\tдва",
      "/cloud@bot два",
      "/send",
      "/drop",
      "/send 00000000-0000-4000-8000-0000000000aa хвост",
      "/drop 00000000-0000-4000-8000-0000000000aa хвост",
    ];
    for (const message of rejected) {
      const result = await send(message, String(3300 + rejected.indexOf(message)));
      expect(result.text).toBe(NOT_ACCEPTED_TEXT);
      expect(result.followRunId).toBeNull();
    }
    expect(await countRuns()).toBe(0);
    expect(await countBuffer()).toBe(0);
    expect(await countDrafts()).toBe(0);
  });

  it("должен на сообщение длиннее 8000 символов ответить «Сообщение длиннее 8000 символов.» до маски", async () => {
    const text = `/cloud +7 (999) 123-45-67 ${"я".repeat(8000)}`;
    expect(text.length).toBeGreaterThan(8000);

    const result = await send(text, "3401");

    expect(result.text).toBe(TOO_LONG_TEXT);
    expect(result.followRunId).toBeNull();
    expect(await countRuns()).toBe(0);
    expect(await countBuffer()).toBe(0);
    expect(await countDrafts()).toBe(0);
    const stored = (await runMessages()).join("\n");
    expect(stored).not.toContain("999");
    expect(stored).not.toContain("[PHONE]");
  });

  it("должен по первому /drop своего живого pending_span и pending_confirm поставить rejected и ответить «Черновик отменён.»", async () => {
    const spanId = await insertDraft({ status: "pending_span", text: "разметка" });
    const confirmId = await insertDraft({ status: "pending_confirm", text: "просмотр" });

    const span = await send(`/drop ${spanId}`, "3501");
    const confirm = await send(`/drop ${confirmId}`, "3502");

    expect(span.text).toBe(DROPPED_TEXT);
    expect(confirm.text).toBe(DROPPED_TEXT);
    expect(span.followRunId).toBeNull();
    expect(confirm.followRunId).toBeNull();
    expect((await draftById(spanId)).status).toBe("rejected");
    expect((await draftById(confirmId)).status).toBe("rejected");
    expect(await countRuns()).toBe(0);
  });

  it("должен решить /cloud, /send и /drop до буфера и не писать их в dialog_buffer", async () => {
    let remembered = 0;
    const pending = {
      ...options(),
      hasPendingBuffer: () => Promise.resolve(true),
      rememberBusy: () => {
        remembered += 1;
        return Promise.resolve();
      },
    };
    const cloud = await handleTelegramUpdate(textView("/cloud текст для буфера", "3601", 42), pending);
    const sendCommand = await handleTelegramUpdate(
      textView("/send 00000000-0000-4000-8000-0000000000ab", "3602", 42),
      pending,
    );
    const drop = await handleTelegramUpdate(
      textView("/drop 00000000-0000-4000-8000-0000000000ac", "3603", 42),
      pending,
    );

    expect(remembered).toBe(0);
    expect(cloud.text).toBe(BUSY_TEXT);
    expect(cloud.wakeBuffer).toBe(false);
    expect(sendCommand.text).toBe(NOT_SENT_TEXT);
    expect(drop.text).toBe(NOT_SENT_TEXT);
    expect(await bufferMessages()).toEqual([]);
    expect(await countRuns()).toBe(0);
    expect(await countDrafts()).toBe(0);
  });

  it("должен при непустом буфере на /send своего живого pending_confirm ответить «Чат занят. Внешний ход не начат.», а на иной /send ответить «Черновик не отправлен.»", async () => {
    await saveDialogMessage(sql, {
      tenantId: "local",
      agentId: AGENT_ID,
      chatId: CHAT,
      idempotencyKey: "tail-send",
      message: "хвост чата",
    });
    const liveId = await insertDraft({ status: "pending_confirm", text: "живой просмотр" });
    const spanId = await insertDraft({ status: "pending_span", text: "ещё разметка" });

    const live = await send(`/send ${liveId}`, "3701");
    const other = await send(`/send ${randomUUID()}`, "3702");
    const span = await send(`/send ${spanId}`, "3703");

    expect(live.text).toBe(BUSY_TEXT);
    expect(other.text).toBe(NOT_SENT_TEXT);
    expect(span.text).toBe(NOT_SENT_TEXT);
    expect((await draftById(liveId)).status).toBe("pending_confirm");
    expect((await draftById(spanId)).status).toBe("pending_span");
    expect(await countRunsByKey(`cloud:${liveId}`)).toBe(0);
    expect(await bufferMessages()).toEqual(["хвост чата"]);
  });

  it("должен просроченный /drop поставить expired и ответить «Черновик не отправлен.»", async () => {
    const spanId = await insertDraft({
      status: "pending_span",
      text: "старая разметка",
      expiresIn: "past",
    });
    const confirmId = await insertDraft({
      status: "pending_confirm",
      text: "старый просмотр",
      expiresIn: "past",
    });

    const span = await send(`/drop ${spanId}`, "3801");
    const confirm = await send(`/drop ${confirmId}`, "3802");

    expect(span.text).toBe(NOT_SENT_TEXT);
    expect(confirm.text).toBe(NOT_SENT_TEXT);
    expect((await draftById(spanId)).status).toBe("expired");
    expect((await draftById(confirmId)).status).toBe("expired");
    expect(await countRuns()).toBe(0);
  });

  it("должен по /drop статуса sent ответить «Черновик не отправлен.» и не менять запуск cloud:{id}", async () => {
    const draftId = await insertDraft({ status: "sent", text: "уже ушло" });
    const created = await queue.enqueue({
      tenantId: "local",
      agentId: AGENT_ID,
      source: "telegram",
      idempotencyKey: `cloud:${draftId}`,
      message: "уже ушло",
      chatId: CHAT,
      purpose: "cloud",
    });
    const before = await runSnapshot(created.run.id);

    const dropped = await send(`/drop ${draftId}`, "3901");
    const after = await runSnapshot(created.run.id);

    expect(dropped.text).toBe(NOT_SENT_TEXT);
    expect(dropped.followRunId).toBeNull();
    expect(after).toEqual(before);
    expect((await draftById(draftId)).status).toBe("sent");
    expect(await countRunsByKey(`cloud:${draftId}`)).toBe(1);
  });

  it("должен по /send при занятом чате оставить pending_confirm и ответить «Чат занят. Внешний ход не начат.»", async () => {
    const live = await send("живой вопрос", "4000");
    expect(live.followRunId).not.toBeNull();
    const draftId = await insertDraft({ status: "pending_confirm", text: "подтверждённый" });

    const cloud = await send(`/send ${draftId}`, "4001");

    expect(cloud.text).toBe(BUSY_TEXT);
    expect(cloud.followRunId).toBeNull();
    expect((await draftById(draftId)).status).toBe("pending_confirm");
    expect(await countRunsByKey(`cloud:${draftId}`)).toBe(0);
  });

  it("должен повторным /send вернуть тот же запуск", async () => {
    const draftId = await insertDraft({ status: "pending_confirm", text: "повтор отправки" });
    const first = await send(`/send ${draftId.toUpperCase()}`, "4101");
    const second = await send(`/send ${draftId}`, "4102");

    expect(first.followRunId).not.toBeNull();
    expect(first.text).toBe(`Запуск принят. ${first.followRunId}`);
    expect(second.followRunId).toBe(first.followRunId);
    expect(second.text).toBe(`${ALREADY_TEXT} ${first.followRunId}`);
    expect(await countRunsByKey(`cloud:${draftId}`)).toBe(1);
    expect((await draftById(draftId)).status).toBe("sent");
    const payload = await runPayload(first.followRunId ?? "");
    expect(payload).toEqual({ message: "повтор отправки", purpose: "cloud" });
  });

  it("должен на чужой, неизвестный и просроченный черновик ответить «Черновик не отправлен.» и не вызвать модель", async () => {
    const foreignId = await insertDraft({
      status: "pending_confirm",
      text: "чужой чат",
      chatId: OTHER_CHAT,
    });
    const expiredId = await insertDraft({
      status: "pending_confirm",
      text: "просрочен",
      expiresIn: "past",
    });
    const unknownId = randomUUID();

    const foreign = await send(`/send ${foreignId}`, "4201");
    const unknown = await send(`/send ${unknownId}`, "4202");
    const expired = await send(`/send ${expiredId}`, "4203");

    expect(foreign.text).toBe(NOT_SENT_TEXT);
    expect(unknown.text).toBe(NOT_SENT_TEXT);
    expect(expired.text).toBe(NOT_SENT_TEXT);
    expect(foreign.followRunId).toBeNull();
    expect(unknown.followRunId).toBeNull();
    expect(expired.followRunId).toBeNull();
    expect((await draftById(foreignId)).status).toBe("pending_confirm");
    expect((await draftById(expiredId)).status).toBe("expired");
    expect(await countRuns()).toBe(0);
    expect(await countDrafts()).toBe(2);
  });

  it("должен из опций бота передать в handleTelegramUpdate уже созданный пул и список секретов и не бросить cloud_draft_unavailable", async () => {
    const sent: string[] = [];
    const secrets = ["test-secret-value"] as const;
    const bot = createTelegramBot({
      token: "test-secret-value",
      allowedUserIds: ALLOWED,
      agentId: AGENT_ID,
      enqueue,
      readRun: () => Promise.resolve(null),
      delivery: { sent: new Set() },
      isStopped: () => true,
      sleep: () => Promise.resolve(),
      now: () => 0,
      track: () => undefined,
      fetch: fakeFetch(sent),
      sql,
      secrets,
      hasPendingBuffer: (agentId, chatId) => hasPendingDialog(sql, agentId, chatId),
      findExistingRun: (agentId, key) =>
        sql<{ id: string }[]>`
          select id from runs where agent_id = ${agentId} and idempotency_key = ${key} limit 1
        `.then((rows) => rows[0]?.id ?? null),
      rememberBusy: (message) => saveDialogMessage(sql, message),
    });
    bot.botInfo = fakeBotInfo();

    await bot.handleUpdate(messageUpdate(6101, "/cloud вопрос test-secret-value дальше"));

    const body = sent.join("\n");
    expect(body).not.toContain("cloud_draft_unavailable");
    expect(body).not.toContain("Не удалось принять сообщение.");
    const draft = await draftByKey(`tg:${AGENT_ID}:6101`);
    expect(draft.scrubbed_text).not.toContain("test-secret-value");
    expect(await countDrafts()).toBe(1);
    expect(await countRunsByKey(`tg:${AGENT_ID}:6101`)).toBe(1);
  });
});

function options(): {
  allowedUserIds: readonly string[];
  agentId: string;
  enqueue: TelegramEnqueue;
  sql: typeof sql;
  secrets: readonly string[];
  hasPendingBuffer: (agentId: string, chatId: bigint) => Promise<boolean>;
  findExistingRun: (agentId: string, idempotencyKey: string) => Promise<string | null>;
  rememberBusy: (message: {
    tenantId: string;
    agentId: string;
    chatId: bigint;
    idempotencyKey: string;
    message: string;
  }) => Promise<void>;
} {
  return {
    allowedUserIds: ALLOWED,
    agentId: AGENT_ID,
    enqueue,
    sql,
    secrets: ["test-secret-value"],
    hasPendingBuffer: (agentId, chatId) => hasPendingDialog(sql, agentId, chatId),
    findExistingRun: (agentId, key) =>
      sql<{ id: string }[]>`
        select id from runs where agent_id = ${agentId} and idempotency_key = ${key} limit 1
      `.then((rows) => rows[0]?.id ?? null),
    rememberBusy: (message) => saveDialogMessage(sql, message),
  };
}

const enqueue: TelegramEnqueue = async (input) => {
  const result = await queue.enqueue(input);
  return { runId: result.run.id, reason: result.reason };
};

function send(message: string, updateId: string, chatId = 42): ReturnType<typeof handleTelegramUpdate> {
  return handleTelegramUpdate(textView(message, updateId, chatId), options());
}

function messageUpdate(updateId: number, text: string): Update {
  return {
    update_id: updateId,
    message: {
      message_id: 1,
      date: 1_700_000_000,
      chat: { id: 42, type: "private" },
      from: { id: 7, is_bot: false, first_name: "a" },
      text,
    },
  } as Update;
}

function fakeBotInfo(): UserFromGetMe {
  return {
    id: 1,
    is_bot: true,
    first_name: "test",
    username: "test_bot",
    can_join_groups: false,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
    has_topics_enabled: false,
    allows_users_to_create_topics: false,
    can_manage_bots: false,
    supports_join_request_queries: false,
  };
}

function fakeFetch(sent: string[]): typeof fetch {
  return (_input, init) => {
    sent.push(typeof init?.body === "string" ? init.body : "");
    return Promise.resolve(
      new Response(
        JSON.stringify({
          ok: true,
          result: { message_id: 2, date: 1, chat: { id: 42, type: "private" } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  };
}

function textView(message: string, updateId: string, chatId: number): TelegramUpdateView {
  const view = viewFromParts({
    updateId: Number(updateId),
    userId: 7,
    chatId,
    text: message,
    hasFile: false,
  });
  if (view === null) {
    throw new Error("update view");
  }
  return view;
}

async function insertDraft(input: {
  status: string;
  text: string;
  chatId?: bigint;
  expiresIn?: "past";
}): Promise<string> {
  const id = randomUUID();
  const chat = (input.chatId ?? CHAT).toString();
  if (input.expiresIn === "past") {
    await sql`
      insert into cloud_drafts (
        id, tenant_id, chat_id, span_idempotency_key, scrubbed_text, status, expires_at
      ) values (
        ${id},
        'local',
        ${sql.types.chat_id(chat)},
        ${`span-${id}`},
        ${input.text},
        ${input.status},
        now() - interval '1 minute'
      )
    `;
    return id;
  }
  await sql`
    insert into cloud_drafts (
      id, tenant_id, chat_id, span_idempotency_key, scrubbed_text, status, expires_at
    ) values (
      ${id},
      'local',
      ${sql.types.chat_id(chat)},
      ${`span-${id}`},
      ${input.text},
      ${input.status},
      now() + interval '10 minutes'
    )
  `;
  return id;
}

interface DraftRow {
  id: string;
  status: string;
  scrubbed_text: string;
  span_idempotency_key: string;
}

async function draftById(id: string): Promise<DraftRow> {
  const rows = await sql<DraftRow[]>`
    select id, status, scrubbed_text, span_idempotency_key
    from cloud_drafts
    where id = ${id}
  `;
  const row = rows[0];
  if (row === undefined) {
    throw new Error("draft was not stored");
  }
  return row;
}

async function draftByKey(key: string): Promise<DraftRow> {
  const rows = await sql<DraftRow[]>`
    select id, status, scrubbed_text, span_idempotency_key
    from cloud_drafts
    where span_idempotency_key = ${key}
  `;
  const row = rows[0];
  if (row === undefined) {
    throw new Error("draft was not stored");
  }
  return row;
}

async function countDrafts(): Promise<number> {
  const rows = await sql<{ count: number }[]>`select count(*)::int as count from cloud_drafts`;
  return rows[0]?.count ?? 0;
}

async function countRuns(): Promise<number> {
  const rows = await sql<{ count: number }[]>`select count(*)::int as count from runs`;
  return rows[0]?.count ?? 0;
}

async function countRunsByKey(key: string): Promise<number> {
  const rows = await sql<{ count: number }[]>`
    select count(*)::int as count from runs where idempotency_key = ${key}
  `;
  return rows[0]?.count ?? 0;
}

async function countBuffer(): Promise<number> {
  const rows = await sql<{ count: number }[]>`select count(*)::int as count from dialog_buffer`;
  return rows[0]?.count ?? 0;
}

async function bufferMessages(): Promise<string[]> {
  const rows = await sql<{ message: string }[]>`
    select message from dialog_buffer order by buffer_seq asc
  `;
  return rows.map((row) => row.message);
}

async function runMessages(): Promise<string[]> {
  const rows = await sql<{ payload: { message?: string } }[]>`
    select payload from runs order by created_at asc
  `;
  return rows.map((row) => row.payload.message ?? "");
}

interface RunSnapshot {
  status: string;
  error: string | null;
  final_text: string | null;
  idempotency_key: string;
  message: string | null;
}

async function runSnapshot(runId: string): Promise<RunSnapshot> {
  const rows = await sql<
    {
      status: string;
      error: string | null;
      final_text: string | null;
      idempotency_key: string;
      payload: { message?: string };
    }[]
  >`
    select status, error, final_text, idempotency_key, payload
    from runs
    where id = ${runId}
  `;
  const row = rows[0];
  if (row === undefined) {
    throw new Error("run was not stored");
  }
  return {
    status: row.status,
    error: row.error,
    final_text: row.final_text,
    idempotency_key: row.idempotency_key,
    message: row.payload.message ?? null,
  };
}

async function runPayload(runId: string): Promise<{ message?: string; purpose?: string }> {
  const rows = await sql<{ payload: { message?: string; purpose?: string } }[]>`
    select payload from runs where id = ${runId}
  `;
  const payload = rows[0]?.payload;
  if (payload === undefined) {
    throw new Error("run was not stored");
  }
  return payload;
}
