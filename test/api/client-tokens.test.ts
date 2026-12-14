import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { assembleClientCredentials, bearerMatchesAny, clientTokenDigest } from "../../src/api/auth.js";
import { createApi } from "../../src/api/app.js";
import { ApiConfigError } from "../../src/api/errors.js";
import { openApi } from "../../src/api/index.js";
import { ConfigError, loadConfig, logger, readClientTokenHashes } from "../../src/config.js";
import { sql } from "../helpers/db.js";

const LEGACY = "test-secret-value";
const ALPHA = "test-secret-value-1";
const PHONE = "test-secret-value-2";
const ALPHA_NAME = "alpha";
const PHONE_NAME = "phone";

const alphaLine = hashLine(ALPHA_NAME, ALPHA);
const phoneLine = hashLine(PHONE_NAME, PHONE);

const config = loadConfig();
const secretMarkers = [LEGACY, ALPHA, PHONE, config.databaseUrl];
if (config.harnessTestDatabaseUrl !== null && config.harnessTestDatabaseUrl.length > 0) {
  secretMarkers.push(config.harnessTestDatabaseUrl);
}

interface HttpApp {
  request(input: string, init?: RequestInit): Promise<Response> | Response;
}

const scratch: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of scratch.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("client tokens", () => {
  it("должен пустить второй именованный токен и после удаления его хеша ответить 401, не погасив первый", async () => {
    const file = await writeHashFile(hashFile([alphaLine, phoneLine]), 0o600);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- временный файл хешей
    const stored = await readFile(file, "utf8");
    expect(stored).not.toContain(LEGACY);
    expect(stored).not.toContain(ALPHA);
    expect(stored).not.toContain(PHONE);

    const info = vi.spyOn(logger, "info");
    const firstApp = await apiWithHashFile(file);
    const phoneCreated = await postRuns(firstApp, PHONE, runBody("named-phone", "второй"));
    expect(phoneCreated.status).toBe(201);
    expect((await readObject(phoneCreated)).reason).toBe("created");

    const alphaCreated = await postRuns(firstApp, ALPHA, runBody("named-alpha", "первый"));
    expect(alphaCreated.status).toBe(201);

    await rewriteHashFile(file, hashFile([alphaLine]));
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- временный файл хешей
    const after = await readFile(file, "utf8");
    expect(after).toContain(alphaLine);
    expect(after).not.toContain(phoneLine.slice(PHONE_NAME.length));

    const reloaded = await apiWithHashFile(file);
    const revoked = await postRuns(reloaded, PHONE, runBody("named-phone-again", "отозван"));
    expect(revoked.status).toBe(401);
    expect(await readObject(revoked)).toEqual({ reason: "unauthorized" });

    const kept = await postRuns(reloaded, ALPHA, runBody("named-alpha-kept", "живой"));
    expect(kept.status).toBe(201);
    expect((await readObject(kept)).reason).toBe("created");

    const legacy = await postRuns(reloaded, LEGACY, runBody("named-legacy-kept", "legacy"));
    expect(legacy.status).toBe(201);

    const logged = JSON.stringify(info.mock.calls);
    expect(logged).not.toContain(LEGACY);
    expect(logged).not.toContain(ALPHA);
    expect(logged).not.toContain(PHONE);
  });

  it("должен выйти до listen, если HARNESS_API_TOKEN пуст и файл хешей пуст", async () => {
    const file = await writeHashFile("", 0o600);
    const parsed = await readClientTokenHashes(
      loadConfig(apiEnv({ HARNESS_API_TOKEN: "", CLIENT_TOKEN_HASHES: file })),
    );
    expect(parsed).toEqual([]);

    const outcome = await openCaptured(
      apiEnv({ HARNESS_API_TOKEN: "", CLIENT_TOKEN_HASHES: file }),
    );
    expect(outcome.listened).toBe(false);
    expect(outcome.error).toBeInstanceOf(ApiConfigError);
    if (outcome.error instanceof ApiConfigError) {
      expect(outcome.error.message).toBe("api token is empty");
      expect(outcome.error.message).not.toContain(LEGACY);
    }
  });

  it("должен выйти до listen, если HARNESS_API_TOKEN пуст, а файл хешей непустой и верный", async () => {
    const file = await writeHashFile(hashFile([alphaLine, phoneLine]), 0o600);
    const parsed = await readClientTokenHashes(
      loadConfig(apiEnv({ HARNESS_API_TOKEN: "", CLIENT_TOKEN_HASHES: file })),
    );
    expect(parsed.map((row) => row.name)).toEqual([ALPHA_NAME, PHONE_NAME]);

    const outcome = await openCaptured(
      apiEnv({ HARNESS_API_TOKEN: "", CLIENT_TOKEN_HASHES: file }),
    );
    expect(outcome.listened).toBe(false);
    expect(outcome.error).toBeInstanceOf(ApiConfigError);
    if (outcome.error instanceof ApiConfigError) {
      expect(outcome.error.message).toBe("api token is empty");
    }
  });

  it("должен отвергнуть файл с режимом слабее 0600 до listen", async () => {
    const file = await writeHashFile(hashFile([alphaLine]), 0o644);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- проверка режима фикстуры
    const info = await stat(file);
    expect(info.mode & 0o077).not.toBe(0);

    const outcome = await openCaptured(
      apiEnv({ HARNESS_API_TOKEN: LEGACY, CLIENT_TOKEN_HASHES: file }),
    );
    expect(outcome.listened).toBe(false);
    expect(outcome.error).toBeInstanceOf(ConfigError);
    if (outcome.error instanceof ConfigError) {
      expect(outcome.error.code).toBe("config_invalid");
      expect(outcome.error.message).toBe("invalid config: CLIENT_TOKEN_HASHES");
      expect(outcome.error.message).not.toContain(LEGACY);
    }
  });

  it("должен выйти до listen, если файл хешей недействителен", async () => {
    const validHash = alphaLine.slice(ALPHA_NAME.length + 1);
    const samples: { label: string; contents: string }[] = [
      {
        label: "duplicate",
        contents: hashFile([alphaLine, hashLine(ALPHA_NAME, PHONE)]),
      },
      {
        label: "legacy-name",
        contents: hashFile([hashLine("legacy", PHONE)]),
      },
      {
        label: "blank-line",
        contents: `${alphaLine}\n\n${phoneLine}\n`,
      },
      {
        label: "comment",
        contents: `# note\n${alphaLine}\n`,
      },
      {
        label: "uppercase",
        contents: `${ALPHA_NAME} ${validHash.toUpperCase()}\n`,
      },
      {
        label: "same-digest",
        contents: hashFile([alphaLine, hashLine("tablet", ALPHA)]),
      },
      {
        label: "legacy-digest",
        contents: hashFile([hashLine(PHONE_NAME, LEGACY)]),
      },
    ];

    for (const sample of samples) {
      const file = await writeHashFile(sample.contents, 0o600);
      const outcome = await openCaptured(
        apiEnv({ HARNESS_API_TOKEN: LEGACY, CLIENT_TOKEN_HASHES: file }),
      );
      expect(outcome.listened, sample.label).toBe(false);
      expect(outcome.error, sample.label).toBeInstanceOf(ConfigError);
      if (outcome.error instanceof ConfigError) {
        expect(outcome.error.message, sample.label).toBe("invalid config: CLIENT_TOKEN_HASHES");
        expect(outcome.error.message, sample.label).not.toContain(LEGACY);
      }
    }
  });

  it("должен отвергнуть файл хешей больше 64 КиБ до listen", async () => {
    const file = await writeHashFile("a".repeat(64 * 1024 + 1), 0o600);
    const outcome = await openCaptured(
      apiEnv({ HARNESS_API_TOKEN: LEGACY, CLIENT_TOKEN_HASHES: file }),
    );
    expect(outcome.listened).toBe(false);
    expect(outcome.error).toBeInstanceOf(ConfigError);
    if (outcome.error instanceof ConfigError) {
      expect(outcome.error.message).toBe("invalid config: CLIENT_TOKEN_HASHES");
      expect(outcome.error.message).not.toContain(LEGACY);
    }
  });

  it("должен собрать legacy и два разных хеша", () => {
    const rows = assembleClientCredentials(LEGACY, [
      { name: ALPHA_NAME, sha256: createHash("sha256").update(ALPHA, "utf8").digest() },
      { name: PHONE_NAME, sha256: createHash("sha256").update(PHONE, "utf8").digest() },
    ]);
    expect(rows.map((row) => row.name)).toEqual(["legacy", ALPHA_NAME, PHONE_NAME]);
  });

  it("должен не собрать два имени с одной суммой и сумму legacy", () => {
    const repeated = createHash("sha256").update(ALPHA, "utf8").digest();
    expect(() =>
      assembleClientCredentials(LEGACY, [
        { name: ALPHA_NAME, sha256: repeated },
        { name: "tablet", sha256: Buffer.from(repeated) },
      ]),
    ).toThrow(ApiConfigError);

    const legacyDigest = createHash("sha256").update(LEGACY, "utf8").digest();
    let thrown: unknown;
    try {
      assembleClientCredentials(LEGACY, [{ name: PHONE_NAME, sha256: legacyDigest }]);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ApiConfigError);
    if (thrown instanceof ApiConfigError) {
      expect(thrown.message).toBe("client token configuration is invalid");
      expect(thrown.message).not.toContain(LEGACY);
      expect(thrown.message).not.toContain(ALPHA);
    }
  });

  it("должен на GET /health без токена ответить 200", async () => {
    const file = await writeHashFile(hashFile([alphaLine, phoneLine]), 0o600);
    const app = await apiWithHashFile(file);

    const health = await send(app, "/health");
    expect(health.status).toBe(200);
    expect(await readObject(health)).toEqual({ ok: true });

    const healthWithWrongToken = await send(app, "/health", {
      headers: { authorization: "Bearer test-secret-value-9" },
    });
    expect(healthWithWrongToken.status).toBe(200);

    const denied = await send(app, "/v1/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(runBody("no-bearer", "нет")),
    });
    expect(denied.status).toBe(401);
    expect(await readObject(denied)).toEqual({ reason: "unauthorized" });

    const mismatched = await postRuns(app, "test-secret-value-9", runBody("bad-bearer", "чужой"));
    expect(mismatched.status).toBe(401);
    expect(await readObject(mismatched)).toEqual({ reason: "unauthorized" });
  });

  it("должен прочитать запуск арендатора local любым верным токеном, который знает id", async () => {
    const file = await writeHashFile(hashFile([alphaLine, phoneLine]), 0o600);
    const app = await apiWithHashFile(file);
    const created = await postRuns(app, PHONE, runBody("read-any", "вопрос"));
    expect(created.status).toBe(201);
    const id = requiredString((await readObject(created)).id);

    for (const token of [PHONE, ALPHA, LEGACY]) {
      const response = await send(app, `/v1/runs/${id}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(200);
      const payload = await readObject(response);
      const run = requiredRecord(payload.run);
      expect(run.id).toBe(id);
      expect(run.tenant_id).toBe("local");
      expect(JSON.stringify(payload)).not.toContain("authorization");
    }

    const wrong = await send(app, `/v1/runs/${id}`, {
      headers: { authorization: "Bearer test-secret-value-9" },
    });
    expect(wrong.status).toBe(401);

    const otherAgentId = "00000000-0000-4000-8000-0000000000ab";
    await sql`
      insert into agents (
        id, tenant_id, slug, display_name, system_prompt, model_alias, provider, max_steps, tool_allowlist
      ) values (
        ${otherAgentId},
        'other',
        'foreign',
        'Чужой',
        'prompt',
        'agent',
        'local',
        8,
        array['read_file', 'list_dir']::text[]
      )
    `;
    const inserted = await sql<{ id: string }[]>`
      insert into runs (
        tenant_id, agent_id, source, status, payload, idempotency_key
      ) values (
        'other',
        ${otherAgentId},
        'api',
        'queued',
        ${sql.json({ message: "чужой" })},
        'other-key'
      )
      returning id
    `;
    const foreignId = requiredString(inserted[0]?.id);
    const hidden = await send(app, `/v1/runs/${foreignId}`, {
      headers: { authorization: `Bearer ${ALPHA}` },
    });
    expect(hidden.status).toBe(404);
    expect(await readObject(hidden)).toEqual({ reason: "not_found" });
  });

  it("должен при повторе ключа другим токеном вернуть replay и тот же id", async () => {
    const file = await writeHashFile(hashFile([alphaLine]), 0o600);
    const app = await apiWithHashFile(file);
    const first = await postRuns(app, LEGACY, runBody("same-across-tokens", "первый"));
    expect(first.status).toBe(201);
    const created = await readObject(first);
    const id = requiredString(created.id);

    const second = await postRuns(app, ALPHA, runBody("same-across-tokens", "второй"));
    expect(second.status).toBe(200);
    expect(await readObject(second)).toEqual({
      id,
      reason: "replay",
      status: "queued",
    });

    const stored = await sql<{ payload: unknown }[]>`
      select payload from runs where id = ${id}
    `;
    expect(stored).toHaveLength(1);
    expect(stored[0]?.payload).toEqual({ message: "первый" });
  });

  it("должен при живом чате другим токеном ответить 202 buffered и не создать второй запуск", async () => {
    const file = await writeHashFile(hashFile([phoneLine]), 0o600);
    const app = await apiWithHashFile(file);
    const chatId = "5150";
    const first = await postRuns(app, LEGACY, {
      agent_slug: "clerk",
      idempotency_key: "dialog-token-a",
      message: "один",
      chat_id: chatId,
    });
    expect(first.status).toBe(201);
    const liveId = requiredString((await readObject(first)).id);

    const second = await postRuns(app, PHONE, {
      agent_slug: "clerk",
      idempotency_key: "dialog-token-b",
      message: "два",
      chat_id: chatId,
    });
    expect(second.status).toBe(202);
    const body = await readObject(second);
    expect(body).toEqual({ reason: "buffered" });
    expect(Object.hasOwn(body, "id")).toBe(false);
    expect(Object.hasOwn(body, "status")).toBe(false);
    expect(await countRuns()).toBe(1);

    const stored = await sql<{ id: string }[]>`select id from runs`;
    expect(stored).toHaveLength(1);
    expect(stored[0]?.id).toBe(liveId);
  });

  it("должен сравнить предъявленный bearer со всеми хешами равной длины и не выйти на первом совпадении", () => {
    const first = createHash("sha256").update(LEGACY, "utf8").digest();
    const second = createHash("sha256").update(PHONE, "utf8").digest();
    const spy = vi.spyOn(clientTokenDigest, "equal");
    try {
      expect(bearerMatchesAny([first, second], `Bearer ${LEGACY}`)).toBe(true);
      expect(spy).toHaveBeenCalledTimes(2);
      for (const call of spy.mock.calls) {
        const left = call[0];
        const right = call[1];
        expect(left.length).toBe(right.length);
        expect(left.length).toBe(32);
      }

      spy.mockClear();
      expect(bearerMatchesAny([first, second], `Bearer ${PHONE}`)).toBe(true);
      expect(spy).toHaveBeenCalledTimes(2);

      spy.mockClear();
      expect(bearerMatchesAny([first, second], "Bearer test-secret-value-9")).toBe(false);
      expect(spy).toHaveBeenCalledTimes(2);

      spy.mockClear();
      expect(bearerMatchesAny([first, second], undefined)).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

function hashLine(name: string, secret: string): string {
  const hex = createHash("sha256").update(secret, "utf8").digest("hex");
  return `${name} ${hex}`;
}

function hashFile(lines: readonly string[]): string {
  return `${lines.join("\n")}\n`;
}

function apiEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, ...overrides };
}

async function apiWithHashFile(file: string): Promise<HttpApp> {
  const loaded = loadConfig(apiEnv({ HARNESS_API_TOKEN: LEGACY, CLIENT_TOKEN_HASHES: file }));
  const clientTokens = await readClientTokenHashes(loaded);
  return createApi({ sql, token: LEGACY, clientTokens });
}

async function writeHashFile(contents: string, mode: number): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "harness-h3p1-"));
  scratch.push(dir);
  const file = path.join(dir, "client-token-hashes");
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- временный файл хешей вне репозитория
  await writeFile(file, contents, { encoding: "utf8", mode: 0o600 });
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- режим задаёт тест
  await chmod(file, mode);
  return file;
}

async function rewriteHashFile(file: string, contents: string): Promise<void> {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- перезапись временного файла хешей
  await writeFile(file, contents, { encoding: "utf8", mode: 0o600 });
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- режим после перезаписи
  await chmod(file, 0o600);
}

async function openCaptured(
  env: NodeJS.ProcessEnv,
): Promise<{ error: unknown; listened: boolean }> {
  let listened = false;
  try {
    await openApi({
      env,
      listen: () => {
        listened = true;
        throw new Error("listen was called");
      },
    });
    return { error: new Error("openApi resolved"), listened };
  } catch (error) {
    return { error, listened };
  }
}

function runBody(idempotencyKey: string, message: string): Record<string, string> {
  return {
    agent_slug: "clerk",
    idempotency_key: idempotencyKey,
    message,
  };
}

function postRuns(app: HttpApp, token: string, body: Record<string, unknown>): Promise<Response> {
  return send(app, "/v1/runs", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function send(app: HttpApp, input: string, init?: RequestInit): Promise<Response> {
  const response = await app.request(input, init);
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  return response;
}

async function readObject(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  for (const secret of secretMarkers) {
    if (secret.length > 0 && text.includes(secret)) {
      throw new Error("response contains a secret");
    }
  }
  const value = JSON.parse(text) as unknown;
  return requiredRecord(value);
}

function requiredRecord(value: unknown): Record<string, unknown> {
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

async function countRuns(): Promise<number> {
  const rows = await sql<{ count: number }[]>`select count(*)::int as count from runs`;
  const count = rows[0]?.count;
  if (typeof count !== "number") {
    throw new Error("count missing");
  }
  return count;
}
