import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";

import { afterEach, describe, expect, it } from "vitest";

import { enqueueRun, getRun, HubClientError, type EnqueueRunBody } from "../../src/client/hub.js";

const SECRET = "test-secret-value";
const CREATED_ID = "00000000-0000-4000-8000-000000000010";
const REPLAY_ID = "00000000-0000-4000-8000-000000000011";
const READ_ID = "00000000-0000-4000-8000-000000000012";

const closers: Array<() => void | Promise<void>> = [];

describe("hub client", () => {
  afterEach(async () => {
    const pending = closers.splice(0, closers.length);
    for (const close of pending) {
      await close();
    }
  });

  it("должен поставить запуск и вернуть id и reason: created", async () => {
    const hits: CapturedRequest[] = [];
    const origin = await listen(async (req, res) => {
      const captured = await capture(req);
      hits.push(captured);
      writeJson(res, 201, { id: CREATED_ID, reason: "created", status: "queued" });
    });

    const payload: EnqueueRunBody = {
      agent_slug: "clerk",
      idempotency_key: "client-1",
      message: "посмотри файл",
      chat_id: "100",
    };
    Object.assign(payload, { blob_ids: ["00000000-0000-4000-8000-0000000000aa"] });

    const result = await enqueueRun(origin, SECRET, payload);

    expect(result).toEqual({
      status: 201,
      json: { id: CREATED_ID, reason: "created", status: "queued" },
    });
    expect(hits).toHaveLength(1);
    const hit = hits[0];
    expect(hit?.method).toBe("POST");
    expect(hit?.url).toBe("/v1/runs");
    expect(hit?.url.includes(SECRET)).toBe(false);
    expect(hit?.authorization).toBe(`Bearer ${SECRET}`);
    expect(hit?.contentType).toMatch(/^application\/json(?:; charset=utf-8)?$/);
    expect(JSON.parse(hit?.rawBody ?? "null")).toEqual({
      agent_slug: "clerk",
      idempotency_key: "client-1",
      message: "посмотри файл",
      chat_id: "100",
    });
  });

  it("должен на повтор вернуть тот же id и reason: replay", async () => {
    const hits: CapturedRequest[] = [];
    const origin = await listen(async (req, res) => {
      const captured = await capture(req);
      hits.push(captured);
      const reason = hits.length === 1 ? "created" : "replay";
      const status = reason === "created" ? 201 : 200;
      writeJson(res, status, { id: REPLAY_ID, reason, status: "queued" });
    });
    const body: EnqueueRunBody = {
      agent_slug: "clerk",
      idempotency_key: "client-1",
      message: "повтори",
    };

    const first = await enqueueRun(origin, SECRET, body);
    const second = await enqueueRun(origin, SECRET, body);

    expect(first).toEqual({
      status: 201,
      json: { id: REPLAY_ID, reason: "created", status: "queued" },
    });
    expect(second).toEqual({
      status: 200,
      json: { id: REPLAY_ID, reason: "replay", status: "queued" },
    });
    expect(hits).toHaveLength(2);
    expect(JSON.parse(hits[0]?.rawBody ?? "null")).toEqual(body);
    expect(JSON.parse(hits[1]?.rawBody ?? "null")).toEqual(body);
    expect(hits[1]?.authorization).toBe(`Bearer ${SECRET}`);
  });

  it("должен на 401 не подставить другой адрес", async () => {
    const baitHits: string[] = [];
    const bait = await listen((req, res) => {
      baitHits.push(`${req.method ?? ""} ${req.url ?? ""}`);
      writeJson(res, 201, { id: "00000000-0000-4000-8000-0000000000bb", reason: "created" });
    });
    const hits: CapturedRequest[] = [];
    const origin = await listen(async (req, res) => {
      hits.push(await capture(req));
      writeJson(res, 401, { reason: "unauthorized" }, { location: `${bait}/v1/runs` });
    });
    const restoreEnv = pointEnvAt(bait);
    try {
      const posted = await enqueueRun(origin, SECRET, {
        agent_slug: "clerk",
        idempotency_key: "client-1",
        message: "нет доступа",
      });
      const read = await getRun(origin, SECRET, { id: READ_ID });

      expect(posted).toEqual({ status: 401, json: { reason: "unauthorized" } });
      expect(read).toEqual({ status: 401, json: { reason: "unauthorized" } });
      expect(JSON.stringify(posted).includes(SECRET)).toBe(false);
      expect(JSON.stringify(read).includes(SECRET)).toBe(false);
      expect(baitHits).toEqual([]);
      expect(hits.map((hit) => `${hit.method} ${hit.url}`)).toEqual([
        "POST /v1/runs",
        `GET /v1/runs/${READ_ID}`,
      ]);
      expect(hits.every((hit) => hit.authorization === `Bearer ${SECRET}`)).toBe(true);
    } finally {
      restoreEnv();
    }
  });

  it("должен не следовать редиректу", async () => {
    const baitHits: string[] = [];
    const bait = await listen((req, res) => {
      baitHits.push(`${req.method ?? ""} ${req.url ?? ""}`);
      writeJson(res, 201, {
        id: CREATED_ID,
        reason: "created",
        status: "queued",
      });
    });
    const hits: CapturedRequest[] = [];
    const origin = await listen(async (req, res) => {
      hits.push(await capture(req));
      const payload = "go";
      res.writeHead(302, {
        location: `${bait}/v1/runs`,
        "content-type": "text/plain",
        "content-length": String(Buffer.byteLength(payload)),
      });
      res.end(payload);
    });
    const errors = [
      await rejectionOf(
        enqueueRun(origin, SECRET, {
          agent_slug: "clerk",
          idempotency_key: "client-1",
          message: "куда",
        }),
      ),
      await rejectionOf(getRun(origin, SECRET, { id: READ_ID })),
    ];
    for (const error of errors) {
      expect(error).toBeInstanceOf(HubClientError);
      expect(visibleError(error).includes(SECRET)).toBe(false);
      expect(visibleError(error).includes("Bearer")).toBe(false);
    }
    expect(baitHits).toEqual([]);
    expect(hits.map((hit) => hit.url)).toEqual(["/v1/runs", `/v1/runs/${READ_ID}`]);
  });

  it("должен не прочитать process.env", async () => {
    const source = await readFile("src/client/hub.ts", "utf8");
    expect(source.includes("process.env")).toBe(false);
    expect(source.includes('process["env"]')).toBe(false);
    expect(source.includes("process['env']")).toBe(false);
    expect(source.includes(".env")).toBe(false);
    expect(source.includes("30_000")).toBe(true);
    expect(source.includes("AbortSignal.timeout")).toBe(true);
    expect(source.includes("console.")).toBe(false);
    expect(source.includes("pino")).toBe(false);

    const baitHits: string[] = [];
    const bait = await listen((req, res) => {
      baitHits.push(req.url ?? "");
      writeJson(res, 201, { id: "00000000-0000-4000-8000-0000000000bb", reason: "created" });
    });
    const origin = await listen(async (req, res) => {
      await capture(req);
      writeJson(res, 201, { id: CREATED_ID, reason: "created", status: "queued" });
    });
    const restoreEnv = pointEnvAt(bait);
    const reads = watchModuleEnv();
    try {
      const result = await enqueueRun(origin, SECRET, {
        agent_slug: "clerk",
        idempotency_key: "client-1",
        message: "окружение",
      });
      expect(result).toEqual({
        status: 201,
        json: { id: CREATED_ID, reason: "created", status: "queued" },
      });
      expect(baitHits).toEqual([]);
      expect(reads()).toEqual([]);
    } finally {
      restoreEnv();
    }
  });

  it("должен прочитать запуск через GET /v1/runs/:id и вернуть тот же id", async () => {
    const hits: CapturedRequest[] = [];
    const origin = await listen(async (req, res) => {
      hits.push(await capture(req));
      writeJson(res, 200, {
        run: { id: READ_ID, final_text: "итог" },
        steps: [{ step_index: 0, kind: "final" }],
      });
    });

    const result = await getRun(origin, SECRET, { id: READ_ID });

    expect(result).toEqual({
      status: 200,
      json: {
        run: { id: READ_ID, final_text: "итог" },
        steps: [{ step_index: 0, kind: "final" }],
      },
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.method).toBe("GET");
    expect(hits[0]?.url).toBe(`/v1/runs/${READ_ID}`);
    expect(hits[0]?.rawBody).toBe("");
    expect(hits[0]?.authorization).toBe(`Bearer ${SECRET}`);
    expect(hits[0]?.url.includes(SECRET)).toBe(false);
  });
});

interface CapturedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  contentType: string | undefined;
  rawBody: string;
}

async function listen(
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<string> {
  const server = createServer((req, res) => {
    void Promise.resolve(handle(req, res)).catch(() => {
      if (!res.headersSent) {
        res.statusCode = 500;
      }
      res.end();
    });
  });
  server.on("error", (error: Error) => {
    void error;
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  closers.push(() => closeServer(server));
  return originOf(server);
}

function originOf(server: Server): string {
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("test server has no port");
  }
  return `http://127.0.0.1:${address.port}`;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error !== undefined) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

async function capture(req: IncomingMessage): Promise<CapturedRequest> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of req) {
    chunks.push(chunk instanceof Uint8Array ? chunk : Buffer.from(String(chunk), "utf8"));
  }
  const authorization = req.headers.authorization;
  const contentType = req.headers["content-type"];
  return {
    method: req.method ?? "",
    url: req.url ?? "",
    authorization: typeof authorization === "string" ? authorization : undefined,
    contentType: typeof contentType === "string" ? contentType : undefined,
    rawBody: Buffer.concat(chunks).toString("utf8"),
  };
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extra?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
    ...extra,
  });
  res.end(payload);
}

function pointEnvAt(origin: string): () => void {
  const hubHad = Object.prototype.hasOwnProperty.call(process.env, "HARNESS_HUB_BASE_URL");
  const hubValue = process.env.HARNESS_HUB_BASE_URL;
  const apiHad = Object.prototype.hasOwnProperty.call(process.env, "HARNESS_API_BASE_URL");
  const apiValue = process.env.HARNESS_API_BASE_URL;
  const bareHad = Object.prototype.hasOwnProperty.call(process.env, "HUB_BASE_URL");
  const bareValue = process.env.HUB_BASE_URL;
  process.env.HARNESS_HUB_BASE_URL = origin;
  process.env.HARNESS_API_BASE_URL = origin;
  process.env.HUB_BASE_URL = origin;
  return () => {
    restoreEnvVar("HARNESS_HUB_BASE_URL", hubHad, hubValue);
    restoreEnvVar("HARNESS_API_BASE_URL", apiHad, apiValue);
    restoreEnvVar("HUB_BASE_URL", bareHad, bareValue);
  };
}

function restoreEnvVar(
  name: "HARNESS_HUB_BASE_URL" | "HARNESS_API_BASE_URL" | "HUB_BASE_URL",
  had: boolean,
  value: string | undefined,
): void {
  if (!had) {
    if (name === "HARNESS_HUB_BASE_URL") {
      delete process.env.HARNESS_HUB_BASE_URL;
    } else if (name === "HARNESS_API_BASE_URL") {
      delete process.env.HARNESS_API_BASE_URL;
    } else {
      delete process.env.HUB_BASE_URL;
    }
    return;
  }
  if (value === undefined) {
    return;
  }
  if (name === "HARNESS_HUB_BASE_URL") {
    process.env.HARNESS_HUB_BASE_URL = value;
  } else if (name === "HARNESS_API_BASE_URL") {
    process.env.HARNESS_API_BASE_URL = value;
  } else {
    process.env.HUB_BASE_URL = value;
  }
}

function watchModuleEnv(): () => string[] {
  const seen: string[] = [];
  const previous = Object.getOwnPropertyDescriptor(process, "env");
  const proxy = new Proxy(process.env, {
    get(target, prop, receiver): unknown {
      const immediate = new Error().stack?.split("\n")[2] ?? "";
      if (typeof prop === "string" && immediate.includes("src/client/hub.ts")) {
        seen.push(prop);
      }
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });
  Object.defineProperty(process, "env", {
    configurable: true,
    enumerable: true,
    get: () => proxy,
  });
  closers.push(() => {
    if (previous !== undefined) {
      Object.defineProperty(process, "env", previous);
    }
  });
  return () => seen;
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

function visibleError(error: unknown): string {
  if (!(error instanceof Error)) {
    return typeof error === "string" ? error : "";
  }
  const parts = [error.name, error.message, error.stack ?? ""];
  if (error.cause instanceof Error) {
    parts.push(error.cause.name, error.cause.message, error.cause.stack ?? "");
  }
  return parts.join("\n");
}
