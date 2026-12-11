import { randomUUID } from "node:crypto";
import path from "node:path";
import { tmpdir } from "node:os";

import { beforeEach, describe, expect, it } from "vitest";

import type { ChatModel, ModelInput, ModelOutput, Tool } from "../../src/contracts/index.js";
import { createRunJournal } from "../../src/journal/index.js";
import { createRunQueue } from "../../src/queue/index.js";
import { OpenAICompatRunner } from "../../src/runner/index.js";
import { saveChatModelChoice } from "../../src/telegram/chat-model.js";
import { hasPendingDialog, saveDialogMessage } from "../../src/telegram/buffer.js";
import { viewFromParts, type TelegramUpdateView } from "../../src/telegram/decide.js";
import { handleTelegramUpdate, type TelegramEnqueue } from "../../src/telegram/handle.js";
import { toolRegistry } from "../../src/tools/index.js";
import {
  loadRunnerAgent,
  runWorker,
  type RunnerSelection,
  type WorkerLoopOptions,
} from "../../src/worker.js";
import { sql } from "../helpers/db.js";
import { z } from "zod";

const AGENT_ID = "00000000-0000-4000-8000-000000000001";
const WORKER_ID = "worker-cloud-draft";
const FILE_ROOT = path.join(tmpdir(), "harness-cloud-draft");
const CHAT = 42n;
const ALLOWED = ["7"];
const NOT_PREPARED = "Внешний ход не подготовлен.";
const SPAN_PHRASE =
  "Найди в тексте подстроки, которые называют человека, адрес, здоровье или иной факт о человеке. Верни только JSON-массив этих подстрок. Если таких нет, верни []. Не объясняй. Не переписывай текст.";
const NO_TOOLS_NOTE =
  "В этом ходе инструментов нет. Ответь на вопрос сразу, не открывая файлы.";
const HISTORY_TOKEN = "СТАРАЯ-ИСТОРИЯ-ХОДА";

const queue = createRunQueue(sql);
const journal = createRunJournal(sql, ["test-secret-value"]);

const executed = { count: 0 };

const countingTool: Tool = {
  name: "read_file",
  description: "Чтение не должно вызваться на разметке",
  effect: "read",
  parameters: z.object({ path: z.string() }),
  execute() {
    executed.count += 1;
    return Promise.resolve({ ok: true, text: "нельзя", truncated: false, entries: null });
  },
};

describe("cloud draft run", () => {
  beforeEach(async () => {
    executed.count = 0;
    await sql`delete from chat_model_choices`;
    const tables = await sql<{ name: string | null }[]>`
      select to_regclass('public.cloud_drafts')::text as name
    `;
    if (tables[0]?.name !== null) {
      await sql`delete from cloud_drafts`;
    }
  });

  it("должен из текста с телефоном и именем собрать черновик, где цифр телефона нет, а имя заменено, только если разметка вернула эту подстроку", async () => {
    const prepared = await send("/cloud Иван и Иван, телефон +7 (999) 123-45-67", "5101");
    const pending = await draftByKey(`tg:${AGENT_ID}:5101`);
    expect(pending.status).toBe("pending_span");
    expect(pending.scrubbed_text).toBe("Иван и Иван, телефон [PHONE]");
    expect(pending.scrubbed_text).not.toMatch(/\d/);
    expect(pending.scrubbed_text).toContain("Иван");

    const replaced = scripted(() => textOutput('["Иван"]'));
    await drain(replaced);
    const confirmed = await draftByKey(`tg:${AGENT_ID}:5101`);
    const cleaned = "[PERSON] и [PERSON], телефон [PHONE]";
    expect(confirmed.status).toBe("pending_confirm");
    expect(confirmed.scrubbed_text).toBe(cleaned);
    expect(confirmed.scrubbed_text).not.toContain("Иван");
    expect(confirmed.scrubbed_text).not.toMatch(/\d/);
    const span = await storedRun(required(prepared.followRunId));
    expect(span.status).toBe("succeeded");
    expect(span.error).toBeNull();
    expect(span.final_text).toBe(preview(cleaned, confirmed.id));
    expect(replaced.inputs.filter((input) => input.model === "coder-cloud")).toEqual([]);

    const kept = await send("/cloud Иван рядом", "5102");
    const empty = scripted(() => textOutput("[]"));
    await drain(empty);
    const untouched = await draftByKey(`tg:${AGENT_ID}:5102`);
    expect(untouched.status).toBe("pending_confirm");
    expect(untouched.scrubbed_text).toContain("Иван");
    expect(untouched.scrubbed_text).not.toContain("[PERSON]");
    expect(empty.inputs.map((input) => input.model)).toEqual(["agent"]);
    expect(required(kept.followRunId)).not.toBe(required(prepared.followRunId));
  });

  it("должен заменить короткую подстроку по исходному тексту и не съесть букву внутри метки", async () => {
    const prepared = await send("/cloud Ann P", "5601");
    const model = scripted(() => textOutput('["Ann","P"]'));
    await drain(model);
    const draft = await draftByKey(`tg:${AGENT_ID}:5601`);
    const cleaned = "[PERSON] [PERSON]";
    expect(draft.status).toBe("pending_confirm");
    expect(draft.scrubbed_text).toBe(cleaned);
    const run = await storedRun(required(prepared.followRunId));
    expect(run.final_text).toBe(preview(cleaned, draft.id));
  });

  it("должен сохранить в черновике тот же текст, который человек видит после вырезания секрета", async () => {
    const prepared = await send("/cloud Bearer Анна", "5602");
    const model = scripted(() => textOutput('["Анна"]'));
    await drain(model);
    const draft = await draftByKey(`tg:${AGENT_ID}:5602`);
    const run = await storedRun(required(prepared.followRunId));
    expect(draft.status).toBe("pending_confirm");
    expect(draft.scrubbed_text).toBe("[redacted]");
    expect(draft.scrubbed_text).not.toContain("Анна");
    expect(run.final_text).toBe(preview(draft.scrubbed_text, draft.id));
    expect(run.final_text).not.toContain("Bearer");
  });

  it("должен не показать подтверждение, если срок черновика истёк до записи разметки", async () => {
    const prepared = await send("/cloud Иван срок", "5603");
    await sql`
      update cloud_drafts
      set expires_at = now() - interval '1 minute'
      where span_idempotency_key = ${`tg:${AGENT_ID}:5603`}
    `;
    const model = scripted(() => textOutput('["Иван"]'));
    await drain(model);
    const draft = await draftByKey(`tg:${AGENT_ID}:5603`);
    const run = await storedRun(required(prepared.followRunId));
    expect(draft.status).toBe("pending_span");
    expect(draft.scrubbed_text).toBe("Иван срок");
    expect(run.status).toBe("succeeded");
    expect(run.final_text).toBe(NOT_PREPARED);
    expect(run.final_text).not.toContain("/send");
  });

  it("должен при пустом JSON-массиве показать текст человеку и не вызвать внешнюю модель", async () => {
    const prepared = await send("/cloud Короткий вопрос без имени", "5201");
    const model = scripted(() => textOutput("[]"));
    await drain(model);

    const draft = await draftByKey(`tg:${AGENT_ID}:5201`);
    const run = await storedRun(required(prepared.followRunId));
    expect(draft.status).toBe("pending_confirm");
    expect(draft.scrubbed_text).toBe("Короткий вопрос без имени");
    expect(run.status).toBe("succeeded");
    expect(run.error).toBeNull();
    expect(run.final_text).toBe(preview(draft.scrubbed_text, draft.id));
    expect(run.final_text).toContain("Короткий вопрос без имени");
    expect(model.inputs.map((input) => input.model)).toEqual(["agent"]);
    expect(model.inputs.filter((input) => input.model === "coder-cloud")).toEqual([]);
  });

  it("должен при ответе разметки не JSON поставить запуск succeeded, error пустой, final_text «Внешний ход не подготовлен.», не записать сырой ответ в response_excerpt и не вызвать внешнюю модель", async () => {
    const raw = "НЕ-JSON-РАЗМЕТКА";
    const prepared = await send("/cloud Текст для кривого ответа", "5301");
    const model = scripted(() => textOutput(raw));
    await drain(model);

    const run = await storedRun(required(prepared.followRunId));
    expect(run.status).toBe("succeeded");
    expect(run.error).toBeNull();
    expect(run.final_text).toBe(NOT_PREPARED);
    expect(run.final_text).not.toContain(raw);
    const draft = await draftByKey(`tg:${AGENT_ID}:5301`);
    expect(draft.status).toBe("rejected");
    const steps = await sql<{ response_excerpt: string | null; error: string | null }[]>`
      select response_excerpt, error from run_steps where run_id = ${required(prepared.followRunId)}
    `;
    for (const step of steps) {
      expect(step.response_excerpt ?? "").not.toContain(raw);
      expect(step.error ?? "").not.toContain(raw);
    }
    expect(model.inputs.filter((input) => input.model === "coder-cloud")).toEqual([]);
    expect(model.inputs).toHaveLength(1);
  });

  it("должен при пустой строке, чужой подстроке, пересечении и tool_calls отклонить черновик той же фразой", async () => {
    const cases: { updateId: string; content: ModelOutput }[] = [
      { updateId: "5401", content: textOutput('[""]') },
      { updateId: "5402", content: textOutput('["Зинаида"]') },
      { updateId: "5403", content: textOutput('["Иван","Иван Петров"]') },
      {
        updateId: "5404",
        content: {
          content: null,
          toolCalls: [{ id: "call-span", name: "read_file", arguments: "{\"path\":\"a.txt\"}" }],
          promptTokens: 1,
          completionTokens: 1,
          model: "reported",
        },
      },
    ];
    for (const item of cases) {
      const prepared = await send("/cloud Иван Петров дома", item.updateId);
      const model = scripted(() => item.content);
      await drain(model);
      const run = await storedRun(required(prepared.followRunId));
      const draft = await draftByKey(`tg:${AGENT_ID}:${item.updateId}`);
      expect(run.status).toBe("succeeded");
      expect(run.error).toBeNull();
      expect(run.final_text).toBe(NOT_PREPARED);
      expect(draft.status).toBe("rejected");
      expect(model.inputs.filter((input) => input.model === "coder-cloud")).toEqual([]);
    }
    expect(executed.count).toBe(0);
  });

  it("должен по /send вернуть followRunId запуска и один раз вызвать coder-cloud: системное сообщение с фразой M3-P7, одно пользовательское, без истории, без ключа tools, reasoning_effort равен none, provider захвата local", async () => {
    await sql`
      insert into runs (
        tenant_id, agent_id, source, status, payload, idempotency_key, chat_id, final_text
      ) values (
        'local',
        ${AGENT_ID},
        'telegram',
        'succeeded',
        ${sql.json({ message: HISTORY_TOKEN })},
        'history-cloud-3b',
        ${sql.types.chat_id(CHAT.toString())},
        ${HISTORY_TOKEN}
      )
    `;
    const prepared = await send("/cloud Вопрос наружу", "5501");
    const model = scripted((input) =>
      textOutput(input.model === "coder-cloud" ? "ответ облака" : "[]"),
    );
    await drain(model);
    const draft = await draftByKey(`tg:${AGENT_ID}:5501`);
    const cloud = await send(`/send ${draft.id}`, "5502");

    expect(cloud.followRunId).not.toBeNull();
    expect(cloud.followRunId).not.toBe(prepared.followRunId);
    expect(cloud.text).toBe(`Запуск принят. ${cloud.followRunId}`);
    await drain(model);

    const calls = model.inputs.filter((input) => input.model === "coder-cloud");
    expect(calls).toHaveLength(1);
    const input = requiredInput(calls[0]);
    expect(input.tools).toEqual([]);
    expect(input.reasoningEffort).toBe("none");
    expect(systemText(input)).toContain(NO_TOOLS_NOTE);
    expect(input.messages).toHaveLength(2);
    expect(input.messages.filter((message) => message.role === "user")).toHaveLength(1);
    expect(input.messages.filter((message) => message.role === "system")).toHaveLength(1);
    expect(input.messages.some((message) => message.role === "assistant" || message.role === "tool")).toBe(
      false,
    );
    expect(input.messages[1]?.content).toBe("Вопрос наружу");
    expect(JSON.stringify(input.messages)).not.toContain(HISTORY_TOKEN);
    expect(input.messages[1]?.content ?? "").not.toContain("Подтвердить:");
    const row = await storedRun(required(cloud.followRunId));
    expect(row.status).toBe("succeeded");
    expect(row.model_alias).toBe("coder-cloud");
    expect(row.provider).toBe("local");
    expect(row.final_text).toBe("ответ облака");
    expect(await runPayload(required(cloud.followRunId))).toEqual({
      message: "Вопрос наружу",
      purpose: "cloud",
    });
  });

  it("должен при отмене во время разметки не писать текст просмотра в final_text", async () => {
    const prepared = await send("/cloud Иван на проверке", "5601");
    const model = scripted(async () => {
      const draft = await draftByKey(`tg:${AGENT_ID}:5601`);
      const dropped = await send(`/drop ${draft.id}`, "5602");
      expect(dropped.text).toBe("Черновик отменён.");
      return textOutput('["Иван"]');
    });
    await drain(model);

    const run = await storedRun(required(prepared.followRunId));
    const draft = await draftByKey(`tg:${AGENT_ID}:5601`);
    expect(draft.status).toBe("rejected");
    expect(run.status).toBe("succeeded");
    expect(run.error).toBeNull();
    expect(run.final_text).toBe(NOT_PREPARED);
    expect(run.final_text).not.toContain("Подтвердить:");
    expect(run.final_text).not.toContain("Иван");
    expect(run.final_text).not.toContain("[PERSON]");
  });

  it("должен при отказе воркера записать error cloud_draft_rejected и не положить туда текст черновика", async () => {
    const draftId = randomUUID();
    const marker = "ЧЕРНОВИК-МЕТКА";
    await sql`
      insert into cloud_drafts (
        id, tenant_id, chat_id, span_idempotency_key, scrubbed_text, status, expires_at
      ) values (
        ${draftId},
        'local',
        ${sql.types.chat_id(CHAT.toString())},
        ${`span-${draftId}`},
        ${marker},
        'sent',
        now() + interval '10 minutes'
      )
    `;
    const created = await queue.enqueue({
      tenantId: "local",
      agentId: AGENT_ID,
      source: "telegram",
      idempotencyKey: `cloud:${draftId}`,
      message: "ДРУГОЙ-ТЕКСТ",
      chatId: CHAT,
      purpose: "cloud",
    });
    const model = scripted(() => {
      throw new Error("model must not be called");
    });
    await drain(model);

    const run = await storedRun(created.run.id);
    expect(run.status).toBe("failed");
    expect(run.final_text).toBeNull();
    expect(run.error).toBe("cloud_draft_rejected");
    expect(run.error).not.toContain(marker);
    expect(run.error).not.toContain("ДРУГОЙ-ТЕКСТ");
    expect(model.inputs).toEqual([]);
  });

  it("должен на разметке один раз вызвать agent без ключа tools и без reasoning_effort, системное сообщение равно дословной фразе поиска подстрок", async () => {
    const prepared = await send("/cloud Короткий текст", "5701");
    const model = scripted(() => textOutput("[]"));
    await drain(model);

    expect(model.inputs).toHaveLength(1);
    const input = requiredInput(model.inputs[0]);
    expect(input.model).toBe("agent");
    expect(input.tools).toEqual([]);
    expect(input).not.toHaveProperty("reasoningEffort");
    expect(systemText(input)).toBe(SPAN_PHRASE);
    expect(input.messages).toHaveLength(2);
    expect(input.messages[1]?.content).toBe("Короткий текст");
    expect(input.messages[1]?.content ?? "").not.toContain("/cloud");
    const payload = await runPayload(required(prepared.followRunId));
    expect(payload).toEqual({ message: "Короткий текст", purpose: "span" });
    expect(executed.count).toBe(0);
  });

  it("должен не положить Bearer test-secret-value в текст внешнего хода", async () => {
    const prepared = await send("/cloud Вопрос Bearer test-secret-value дальше", "5801");
    const model = scripted((input) =>
      textOutput(input.model === "coder-cloud" ? "ответ" : "[]"),
    );
    await drain(model);
    const draft = await draftByKey(`tg:${AGENT_ID}:5801`);
    expect(draft.scrubbed_text).not.toContain("test-secret-value");
    expect(draft.scrubbed_text).not.toContain("Bearer");
    const cloud = await send(`/send ${draft.id}`, "5802");
    await drain(model);

    const calls = model.inputs.filter((input) => input.model === "coder-cloud");
    expect(calls).toHaveLength(1);
    const user = requiredInput(calls[0]).messages.find((message) => message.role === "user")?.content;
    expect(user ?? "").not.toContain("test-secret-value");
    expect(user ?? "").not.toContain("Bearer");
    const payload = await runPayload(required(cloud.followRunId));
    expect(payload.message ?? "").not.toContain("test-secret-value");
    expect(payload.message ?? "").not.toContain("Bearer");
    const span = await storedRun(required(prepared.followRunId));
    expect(span.final_text ?? "").not.toContain("test-secret-value");
  });

  it("должен оставить обычное сообщение на алиасе agent", async () => {
    await saveChatModelChoice(sql, CHAT, "coder-cloud");
    const handled = await send("Обычный вопрос клерку", "5901");
    const model = scripted(() => textOutput("локальный ответ"));
    await drain(model);

    expect(model.inputs).toHaveLength(1);
    const input = requiredInput(model.inputs[0]);
    expect(input.model).toBe("agent");
    expect(input).not.toHaveProperty("reasoningEffort");
    expect(systemText(input).includes(NO_TOOLS_NOTE)).toBe(false);
    expect(input.tools.map((tool) => tool.name)).toEqual(["read_file", "list_dir"]);
    const row = await storedRun(required(handled.followRunId));
    expect(row.status).toBe("succeeded");
    expect(row.model_alias).toBe("agent");
    expect(row.provider).toBe("local");
    expect(row.final_text).toBe("локальный ответ");
    expect(await countDrafts()).toBe(0);
    const payload = await runPayload(required(handled.followRunId));
    expect(payload.purpose).toBeUndefined();
    expect(payload.message).toBe("Обычный вопрос клерку");
  });
});

function preview(text: string, id: string): string {
  return `${text}\nid ${id}\nПодтвердить: /send ${id}\nОтменить: /drop ${id}`;
}

function required(value: string | null): string {
  if (value === null) {
    throw new Error("missing id");
  }
  return value;
}

function requiredInput(input: ModelInput | undefined): ModelInput {
  if (input === undefined) {
    throw new Error("missing model input");
  }
  return input;
}

function systemText(input: ModelInput): string {
  const content = input.messages.find((message) => message.role === "system")?.content;
  if (content === null || content === undefined) {
    throw new Error("system message");
  }
  return content;
}

interface ScriptedModel extends ChatModel {
  inputs: ModelInput[];
}

function scripted(reply: (input: ModelInput) => ModelOutput | Promise<ModelOutput>): ScriptedModel {
  const inputs: ModelInput[] = [];
  return {
    inputs,
    async complete(input: ModelInput): Promise<ModelOutput> {
      const saved: ModelInput = {
        model: input.model,
        temperature: input.temperature,
        maxTokens: input.maxTokens,
        messages: input.messages.map((message) => ({
          role: message.role,
          content: message.content,
          toolCallId: message.toolCallId,
          toolCalls:
            message.toolCalls === null
              ? null
              : message.toolCalls.map((call) => ({
                  id: call.id,
                  name: call.name,
                  arguments: call.arguments,
                })),
        })),
        tools: input.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        })),
      };
      if (input.reasoningEffort === "none") {
        saved.reasoningEffort = "none";
      }
      inputs.push(saved);
      return reply(input);
    },
  };
}

function textOutput(content: string): ModelOutput {
  return {
    content,
    toolCalls: [],
    promptTokens: 2,
    completionTokens: 3,
    model: "reported",
  };
}

const enqueue: TelegramEnqueue = async (input) => {
  const result = await queue.enqueue(input);
  return { runId: result.run.id, reason: result.reason };
};

function send(message: string, updateId: string): ReturnType<typeof handleTelegramUpdate> {
  return handleTelegramUpdate(textView(message, updateId), {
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
  });
}

function textView(message: string, updateId: string): TelegramUpdateView {
  const view = viewFromParts({
    updateId: Number(updateId),
    userId: 7,
    chatId: 42,
    text: message,
    hasFile: false,
  });
  if (view === null) {
    throw new Error("update view");
  }
  return view;
}

async function drain(model: ChatModel): Promise<void> {
  const local = new OpenAICompatRunner({
    loadAgent(agentId: string) {
      return loadRunnerAgent(sql, agentId);
    },
    fileRoot: FILE_ROOT,
    secrets: ["test-secret-value"],
    sql,
  });
  const selection: RunnerSelection = {
    local,
    createExternal() {
      throw new Error("sdk must not run");
    },
    loadAgent(agentId: string) {
      return loadRunnerAgent(sql, agentId);
    },
    sql,
  };
  const controller = new AbortController();
  const options: WorkerLoopOptions = {
    queue,
    journal,
    runner: local,
    selection,
    model,
    tools: [countingTool, ...toolRegistry],
    workerId: WORKER_ID,
    leaseSeconds: 120,
    heartbeatSeconds: 60,
    signal: controller.signal,
    sleep() {
      controller.abort();
      return Promise.resolve();
    },
  };
  await runWorker(options);
}

interface StoredRun {
  status: string;
  model_alias: string | null;
  provider: string | null;
  final_text: string | null;
  error: string | null;
}

async function storedRun(runId: string): Promise<StoredRun> {
  const rows = await sql<StoredRun[]>`
    select status, model_alias, provider, final_text, error
    from runs
    where id = ${runId}
  `;
  const row = rows[0];
  if (row === undefined) {
    throw new Error("run was not stored");
  }
  return row;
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

interface DraftRow {
  id: string;
  status: string;
  scrubbed_text: string;
}

async function draftByKey(key: string): Promise<DraftRow> {
  const rows = await sql<DraftRow[]>`
    select id, status, scrubbed_text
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
