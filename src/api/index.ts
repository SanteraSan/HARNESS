import type { Server } from "node:http";

import { errorCode, isMainModule, loadConfig, logger, readClientTokenHashes } from "../config.js";
import { type Sql, createSql } from "../db/client.js";
import { createRunQueue } from "../queue/index.js";
import { createApi } from "./app.js";
import { ApiConfigError } from "./errors.js";
import { httpBufferEnqueue, pumpHttpDialogBuffer } from "./http-buffer.js";
import { API_LISTEN_HOST, API_LISTEN_PORT, startHttpServer } from "./server.js";

type ApiListen = typeof startHttpServer;

export interface OpenApiOptions {
  env?: NodeJS.ProcessEnv;
  listen?: ApiListen;
}

/**
 * Процесс API. SIGTERM дослушивает принятые запросы и закрывает пул.
 * Выпуск буфера HTTP идёт в этом процессе: пауза 2000 мс, сон обрывается по сигналу.
 * finish отсюда не вызывается: просроченную аренду вернёт reaper.
 */
async function main(): Promise<void> {
  const { server, sql } = await openApi();
  const stopBuffer = new AbortController();
  const pumping = pumpHttpDialogBuffer(
    sql,
    httpBufferEnqueue(createRunQueue(sql)),
    stopBuffer.signal,
  );
  void pumping.catch((error: unknown) => {
    logger.error({ code: errorCode(error) }, "http buffer pump stopped");
  });
  server.on("error", (error) => {
    logger.error({ err: error }, "http server error");
    process.exit(1);
  });

  let closing = false;
  const shutdown = (signal: "SIGINT" | "SIGTERM"): void => {
    if (closing) {
      return;
    }
    closing = true;
    stopBuffer.abort();
    logger.info({ signal }, "api shutting down");
    const force = setTimeout(() => {
      logger.error({ code: "shutdown_timeout" }, "api shutdown timed out");
      process.exit(1);
    }, 10_000);
    server.close((closeError) => {
      void finishShutdown(sql, closeError, force);
    });
  };

  process.once("SIGINT", () => {
    shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    shutdown("SIGTERM");
  });
  process.on("uncaughtException", (error) => {
    logger.error({ err: error }, "uncaught exception");
    process.exit(1);
  });
  process.on("unhandledRejection", (reason: unknown) => {
    logger.error({ err: reason }, "unhandled rejection");
    process.exit(1);
  });

  await waitListening(server);
  logger.info({ host: API_LISTEN_HOST, port: API_LISTEN_PORT }, "api listening");
}

/**
 * Пустой HARNESS_API_TOKEN — ApiConfigError до listen, даже если файл хешей верный.
 * Файл только добавляет имена рядом с непустым legacy и сам сокет не открывает.
 * Читается один раз: SIGHUP его не перечитывает.
 */
export async function openApi(options: OpenApiOptions = {}): Promise<{ server: Server; sql: Sql }> {
  const config = loadConfig(options.env);
  if (config.harnessApiToken.length === 0) {
    throw new ApiConfigError("api token is empty");
  }
  const clientTokens = await readClientTokenHashes(config);
  const sql = createSql(config.databaseUrl);
  try {
    const app = createApi({
      sql,
      token: config.harnessApiToken,
      adminToken: config.harnessAdminToken,
      clientTokens,
    });
    const listen = options.listen ?? startHttpServer;
    const server = listen(app, API_LISTEN_PORT);
    return { server, sql };
  } catch (error) {
    try {
      await sql.end({ timeout: 5 });
    } catch (endError) {
      logger.error({ err: endError }, "api database close failed");
    }
    throw error;
  }
}

async function finishShutdown(
  sql: Sql,
  closeError: Error | undefined,
  force: ReturnType<typeof setTimeout>,
): Promise<void> {
  clearTimeout(force);
  try {
    await sql.end({ timeout: 5 });
  } catch (endError) {
    logger.error({ err: endError }, "api database close failed");
    process.exit(1);
  }
  if (closeError) {
    logger.error({ err: closeError }, "api close failed");
    process.exit(1);
  }
  process.exit(0);
}

function waitListening(server: Server): Promise<void> {
  if (server.listening) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    server.once("listening", () => {
      resolve();
    });
  });
}

if (isMainModule(import.meta.url)) {
  main().catch((error: unknown) => {
    logger.error({ code: errorCode(error) }, "api failed");
    process.exit(1);
  });
}
