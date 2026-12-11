/** Таймаут JSON-запроса к хабу. Дольше сокет не держим. */
const REQUEST_TIMEOUT_MS = 30_000;

export interface EnqueueRunBody {
  agent_slug: string;
  idempotency_key: string;
  message: string;
  chat_id?: string | null;
}

export interface GetRunBody {
  id: string;
}

/** Статус HTTP и разобранный JSON без подмены полей и reason. */
export interface HubCallResult {
  status: number;
  json: unknown;
}

/**
 * Сбой транспорта, редиректа или разбора.
 * Сообщение фиксированное: текст fetch наружу не выходит, bearer в него не попадает.
 */
export class HubClientError extends Error {
  readonly code = "hub_request_failed";

  constructor() {
    super("hub_request_failed");
    this.name = "HubClientError";
  }
}

export async function enqueueRun(
  baseUrl: string,
  bearer: string,
  body: EnqueueRunBody,
): Promise<HubCallResult> {
  return callHub(hubUrl(baseUrl, "v1/runs"), bearer, {
    method: "POST",
    body: JSON.stringify(enqueueJson(body)),
  });
}

export async function getRun(
  baseUrl: string,
  bearer: string,
  body: GetRunBody,
): Promise<HubCallResult> {
  return callHub(hubUrl(baseUrl, `v1/runs/${encodeURIComponent(body.id)}`), bearer, {
    method: "GET",
  });
}

/** В постановку входят только названные поля. Лишний ключ на провод не попадает. */
function enqueueJson(body: EnqueueRunBody): EnqueueRunBody {
  const payload: EnqueueRunBody = {
    agent_slug: body.agent_slug,
    idempotency_key: body.idempotency_key,
    message: body.message,
  };
  if (body.chat_id !== undefined) {
    payload.chat_id = body.chat_id;
  }
  return payload;
}

function hubUrl(baseUrl: string, pathname: string): string {
  const root = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return new URL(pathname, root).href;
}

async function callHub(
  url: string,
  bearer: string,
  init: { method: "GET" | "POST"; body?: string },
): Promise<HubCallResult> {
  const response = await fetchHub(url, bearer, init);
  const text = await readText(response);
  return { status: response.status, json: parseJson(text) };
}

/**
 * Редирект — ошибка, не второй запрос: Location не подменяет адрес хаба.
 * Ответ 401 разбирается так же, как любой другой JSON, без другого адреса.
 */
async function fetchHub(
  url: string,
  bearer: string,
  init: { method: "GET" | "POST"; body?: string },
): Promise<Response> {
  const request: RequestInit = {
    method: init.method,
    redirect: "error",
    headers: requestHeaders(bearer, init.body !== undefined),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  };
  if (init.body !== undefined) {
    request.body = init.body;
  }
  try {
    return await fetch(url, request);
  } catch {
    throw new HubClientError();
  }
}

function requestHeaders(bearer: string, jsonBody: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/json",
    authorization: `Bearer ${bearer}`,
  };
  if (jsonBody) {
    headers["content-type"] = "application/json";
  }
  return headers;
}

async function readText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    throw new HubClientError();
  }
}

function parseJson(text: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    throw new HubClientError();
  }
}
