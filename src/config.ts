import { createHash, timingSafeEqual } from "node:crypto";
import { open, readFile, type FileHandle } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseServicesManifest, type ServicesManifest } from "../contract/manifest.js";
import pino from "pino";
import { z } from "zod";

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  HARNESS_TEST_DATABASE_URL: z.string().min(1).optional(),
  LITELLM_BASE_URL: z.url().default("http://127.0.0.1:4000/v1"),
  LITELLM_ALLOWED_HOSTS: z.string().default(""),
  LITELLM_API_KEY: z.string().default(""),
  CONNECTOR_SECRETS_KEY: z.string().default(""),
  HARNESS_API_TOKEN: z.string().default(""),
  CLIENT_TOKEN_HASHES: z.string().min(1).optional(),
  HARNESS_ADMIN_TOKEN: z.string().default(""),
  TELEGRAM_BOT_TOKEN: z.string().default(""),
  TELEGRAM_ALLOWED_USER_IDS: z.string().default(""),
  AGENT_SLUG: z.string().min(1).default("clerk"),
  FILE_ROOT: z.string().min(1).default("./workspace"),
  WORKER_ID: z.string().min(1).optional(),
  LEASE_SECONDS: z.coerce.number().int().positive().default(120),
  HEARTBEAT_SECONDS: z.coerce.number().int().positive().default(15),
  MODEL_SLOTS: z.coerce.number().int().positive().default(1),
  HARNESS_LIVE_MODEL: z.string().min(1).optional(),
  SERVICES_MANIFEST: z.string().min(1).optional(),
  SERVICES_MANIFEST_SHA256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});

export interface Config {
  databaseUrl: string;
  harnessTestDatabaseUrl: string | null;
  litellmBaseUrl: string;
  litellmAllowedHosts: readonly string[];
  litellmApiKey: string;
  connectorSecretsKey: string;
  harnessApiToken: string;
  /** Путь к файлу хешей именованных токенов. null — файл не задан. */
  clientTokenHashesPath: string | null;
  harnessAdminToken: string;
  telegramBotToken: string;
  telegramAllowedUserIds: readonly string[];
  agentSlug: string;
  fileRoot: string;
  workerId: string;
  leaseSeconds: number;
  heartbeatSeconds: number;
  modelSlots: number;
  harnessLiveModel: string | null;
  servicesManifestPath: string | null;
  servicesManifestSha256: string | null;
}

export class ConfigError extends Error {
  readonly code = "config_invalid";

  constructor(fields: readonly string[]) {
    super(`invalid config: ${fields.join(", ")}`);
    this.name = "ConfigError";
  }
}

export const logger = pino({
  level: "info",
  redact: {
    paths: [
      "DATABASE_URL",
      "databaseUrl",
      "HARNESS_TEST_DATABASE_URL",
      "harnessTestDatabaseUrl",
      "LITELLM_API_KEY",
      "litellmApiKey",
      "HARNESS_API_TOKEN",
      "harnessApiToken",
      "HARNESS_ADMIN_TOKEN",
      "harnessAdminToken",
      "TELEGRAM_BOT_TOKEN",
      "telegramBotToken",
      "CONNECTOR_SECRETS_KEY",
      "connectorSecretsKey",
      "password",
      "authorization",
      "Authorization",
    ],
    censor: "[redacted]",
  },
  serializers: {
    err(error: unknown): { type: string; code: string } {
      return {
        type: error instanceof Error ? error.name : "unknown",
        code: errorCode(error),
      };
    },
  },
});

/** Единственное чтение process.env. Ошибка — исключение, процесс завершает точка входа. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(pickEnv(env));
  if (!parsed.success) {
    throw new ConfigError(fieldNames(parsed.error.issues));
  }

  const data = parsed.data;
  const litellmAllowedHosts = parseHostList(data.LITELLM_ALLOWED_HOSTS);
  assertLitellmBaseUrl(data.LITELLM_BASE_URL, litellmAllowedHosts);
  return {
    databaseUrl: data.DATABASE_URL,
    harnessTestDatabaseUrl: data.HARNESS_TEST_DATABASE_URL ?? null,
    litellmBaseUrl: data.LITELLM_BASE_URL,
    litellmAllowedHosts,
    litellmApiKey: data.LITELLM_API_KEY,
    connectorSecretsKey: data.CONNECTOR_SECRETS_KEY,
    harnessApiToken: data.HARNESS_API_TOKEN,
    clientTokenHashesPath: data.CLIENT_TOKEN_HASHES ?? null,
    harnessAdminToken: data.HARNESS_ADMIN_TOKEN,
    telegramBotToken: data.TELEGRAM_BOT_TOKEN,
    telegramAllowedUserIds: parseIdList(data.TELEGRAM_ALLOWED_USER_IDS),
    agentSlug: data.AGENT_SLUG,
    fileRoot: data.FILE_ROOT,
    workerId: data.WORKER_ID ?? hostname(),
    leaseSeconds: data.LEASE_SECONDS,
    heartbeatSeconds: data.HEARTBEAT_SECONDS,
    modelSlots: data.MODEL_SLOTS,
    harnessLiveModel: data.HARNESS_LIVE_MODEL ?? null,
    servicesManifestPath: data.SERVICES_MANIFEST ?? null,
    servicesManifestSha256: data.SERVICES_MANIFEST_SHA256 ?? null,
  };
}

export interface ServiceManifestLoad {
  manifest: ServicesManifest;
}

/** Как у сейфа: пустой и короткий ключ не открывают bearer. Длиннее тоже не кладём в процесс. */
const CONNECTOR_KEY_MIN = 16;
const CONNECTOR_KEY_MAX = 256;

/**
 * Пустой путь не включает HTTP. Битый файл или сумма останавливают процесс до захвата.
 * auth.env — имя секрета в сейфе, не ключ process.env и не значение.
 * При bearer пустой, короткий или слишком длинный CONNECTOR_SECRETS_KEY — ConfigError
 * с именем поля, без значения.
 */
export async function readServiceManifest(config: Config): Promise<ServiceManifestLoad | null> {
  if (config.servicesManifestPath === null && config.servicesManifestSha256 === null) {
    return null;
  }
  if (config.servicesManifestPath === null || config.servicesManifestSha256 === null) {
    throw new ConfigError(["SERVICES_MANIFEST"]);
  }
  let raw: string;
  try {
    // Путь манифеста задаёт оператор в конфигурации, не модель.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- путь из конфига процесса
    raw = await readFile(config.servicesManifestPath, "utf8");
  } catch {
    throw new ConfigError(["SERVICES_MANIFEST"]);
  }
  const actual = createHash("sha256").update(raw, "utf8").digest();
  const expected = Buffer.from(config.servicesManifestSha256, "hex");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new ConfigError(["SERVICES_MANIFEST_SHA256"]);
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw) as unknown;
  } catch {
    throw new ConfigError(["SERVICES_MANIFEST"]);
  }
  const parsed = parseServicesManifest(parsedJson);
  if (!parsed.ok) {
    throw new ConfigError(["SERVICES_MANIFEST"]);
  }
  if (manifestNeedsBearer(parsed.value) && !connectorKeyAcceptable(config.connectorSecretsKey)) {
    throw new ConfigError(["CONNECTOR_SECRETS_KEY"]);
  }
  logger.info({ services: parsed.value.services.length }, "service manifest loaded");
  return { manifest: parsed.value };
}

function manifestNeedsBearer(manifest: ServicesManifest): boolean {
  for (const service of manifest.services) {
    if (service.auth.type === "bearer") {
      return true;
    }
  }
  return false;
}

function connectorKeyAcceptable(key: string): boolean {
  return key.length >= CONNECTOR_KEY_MIN && key.length <= CONNECTOR_KEY_MAX;
}

export function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = error.code;
    if (typeof code === "string" && code.length > 0 && code.length <= 64) {
      return code;
    }
  }
  return "unknown";
}

export function isMainModule(moduleUrl: string): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  return path.resolve(entry) === fileURLToPath(moduleUrl);
}

function pickEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const raw: Record<string, string> = Object.create(null) as Record<string, string>;
  const databaseUrl = trimmed(env.DATABASE_URL);
  if (databaseUrl !== undefined) {
    raw.DATABASE_URL = databaseUrl;
  }
  const testDatabaseUrl = trimmed(env.HARNESS_TEST_DATABASE_URL);
  if (testDatabaseUrl !== undefined) {
    raw.HARNESS_TEST_DATABASE_URL = testDatabaseUrl;
  }
  const litellmBaseUrl = trimmed(env.LITELLM_BASE_URL);
  if (litellmBaseUrl !== undefined) {
    raw.LITELLM_BASE_URL = litellmBaseUrl;
  }
  if (env.LITELLM_ALLOWED_HOSTS !== undefined) {
    raw.LITELLM_ALLOWED_HOSTS = env.LITELLM_ALLOWED_HOSTS;
  }
  if (env.LITELLM_API_KEY !== undefined) {
    raw.LITELLM_API_KEY = env.LITELLM_API_KEY;
  }
  if (env.HARNESS_API_TOKEN !== undefined) {
    raw.HARNESS_API_TOKEN = env.HARNESS_API_TOKEN;
  }
  const clientTokenHashes = trimmed(env.CLIENT_TOKEN_HASHES);
  if (clientTokenHashes !== undefined) {
    raw.CLIENT_TOKEN_HASHES = clientTokenHashes;
  }
  if (env.HARNESS_ADMIN_TOKEN !== undefined) {
    raw.HARNESS_ADMIN_TOKEN = env.HARNESS_ADMIN_TOKEN;
  }
  if (env.CONNECTOR_SECRETS_KEY !== undefined) {
    raw.CONNECTOR_SECRETS_KEY = env.CONNECTOR_SECRETS_KEY;
  }
  if (env.TELEGRAM_BOT_TOKEN !== undefined) {
    raw.TELEGRAM_BOT_TOKEN = env.TELEGRAM_BOT_TOKEN;
  }
  if (env.TELEGRAM_ALLOWED_USER_IDS !== undefined) {
    raw.TELEGRAM_ALLOWED_USER_IDS = env.TELEGRAM_ALLOWED_USER_IDS;
  }
  const agentSlug = trimmed(env.AGENT_SLUG);
  if (agentSlug !== undefined) {
    raw.AGENT_SLUG = agentSlug;
  }
  const fileRoot = trimmed(env.FILE_ROOT);
  if (fileRoot !== undefined) {
    raw.FILE_ROOT = fileRoot;
  }
  const workerId = trimmed(env.WORKER_ID);
  if (workerId !== undefined) {
    raw.WORKER_ID = workerId;
  }
  const leaseSeconds = trimmed(env.LEASE_SECONDS);
  if (leaseSeconds !== undefined) {
    raw.LEASE_SECONDS = leaseSeconds;
  }
  const heartbeatSeconds = trimmed(env.HEARTBEAT_SECONDS);
  if (heartbeatSeconds !== undefined) {
    raw.HEARTBEAT_SECONDS = heartbeatSeconds;
  }
  const modelSlots = trimmed(env.MODEL_SLOTS);
  if (modelSlots !== undefined) {
    raw.MODEL_SLOTS = modelSlots;
  }
  const liveModel = trimmed(env.HARNESS_LIVE_MODEL);
  if (liveModel !== undefined) {
    raw.HARNESS_LIVE_MODEL = liveModel;
  }
  const manifest = trimmed(env.SERVICES_MANIFEST);
  if (manifest !== undefined) {
    raw.SERVICES_MANIFEST = manifest;
  }
  const manifestSha = trimmed(env.SERVICES_MANIFEST_SHA256);
  if (manifestSha !== undefined) {
    raw.SERVICES_MANIFEST_SHA256 = manifestSha;
  }
  return raw;
}

/**
 * Шлюз по умолчанию — 127.0.0.1. Другой хост только из явного списка.
 * Иначе ключ и текст хода уходят на адрес из ошибки оператора.
 */
function assertLitellmBaseUrl(value: string, allowedHosts: readonly string[]): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(["LITELLM_BASE_URL"]);
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw new ConfigError(["LITELLM_BASE_URL"]);
  }
  const host = url.hostname.toLowerCase();
  if (host === "127.0.0.1") {
    return;
  }
  // Чужой хост только по HTTPS: список имён не шифрует ключ и текст хода.
  if (url.protocol !== "https:") {
    throw new ConfigError(["LITELLM_BASE_URL"]);
  }
  const allowed = new Set(allowedHosts);
  if (!allowed.has(host)) {
    throw new ConfigError(["LITELLM_BASE_URL"]);
  }
}

function parseHostList(value: string): readonly string[] {
  const hosts: string[] = [];
  for (const part of value.split(",")) {
    const host = part.trim().toLowerCase();
    if (host.length === 0) {
      continue;
    }
    if (
      host.length > 253 ||
      host.includes("/") ||
      host.includes("@") ||
      host.includes(":") ||
      host.includes(" ")
    ) {
      throw new ConfigError(["LITELLM_ALLOWED_HOSTS"]);
    }
    hosts.push(host);
  }
  return hosts;
}

function trimmed(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const next = value.trim();
  return next === "" ? undefined : next;
}

function parseIdList(value: string): readonly string[] {
  const ids: string[] = [];
  for (const part of value.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length > 0) {
      ids.push(trimmed);
    }
  }
  return ids;
}

export interface ClientTokenHash {
  readonly name: string;
  readonly sha256: Buffer;
}

/** Тот же потолок, что у чтения файла инструмента: конфиг не забирает произвольный объём. */
const CLIENT_TOKEN_FILE_MAX_BYTES = 64 * 1024;

const CLIENT_TOKEN_NAME = /^[a-z][a-z0-9_-]{0,63}$/;
const CLIENT_TOKEN_HASH = /^[0-9a-f]{64}$/;
const CLIENT_TOKEN_LINE_MAX = 129;

/**
 * Файл хешей читает только этот модуль. Сырого токена в файле нет.
 * Группа и прочие не читают: режим слабее 0600 — конфигурация недействительна.
 * Повтор имени, повтор суммы и сумма, совпавшая с SHA-256 непустого HARNESS_API_TOKEN, недействительны.
 * Имя legacy при непустом токене окружения тоже недействительно.
 * Пустой токен окружения сам сокет не открывает: это решает процесс API до listen.
 */
export async function readClientTokenHashes(config: Config): Promise<readonly ClientTokenHash[]> {
  if (config.clientTokenHashesPath === null) {
    return [];
  }
  const raw = await readClientTokenHashFile(config.clientTokenHashesPath);
  const legacyDigest =
    config.harnessApiToken.length > 0
      ? createHash("sha256").update(config.harnessApiToken, "utf8").digest()
      : null;
  return parseClientTokenHashFile(raw, legacyDigest);
}

async function readClientTokenHashFile(filePath: string): Promise<string> {
  let handle: FileHandle;
  try {
    // Путь задаёт оператор в CLIENT_TOKEN_HASHES, не запрос клиента.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- путь из конфига процесса
    handle = await open(filePath, "r");
  } catch {
    throw new ConfigError(["CLIENT_TOKEN_HASHES"]);
  }

  try {
    const info = await handle.stat();
    // 0600 и строже: биты группы и прочих нулевые. Исполнение у владельца само по себе не слабее.
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > CLIENT_TOKEN_FILE_MAX_BYTES) {
      throw new ConfigError(["CLIENT_TOKEN_HASHES"]);
    }
    // stat не держит потолок: файл может вырасти до чтения. Дальше одного лишнего байта не читаем.
    const cap = CLIENT_TOKEN_FILE_MAX_BYTES + 1;
    const buffer = Buffer.alloc(cap);
    const { bytesRead } = await handle.read(buffer, 0, cap, 0);
    if (bytesRead > CLIENT_TOKEN_FILE_MAX_BYTES) {
      throw new ConfigError(["CLIENT_TOKEN_HASHES"]);
    }
    return buffer.toString("utf8", 0, bytesRead);
  } catch (error) {
    if (error instanceof ConfigError) {
      throw error;
    }
    throw new ConfigError(["CLIENT_TOKEN_HASHES"]);
  } finally {
    await handle.close();
  }
}

function parseClientTokenHashFile(
  raw: string,
  legacyDigest: Buffer | null,
): readonly ClientTokenHash[] {
  if (raw.includes("\0") || raw.includes("\r")) {
    throw new ConfigError(["CLIENT_TOKEN_HASHES"]);
  }
  if (raw.length === 0) {
    return [];
  }
  const body = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  if (body.length === 0) {
    throw new ConfigError(["CLIENT_TOKEN_HASHES"]);
  }

  const seenNames = new Set<string>();
  const seenDigests = new Set<string>();
  const rows: ClientTokenHash[] = [];
  for (const line of body.split("\n")) {
    const row = parseClientTokenLine(line);
    const digestHex = row.sha256.toString("hex");
    const legacyName = legacyDigest !== null && row.name === "legacy";
    const legacySum =
      legacyDigest !== null &&
      row.sha256.length === legacyDigest.length &&
      timingSafeEqual(row.sha256, legacyDigest);
    if (seenNames.has(row.name) || seenDigests.has(digestHex) || legacyName || legacySum) {
      throw new ConfigError(["CLIENT_TOKEN_HASHES"]);
    }
    seenNames.add(row.name);
    seenDigests.add(digestHex);
    rows.push(row);
  }
  return rows;
}

function parseClientTokenLine(line: string): ClientTokenHash {
  if (line.length === 0 || line.length > CLIENT_TOKEN_LINE_MAX) {
    throw new ConfigError(["CLIENT_TOKEN_HASHES"]);
  }
  const space = line.indexOf(" ");
  if (space <= 0 || line.indexOf(" ", space + 1) !== -1) {
    throw new ConfigError(["CLIENT_TOKEN_HASHES"]);
  }
  const name = line.slice(0, space);
  const hex = line.slice(space + 1);
  if (!CLIENT_TOKEN_NAME.test(name) || !CLIENT_TOKEN_HASH.test(hex)) {
    throw new ConfigError(["CLIENT_TOKEN_HASHES"]);
  }
  const sha256 = Buffer.from(hex, "hex");
  if (sha256.length !== 32) {
    throw new ConfigError(["CLIENT_TOKEN_HASHES"]);
  }
  return { name, sha256 };
}

function fieldNames(issues: readonly { path: readonly PropertyKey[] }[]): string[] {
  const fields: string[] = [];
  for (const issue of issues) {
    const parts: string[] = [];
    for (const part of issue.path) {
      parts.push(typeof part === "symbol" ? "invalid" : String(part));
    }
    const name = parts.length > 0 ? parts.join(".") : "config";
    if (!fields.includes(name)) {
      fields.push(name);
    }
  }
  return fields.length > 0 ? fields : ["config"];
}
