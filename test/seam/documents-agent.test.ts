import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { loadConfig, readServiceManifest, type Config } from "../../src/config.js";
import type { ChatModel, ModelInput, ModelOutput, ToolCall } from "../../src/contracts/index.js";
import { createRunJournal } from "../../src/journal/index.js";
import { REDACTED } from "../../src/model/redact.js";
import { createRunQueue } from "../../src/queue/index.js";
import { OpenAICompatRunner } from "../../src/runner/index.js";
import { createSecretVault } from "../../src/secrets/index.js";
import { createServiceCatalog, type ServiceCatalog } from "../../src/services/index.js";
import type { ServicesManifest } from "../../contract/manifest.js";
import { toolRegistry } from "../../src/tools/index.js";
import { loadRunnerAgent } from "../../src/worker.js";
import { sql } from "../helpers/db.js";
import { createJail } from "../tools/temp-root.js";

const DOCUMENTS_ID = "00000000-0000-4000-8000-000000000d0c";
const CLERK_ID = "00000000-0000-4000-8000-000000000001";
const WORKER_ID = "worker-seam-documents";
const SECRET = "test-secret-value";
const CONNECTOR_KEY = "test-connector-key";
const SECRET_NAME = "TASKFLOW_SERVICE_BEARER";
const BASE_URL = "http://127.0.0.1:9/";
const TOOL_URL = "http://127.0.0.1:9/v1/tools/rag_search";
const FILE_ROOT = path.join(path.resolve("."), "workspace");
const PROMPT =
  "Отвечай обычным текстом по результату rag_search. Не выдумывай документы и не называй источник, которого нет в результате. В аргументы передавай только query. Не передавай личность, роли и список файлов. Окончательный ответ без JSON-обёртки.";
const DESCRIPTION = "поиск по документам человека, чья связка уже записана";
const RAG_PARAMETERS: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["query"],
  properties: {
    query: { type: "string", minLength: 1, maxLength: 4000 },
  },
};

const requestSchema = z
  .object({
    contract: z.literal("harness.tool.v2"),
    run_id: z.string(),
    tool_call_id: z.string(),
    agent_id: z.string(),
    service: z.literal("taskflow"),
    name: z.literal("rag_search"),
    arguments: z.object({ query: z.string() }).strict(),
    nonce: z.string(),
  })
  .strict();

interface AgentRow {
  id: string;
  tenant_id: string;
  slug: string;
  display_name: string;
  system_prompt: string;
  model_alias: string;
  provider: string;
  max_steps: number;
  max_completion_tokens: number;
  tool_allowlist: string[];
}

interface ExecutedRun {
  runId: string;
  idempotencyKey: string;
}

interface ScriptedModel extends ChatModel {
  inputs: ModelInput[];
}

interface CapturedCall {
  url: string;
  method: string;
  authorization: string | undefined;
  idempotencyKey: string | undefined;
  contractHeader: string | undefined;
  body: string;
}

describe("documents agent", () => {
  afterEach(async () => {
    await sql`
      delete from connector_secrets
      where tenant_id = 'local' and name = ${SECRET_NAME}
    `;
  });

  it("должен оставить агента documents на алиасе agent после parse_error и не прочитать route_rules клерка", async () => {
    await applyDocumentsMigration();
    await sql.file(path.resolve("seed/route_rules.sql"));
    const services = catalog(await loadTaskflowManifest());

    const first = scripted([
      textOutput(JSON.stringify({ name: "rag_search", arguments: { query: "договор" } })),
    ]);
    const firstRun = await executeRun(DOCUMENTS_ID, "повтори ход", first, services, FILE_ROOT);
    expect(first.inputs.map((input) => input.model)).toEqual(["agent"]);
    expect(first.inputs[0]?.reasoningEffort).toBeUndefined();
    expect(first.inputs[0]?.tools.map((tool) => tool.name)).toEqual(["rag_search"]);
    const failed = await storedRun(firstRun.runId);
    expect(failed).toMatchObject({
      status: "failed",
      model_alias: "agent",
      provider: "local",
      error: "json_in_text",
      final_text: null,
    });
    const failedSteps = await sql<{ kind: string; error: string | null }[]>`
      select kind, error from run_steps where run_id = ${firstRun.runId} order by step_index
    `;
    expect(failedSteps.some((step) => step.kind === "parse_error" && step.error === "json_in_text")).toBe(
      true,
    );

    const second = scripted([textOutput("ответ по документам")]);
    const secondRun = await executeRun(DOCUMENTS_ID, "ещё раз", second, services, FILE_ROOT);
    expect(second.inputs.map((input) => input.model)).toEqual(["agent"]);
    expect(second.inputs[0]?.reasoningEffort).toBeUndefined();
    expect(second.inputs[0]?.tools.map((tool) => tool.name)).toEqual(["rag_search"]);
    expect(second.inputs[0]?.tools).not.toEqual([]);
    const stayed = await storedRun(secondRun.runId);
    expect(stayed).toMatchObject({
      status: "succeeded",
      model_alias: "agent",
      provider: "local",
      final_text: "ответ по документам",
    });

    const clerkMiss = scripted([textOutput(null)]);
    await executeRun(CLERK_ID, "ход клерка", clerkMiss, services, FILE_ROOT);
    const clerkHit = scripted([textOutput("готово клерка")]);
    const clerkRun = await executeRun(CLERK_ID, "следующий ход клерка", clerkHit, services, FILE_ROOT);
    expect(clerkHit.inputs.map((input) => input.model)).toEqual(["coder-cloud"]);
    expect(clerkHit.inputs[0]?.tools).toEqual([]);
    expect(clerkHit.inputs[0]?.reasoningEffort).toBe("none");
    const escalated = await storedRun(clerkRun.runId);
    expect(escalated).toMatchObject({
      status: "succeeded",
      model_alias: "coder-cloud",
      provider: "external",
      final_text: "готово клерка",
    });

    const rules = await sql<{ agent_id: string; kind: string; model_alias: string }[]>`
      select agent_id, kind, model_alias
      from route_rules
      order by id
    `;
    expect(rules).toEqual([
      { agent_id: CLERK_ID, kind: "write_tool", model_alias: "coder-cloud" },
      { agent_id: CLERK_ID, kind: "second_parse_error", model_alias: "coder-cloud" },
    ]);
  });

  it("должен отправить модели один инструмент rag_search", async () => {
    await applyDocumentsMigration();
    const manifest = await loadTaskflowManifest();
    const tool = manifest.services[0]?.tools[0];
    expect(manifest.services.map((service) => service.id)).toEqual(["taskflow"]);
    expect(tool).toMatchObject({
      name: "rag_search",
      version: "1",
      effect: "read",
      description: DESCRIPTION,
      accepts_blobs: false,
      parameters: RAG_PARAMETERS,
    });
    const model = scripted([textOutput("готово")]);
    const executed = await executeRun(
      DOCUMENTS_ID,
      "найди договор",
      model,
      catalog(manifest),
      FILE_ROOT,
    );
    expect(model.inputs).toHaveLength(1);
    const input = model.inputs[0];
    expect(input?.model).toBe("agent");
    expect(input?.maxTokens).toBe(4096);
    expect(input?.reasoningEffort).toBeUndefined();
    expect(input?.tools).toEqual([
      {
        name: "rag_search",
        description: DESCRIPTION,
        parameters: RAG_PARAMETERS,
      },
    ]);
    expect(input?.messages[0]).toMatchObject({
      role: "system",
    });
    expect(input?.messages[0]?.content?.startsWith(`${PROMPT}\n`)).toBe(true);
    const stored = await storedRun(executed.runId);
    expect(stored.model_alias).toBe("agent");
    expect(stored.provider).toBe("local");
  });

  it("должен отправить вызов на адрес манифеста закрытым конвертом harness.tool.v2 без idempotency_key в теле", async () => {
    await applyDocumentsMigration();
    const manifest = await loadTaskflowManifest();
    expect(manifest.services[0]?.base_url).toBe(BASE_URL);
    await grantBearer(DOCUMENTS_ID);
    const calls: CapturedCall[] = [];
    const restore = installFakeFetch(calls, "найден фрагмент");
    try {
      const model = scripted([
        toolOutput([{ id: "call_rag_1", name: "rag_search", arguments: '{"query":"договор"}' }]),
        textOutput("нашёл"),
      ]);
      const executed = await executeRun(
        DOCUMENTS_ID,
        "найди договор",
        model,
        catalog(manifest),
        FILE_ROOT,
      );
      expect(calls).toHaveLength(1);
      const call = calls[0];
      expect(call?.url).toBe(TOOL_URL);
      expect(call?.method).toBe("POST");
      expect(call?.contractHeader).toBe("harness.tool.v2");
      expect(call?.authorization).toBe(`Bearer ${SECRET}`);
      expect(call?.idempotencyKey).toBeUndefined();
      const body = call?.body ?? "";
      expect(body).not.toContain("idempotency_key");
      expect(body).not.toContain(executed.idempotencyKey);
      expect(body).not.toContain(SECRET);
      expect(body).not.toContain("chat_id");
      expect(body).not.toContain("user_id");
      expect(body).not.toContain("document_ids");
      expect(body).not.toContain("bucket_ids");
      const parsed = requestSchema.safeParse(JSON.parse(body) as unknown);
      expect(parsed.success).toBe(true);
      if (!parsed.success) {
        return;
      }
      expect(parsed.data).toMatchObject({
        contract: "harness.tool.v2",
        run_id: executed.runId,
        tool_call_id: "call_rag_1",
        agent_id: DOCUMENTS_ID,
        service: "taskflow",
        name: "rag_search",
        arguments: { query: "договор" },
      });
      expect(parsed.data.nonce.length).toBeGreaterThan(0);
      const stored = await storedRun(executed.runId);
      expect(stored).toMatchObject({ status: "succeeded", final_text: "нашёл" });
    } finally {
      restore();
    }
  });

  it("должен отвергнуть аргумент вне схемы до HTTP", async () => {
    await applyDocumentsMigration();
    const manifest = await loadTaskflowManifest();
    await grantBearer(DOCUMENTS_ID);
    const calls: CapturedCall[] = [];
    const restore = installFakeFetch(calls, "не должен вызваться");
    try {
      const model = scripted([
        toolOutput([
          {
            id: "call_rag_extra",
            name: "rag_search",
            arguments: '{"query":"договор","user_id":"чужой"}',
          },
        ]),
        textOutput("без поиска"),
      ]);
      const executed = await executeRun(
        DOCUMENTS_ID,
        "найди чужое",
        model,
        catalog(manifest),
        FILE_ROOT,
      );
      expect(calls).toHaveLength(0);
      const invocations = await sql<{ count: number }[]>`
        select count(*)::int as count
        from service_invocations
        where run_id = ${executed.runId}
      `;
      expect(invocations[0]?.count).toBe(0);
      const toolMessage = model.inputs[1]?.messages.find((message) => message.role === "tool");
      expect(toolMessage?.content).toBe("invalid arguments");
      const stored = await storedRun(executed.runId);
      expect(stored).toMatchObject({ status: "succeeded", final_text: "без поиска" });
    } finally {
      restore();
    }
  });

  it("должен оставить клерку read_file и list_dir, когда этих имён нет в манифесте TaskFlow", async () => {
    const jira = await readFile("config/jira.services.json", "utf8");
    expect(jira).toContain('"id": "jira"');
    expect(jira).toContain("create_backlog_issue");
    expect(jira).not.toContain(SECRET);
    await applyDocumentsMigration();
    const manifest = await loadTaskflowManifest();
    const names = manifest.services.flatMap((service) => service.tools.map((tool) => tool.name));
    expect(names).toEqual(["rag_search"]);
    expect(names).not.toContain("read_file");
    expect(names).not.toContain("list_dir");
    const clerk = await readAgent("clerk");
    expect(clerk.tool_allowlist).toEqual(["read_file", "list_dir"]);

    const jail = await createJail();
    const calls: CapturedCall[] = [];
    const restore = installFakeFetch(calls, "не должен вызваться");
    try {
      // Путь временного корня теста, не ввод запроса.
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- временный корень теста
      await writeFile(path.join(jail.root, "note.txt"), "текст клерка", "utf8");
      const model = scripted([
        toolOutput([{ id: "call_read", name: "read_file", arguments: '{"path":"note.txt"}' }]),
        textOutput("прочитал"),
      ]);
      const executed = await executeRun(CLERK_ID, "прочитай заметку", model, catalog(manifest), jail.root);
      expect(calls).toHaveLength(0);
      expect(model.inputs[0]?.tools.map((tool) => tool.name)).toEqual(["read_file", "list_dir"]);
      expect(model.inputs[0]?.tools[0]?.description).toContain("Читает текстовый файл UTF-8");
      expect(model.inputs[0]?.tools[1]?.description).toContain("Показывает один уровень каталога");
      const toolMessage = model.inputs[1]?.messages.find((message) => message.role === "tool");
      expect(toolMessage?.content).toContain("текст клерка");
      const stored = await storedRun(executed.runId);
      expect(stored.status).toBe("succeeded");
      expect(await readAgent("clerk")).toMatchObject({
        tool_allowlist: ["read_file", "list_dir"],
        slug: "clerk",
        model_alias: "agent",
      });
    } finally {
      restore();
      await jail.cleanup();
    }
  });

  it("должен не записать bearer в шаг и не положить в репозиторий значение секрета", async () => {
    const migrationText = await readFile("migrations/014_documents_agent.sql", "utf8");
    const manifestText = await readFile("config/taskflow.services.json", "utf8");
    expect(migrationText).not.toContain(SECRET);
    expect(manifestText).not.toContain(SECRET);
    expect(migrationText).not.toContain("Bearer ");
    expect(manifestText).not.toContain("Bearer ");
    expect(manifestText).not.toContain("sk-");
    await applyDocumentsMigration();
    const manifest = await loadTaskflowManifest();
    expect(manifest.services[0]?.auth).toEqual({ type: "bearer", env: SECRET_NAME });
    expect(JSON.stringify(manifest)).not.toContain(SECRET);
    await grantBearer(DOCUMENTS_ID);
    const calls: CapturedCall[] = [];
    const restore = installFakeFetch(calls, `фрагмент ${SECRET}`);
    try {
      const model = scripted([
        toolOutput([{ id: "call_rag_secret", name: "rag_search", arguments: '{"query":"договор"}' }]),
        textOutput("скрыто"),
      ]);
      const executed = await executeRun(
        DOCUMENTS_ID,
        "найди договор",
        model,
        catalog(manifest),
        FILE_ROOT,
      );
      expect(calls[0]?.authorization).toBe(`Bearer ${SECRET}`);
      const second = model.inputs[1];
      expect(JSON.stringify(second?.messages)).not.toContain(SECRET);
      expect(JSON.stringify(second?.messages)).toContain(REDACTED);
      const steps = await sql<{ request_excerpt: string | null; response_excerpt: string | null; error: string | null }[]>`
        select request_excerpt, response_excerpt, error
        from run_steps
        where run_id = ${executed.runId}
      `;
      expect(steps.length).toBeGreaterThan(0);
      for (const step of steps) {
        expect(step.request_excerpt ?? "").not.toContain(SECRET);
        expect(step.response_excerpt ?? "").not.toContain(SECRET);
        expect(step.error ?? "").not.toContain(SECRET);
      }
      const storedResults = await sql<{ excerpt: string | null }[]>`
        select result.excerpt
        from service_results as result
        join service_invocations as invocation on invocation.id = result.invocation_id
        where invocation.run_id = ${executed.runId}
      `;
      expect(storedResults.length).toBeGreaterThan(0);
      for (const row of storedResults) {
        expect(row.excerpt ?? "").not.toContain(SECRET);
      }
    } finally {
      restore();
    }
  });

  it("должен второй прогон миграции не изменить строку клерка и не создать второго documents", async () => {
    const migrationText = await readFile("migrations/014_documents_agent.sql", "utf8");
    expect(migrationText.toLowerCase()).toContain("on conflict (tenant_id, slug) do nothing");
    expect(migrationText.toLowerCase()).not.toContain("do update");
    expect(migrationText.toLowerCase()).not.toContain("route_rules");
    expect(migrationText).not.toContain(SECRET);
    expect(migrationText).not.toContain(CLERK_ID);

    const clerkBefore = await readAgent("clerk");
    await applyDocumentsMigration();
    expect(await readAgent("clerk")).toEqual(clerkBefore);
    expect(await readAgent("documents")).toEqual({
      id: DOCUMENTS_ID,
      tenant_id: "local",
      slug: "documents",
      display_name: "Документы",
      system_prompt: PROMPT,
      model_alias: "agent",
      provider: "local",
      max_steps: 4,
      max_completion_tokens: 4096,
      tool_allowlist: ["rag_search"],
    });

    await sql`
      update agents
      set system_prompt = 'временная смена',
          display_name = 'Временное',
          max_steps = 5
      where id = ${DOCUMENTS_ID}
    `;
    await applyDocumentsMigration();

    expect(await readAgent("clerk")).toEqual(clerkBefore);
    const changed = await readAgent("documents");
    expect(changed).toMatchObject({
      id: DOCUMENTS_ID,
      slug: "documents",
      display_name: "Временное",
      system_prompt: "временная смена",
      max_steps: 5,
      tool_allowlist: ["rag_search"],
    });
    const counts = await sql<{ agents: number; documents: number; rules: number }[]>`
      select
        (select count(*)::int from agents) as agents,
        (select count(*)::int from agents where slug = 'documents') as documents,
        (select count(*)::int from route_rules where agent_id = ${DOCUMENTS_ID}::uuid) as rules
    `;
    expect(counts[0]).toEqual({ agents: 2, documents: 1, rules: 0 });
  });
});

function catalog(manifest: ServicesManifest): ServiceCatalog {
  return createServiceCatalog({
    sql,
    manifest,
    vault: createSecretVault(sql, CONNECTOR_KEY),
    redactSecrets: [],
  });
}

async function grantBearer(agentId: string): Promise<void> {
  const vault = createSecretVault(sql, CONNECTOR_KEY);
  await vault.put({ tenantId: "local", name: SECRET_NAME, plaintext: SECRET });
  await vault.grant({
    tenantId: "local",
    secretName: SECRET_NAME,
    agentId,
    department: null,
  });
}

async function loadTaskflowManifest(): Promise<ServicesManifest> {
  const raw = await readFile("config/taskflow.services.json", "utf8");
  const sha = createHash("sha256").update(raw, "utf8").digest("hex");
  const loaded = await readServiceManifest(configFor("config/taskflow.services.json", sha));
  if (loaded === null) {
    throw new Error("taskflow manifest was not loaded");
  }
  return loaded.manifest;
}

function configFor(file: string, sha: string): Config {
  return {
    ...loadConfig(),
    servicesManifestPath: file,
    servicesManifestSha256: sha,
    connectorSecretsKey: CONNECTOR_KEY,
  };
}

async function applyDocumentsMigration(): Promise<void> {
  await sql.file(path.resolve("migrations/014_documents_agent.sql"));
}

async function readAgent(slug: string): Promise<AgentRow> {
  const rows = await sql<AgentRow[]>`
    select
      id,
      tenant_id,
      slug,
      display_name,
      system_prompt,
      model_alias,
      provider,
      max_steps,
      max_completion_tokens,
      tool_allowlist
    from agents
    where slug = ${slug}
  `;
  if (rows.length !== 1) {
    throw new Error(`agent ${slug} count ${rows.length}`);
  }
  const row = rows[0];
  if (row === undefined) {
    throw new Error(`agent ${slug} missing`);
  }
  return row;
}

async function executeRun(
  agentId: string,
  message: string,
  model: ChatModel,
  services: ServiceCatalog,
  fileRoot: string,
): Promise<ExecutedRun> {
  const queue = createRunQueue(sql);
  const journal = createRunJournal(sql, []);
  const idempotencyKey = `seam-${randomUUID()}`;
  const enqueued = await queue.enqueue({
    tenantId: "local",
    agentId,
    source: "api",
    idempotencyKey,
    message,
    chatId: null,
  });
  const claimed = await queue.claimNext(WORKER_ID, 120);
  if (claimed === null || claimed.id !== enqueued.run.id) {
    throw new Error("claim did not take the enqueued run");
  }
  const runner = new OpenAICompatRunner({
    loadAgent(agentIdToLoad: string) {
      return loadRunnerAgent(sql, agentIdToLoad);
    },
    fileRoot,
    secrets: [],
    sql,
    services,
  });
  await runner.run(claimed, {
    workerId: WORKER_ID,
    leaseSeconds: 120,
    model,
    tools: toolRegistry,
    heartbeat(runId, workerId, leaseSeconds) {
      return queue.heartbeat(runId, workerId, leaseSeconds);
    },
    finish(runId, workerId, outcome) {
      return queue.finish(runId, workerId, outcome);
    },
    appendStep(step) {
      return journal.appendStep(step);
    },
  });
  return { runId: claimed.id, idempotencyKey };
}

interface StoredRun {
  status: string;
  model_alias: string | null;
  provider: string | null;
  error: string | null;
  final_text: string | null;
}

async function storedRun(runId: string): Promise<StoredRun> {
  const rows = await sql<StoredRun[]>`
    select status, model_alias, provider, error, final_text
    from runs
    where id = ${runId}
  `;
  const row = rows[0];
  if (row === undefined) {
    throw new Error("run was not stored");
  }
  return row;
}

function scripted(outputs: readonly ModelOutput[]): ScriptedModel {
  const inputs: ModelInput[] = [];
  return {
    inputs,
    complete(input: ModelInput): Promise<ModelOutput> {
      const next = outputs[inputs.length];
      const stored: ModelInput = {
        model: input.model,
        temperature: input.temperature,
        maxTokens: input.maxTokens,
        tools: input.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        })),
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
      };
      if (input.reasoningEffort !== undefined) {
        stored.reasoningEffort = input.reasoningEffort;
      }
      inputs.push(stored);
      if (next === undefined) {
        return Promise.reject(new Error("model script exhausted"));
      }
      return Promise.resolve(next);
    },
  };
}

function textOutput(content: string | null): ModelOutput {
  return {
    content,
    toolCalls: [],
    promptTokens: 1,
    completionTokens: 1,
    model: "reported",
  };
}

function toolOutput(calls: readonly ToolCall[]): ModelOutput {
  return {
    content: null,
    toolCalls: calls,
    promptTokens: 1,
    completionTokens: 1,
    model: "reported",
  };
}

// Порт 9 из примера ниже непривилегированной границы. Подмена fetch
// принимает адрес манифеста и не открывает живой TaskFlow.
function installFakeFetch(calls: CapturedCall[], replyText: string): () => void {
  const previous = globalThis.fetch;
  const fake: typeof fetch = (input, init) => {
    const body = bodyText(init?.body);
    calls.push({
      url: requestUrl(input),
      method: init?.method ?? "GET",
      authorization: headerValue(init?.headers, "authorization"),
      idempotencyKey: headerValue(init?.headers, "idempotency-key"),
      contractHeader: headerValue(init?.headers, "x-contract-version"),
      body,
    });
    const request = requestSchema.safeParse(JSON.parse(body) as unknown);
    if (!request.success) {
      return Promise.resolve(new Response("{}", { status: 500 }));
    }
    const payload = JSON.stringify({
      contract: "harness.tool.v2",
      ok: true,
      text: replyText,
      truncated: false,
      duration_ms: 4,
      blobs: [],
      nonce: request.data.nonce,
      run_id: request.data.run_id,
      tool_call_id: request.data.tool_call_id,
    });
    return Promise.resolve(
      new Response(payload, {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      }),
    );
  };
  globalThis.fetch = fake;
  return () => {
    globalThis.fetch = previous;
  };
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

function bodyText(body: RequestInit["body"]): string {
  if (body === undefined || body === null) {
    return "";
  }
  if (typeof body === "string") {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body).toString("utf8");
  }
  if (body instanceof ArrayBuffer) {
    return Buffer.from(new Uint8Array(body)).toString("utf8");
  }
  if (body instanceof URLSearchParams) {
    return body.toString();
  }
  throw new Error("unexpected fetch body");
}

function headerValue(
  headers: RequestInit["headers"],
  name: "authorization" | "idempotency-key" | "x-contract-version",
): string | undefined {
  if (headers === undefined) {
    return undefined;
  }
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      if (key !== undefined && key.toLowerCase() === name) {
        return value;
      }
    }
    return undefined;
  }
  const descriptor = Object.getOwnPropertyDescriptor(headers, name);
  if (descriptor !== undefined && typeof descriptor.value === "string") {
    return descriptor.value;
  }
  return undefined;
}
