import { mkdir } from "node:fs/promises";
import path from "node:path";

import { errorCode, isMainModule, loadConfig, logger, readServiceManifest } from "./config.js";
import type { Config, ServiceManifestLoad } from "./config.js";
import type {
  ChatModel,
  ClaimedRun,
  FinishOutcome,
  Provider,
  RunQueue,
  Runner,
  RunnerContext,
  Tool,
} from "./contracts/index.js";
import { createSql, type Sql } from "./db/client.js";
import { createDelegationTools } from "./delegation/index.js";
import { createRunJournal, type RunJournal } from "./journal/index.js";
import { MAX_COMPLETION_TOKENS } from "./model/limits.js";
import { LiteLLMChatModel, collectSecrets } from "./model/index.js";
import { createModelSlots, createRunQueue, type ModelSlots } from "./queue/index.js";
import { OpenAICompatRunner, type RunnerAgent } from "./runner/index.js";
import { runModelTurn, type ModelTurnOptions } from "./runner/model-turn.js";
import { type ChatModelAlias } from "./runner/openai-compat.js";
import { createSecretVault, type SecretVault } from "./secrets/index.js";
import { createServiceCatalog, maintainServiceRows } from "./services/index.js";
import { cloudDraftAllowsTurn } from "./telegram/cloud-draft.js";
import { assertFileRoot } from "./tools/file-root.js";
import { toolRegistry } from "./tools/index.js";

/** Пустая очередь: одна секунда, затем снова reap и один захват. */
const IDLE_POLL_MS = 1000;

/** setInterval принимает задержку не больше 32-битного знакового целого. */
const MAX_TIMER_MS = 2_147_483_647;

const RUNNER_FAILED = "runner_failed";
const CLOUD_DRAFT_REJECTED = "cloud_draft_rejected";

/**
 * Две реализации на один захват.
 * Нет поля — остаётся единственный runner из опций: тесты M1 подставляют один объект.
 * Процесс воркера поле задаёт. Класс раннера от provider не зависит:
 * external — алиас LiteLLM внутри OpenAI-совместимого раннера, не Claude SDK.
 */
export interface RunnerSelection {
  /** Уже созданный OpenAI-совместимый раннер. Для local новый объект не строится. */
  local: Runner;
  /**
   * Не вызывается. SDK-раннер не выбирается, пока нет отдельного поля
   * и песочница не подключена к самому ходу.
   */
  createExternal(): Runner;
  loadAgent(agentId: string): Promise<RunnerAgent>;
  sql: Sql;
}

/**
 * Один процесс — один текущий запуск.
 * Итерация делает reap, затем один захват. Второй не начинается, пока Runner не вернулся.
 * Сигнал не ставит успешный статус: процесс выходит, аренду снимет следующий reap.
 */
export interface WorkerLoopOptions {
  queue: RunQueue;
  runner: Runner;
  /** Выбор local / external. Захват при этом остаётся один. */
  selection?: RunnerSelection;
  journal: RunJournal;
  model: ChatModel;
  tools: readonly Tool[];
  workerId: string;
  leaseSeconds: number;
  heartbeatSeconds: number;
  signal: AbortSignal;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  /** После reap и до claim. Очередь этот модуль не импортирует. */
  maintainServices?: () => Promise<void>;
  /** Нет поля — тесты цикла без таблицы слотов. Процесс воркера поле задаёт. */
  slots?: ModelSlots;
}

export class WorkerError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "WorkerError";
    this.code = code;
  }
}

interface LockGate {
  held: boolean;
  active: boolean;
  timer: ReturnType<typeof setInterval> | undefined;
}

type IdleSleep = (milliseconds: number, signal: AbortSignal) => Promise<void>;

/**
 * Цикл одного процесса. claim внутри итерации один: второй запуск не стартует раньше.
 * Дочерние воркеры не порождаются. Число процессов задаёт установка.
 */
export async function runWorker(options: WorkerLoopOptions): Promise<void> {
  assertLoopOptions(options);
  const sleep = options.sleep ?? sleepForIdle;
  let again = true;
  while (again) {
    // I13: следующая итерация только после возврата этой. Второй запуск не стартует раньше.
    again = await runIteration(options, sleep);
  }
}

/**
 * Агент читается на каждый запуск: в захваченной строке есть только agentId.
 * Промпт и allowlist лежат на строке агента, их забирает OpenAICompatRunner.
 */
export async function loadRunnerAgent(sql: Sql, agentId: string): Promise<RunnerAgent> {
  const rows = await sql<Record<string, unknown>[]>`
    select id, system_prompt, model_alias, provider, max_steps, tool_allowlist,
           max_completion_tokens
    from agents
    where id = ${agentId}
  `;
  const row = rows[0];
  if (row === undefined) {
    throw new WorkerError("agent_not_found", "agent does not exist");
  }
  if (rows.length !== 1) {
    throw new WorkerError("invalid_agent", "agent row is ambiguous");
  }

  const id = requireText(row.id);
  if (id !== agentId) {
    throw new WorkerError("agent_mismatch", "agent does not match the run");
  }
  return {
    id,
    systemPrompt: requireText(row.system_prompt),
    modelAlias: requireText(row.model_alias),
    provider: requireProvider(row.provider),
    maxSteps: requireMaxSteps(row.max_steps),
    toolAllowlist: requireStringArray(row.tool_allowlist),
    maxCompletionTokens: requireCompletionTokens(row.max_completion_tokens),
  };
}

/**
 * Слушатели сигнала только зовут stop.
 * finish отсюда не вызывается: успешный статус обработчик не ставит.
 */
export function bindWorkerSignals(stop: () => void): () => void {
  let stopped = false;
  const halt = (signal: "SIGINT" | "SIGTERM"): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    logger.info({ signal }, "worker shutting down");
    stop();
  };
  const onSigint = (): void => {
    halt("SIGINT");
  };
  const onSigterm = (): void => {
    halt("SIGTERM");
  };
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  return () => {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  };
}

async function runIteration(options: WorkerLoopOptions, sleep: IdleSleep): Promise<boolean> {
  if (options.signal.aborted) {
    return false;
  }

  await options.queue.reapExpired();
  if (options.slots !== undefined) {
    await options.slots.reapExpired();
  }
  if (options.maintainServices !== undefined) {
    await options.maintainServices();
  }
  if (options.signal.aborted) {
    return false;
  }

  const claimed = await options.queue.claimNext(options.workerId, options.leaseSeconds);
  if (claimed === null) {
    await sleep(IDLE_POLL_MS, options.signal);
    return !options.signal.aborted;
  }
  if (options.signal.aborted) {
    // Захват успел пройти в момент остановки. Runner не стартует и статус не пишется.
    logger.warn({ run_id: claimed.id }, "shutdown left run locked");
    return false;
  }

  logger.info({ run_id: claimed.id }, "run claimed");
  await runClaimed(options, claimed, sleep);
  return !options.signal.aborted;
}

async function runClaimed(
  options: WorkerLoopOptions,
  claimed: ClaimedRun,
  sleep: IdleSleep,
): Promise<void> {
  const gate: LockGate = { held: true, active: true, timer: undefined };
  const timer = setInterval(() => {
    pulse(options, claimed.id, gate);
  }, heartbeatDelayMs(options.heartbeatSeconds));
  timer.unref();
  gate.timer = timer;

  let runner: Runner | undefined;
  try {
    if (claimed.payload.purpose === "cloud") {
      const allowed = await cloudTurnAllowed(options, claimed);
      if (!allowed) {
        await rejectCloudTurn(options, claimed.id, gate);
        return;
      }
    }
    runner = await selectRunner(options, claimed);
    await passChatModelAlias(options, runner, claimed);
    const ctx = runnerContext(options, gate);
    if (options.slots !== undefined && runner instanceof OpenAICompatRunner) {
      runner.assignModelTurn(modelTurnOf(options, sleep, claimed, ctx));
      await runner.run(claimed, ctx);
    } else if (options.slots !== undefined) {
      await runSdkUnderSlot(options, claimed, runner, ctx, sleep);
    } else {
      await runner.run(claimed, ctx);
    }
  } catch (error: unknown) {
    logger.error({ run_id: claimed.id, err: error }, "runner failed");
    await failOwnedRun(options, claimed.id, gate);
  } finally {
    if (runner instanceof OpenAICompatRunner) {
      runner.assignChatModelAlias(null);
      runner.assignModelTurn(null);
    }
    gate.active = false;
    if (gate.timer !== undefined) {
      clearInterval(gate.timer);
      gate.timer = undefined;
    }
  }
}

function modelTurnOf(
  options: WorkerLoopOptions,
  sleep: IdleSleep,
  claimed: ClaimedRun,
  ctx: RunnerContext,
): ModelTurnOptions {
  const slots = options.slots;
  if (slots === undefined) {
    throw new WorkerError("model_slots_mismatch", "model slots are not configured");
  }
  return {
    slots,
    heartbeatSeconds: options.heartbeatSeconds,
    signal: options.signal,
    sleep,
    cancelRequested: () => options.queue.isCancelRequested(claimed.id),
    finish: (outcome) => ctx.finish(claimed.id, options.workerId, outcome),
  };
}

/**
 * Внешний раннер не зовёт ChatModel.complete. Слот держится на весь его ход
 * и отпускается коротким UPDATE, succeeded отсюда не ставится.
 */
async function runSdkUnderSlot(
  options: WorkerLoopOptions,
  claimed: ClaimedRun,
  runner: Runner,
  ctx: RunnerContext,
  sleep: IdleSleep,
): Promise<void> {
  await runModelTurn({
    turn: modelTurnOf(options, sleep, claimed, ctx),
    runId: claimed.id,
    workerId: options.workerId,
    leaseSeconds: options.leaseSeconds,
    heartbeatRun: (runId, workerId, leaseSeconds) => ctx.heartbeat(runId, workerId, leaseSeconds),
    onSlotLost: async () => {
      await ctx.finish(claimed.id, options.workerId, {
        status: "failed",
        finalText: null,
        error: "slot_lost",
        modelAlias: null,
        provider: null,
        promptTokens: null,
        completionTokens: null,
      });
    },
    call: () => runner.run(claimed, ctx),
    afterHeld: () => Promise.resolve(),
  });
}

/**
 * I1: модель остаётся за Runner. Алиас шлюза выбирает OpenAICompatRunner.
 * provider = external не переключает класс раннера: пакета SDK нет,
 * а песочница к этому ходу не подключена. parse_error раннер не меняет.
 */
async function selectRunner(options: WorkerLoopOptions, claimed: ClaimedRun): Promise<Runner> {
  const selection = options.selection;
  if (selection === undefined) {
    return options.runner;
  }

  const agent = await selection.loadAgent(claimed.agentId);
  if (agent.id !== claimed.agentId) {
    throw new WorkerError("agent_mismatch", "agent does not match the run");
  }
  return selection.local;
}

/**
 * Воркер читает выбор и передаёт алиас в уже выбранный OpenAI-совместимый раннер.
 * API, cron и delegation до запроса не доходят. Захват не подменяет класс раннера:
 * provider = external остаётся алиасом LiteLLM на том же клиенте.
 */
async function passChatModelAlias(
  options: WorkerLoopOptions,
  runner: Runner,
  claimed: ClaimedRun,
): Promise<void> {
  const selection = options.selection;
  if (selection === undefined || !(runner instanceof OpenAICompatRunner)) {
    return;
  }
  const alias = await readTelegramChatModelAlias(selection.sql, claimed);
  runner.assignChatModelAlias(alias);
}

/**
 * Строка chat_model_choices читается только для source = telegram.
 * Нет строки — null, ход остаётся на алиасе агента.
 * Сохранённый coder-cloud тоже null: выбор чата внешний алиас не подставляет.
 */
async function readTelegramChatModelAlias(
  sql: Sql,
  claimed: ClaimedRun,
): Promise<ChatModelAlias | null> {
  if (claimed.source !== "telegram" || claimed.chatId === null) {
    return null;
  }
  const chatId = claimed.chatId.toString();
  const rows = await sql<{ model_alias: string }[]>`
    select model_alias
    from chat_model_choices
    where tenant_id = ${claimed.tenantId}
      and chat_id = ${sql.types.chat_id(chatId)}
  `;
  if (rows.length === 0) {
    return null;
  }
  if (rows.length !== 1) {
    throw new WorkerError("invalid_chat_model", "chat model choice is ambiguous");
  }
  const alias = requireChatModelAlias(rows[0]?.model_alias);
  if (alias === "coder-cloud") {
    return null;
  }
  return alias;
}

function requireChatModelAlias(value: unknown): ChatModelAlias {
  if (value === "agent" || value === "coder-cloud") {
    return value;
  }
  throw new WorkerError("invalid_chat_model", "chat model alias is invalid");
}

function runnerContext(options: WorkerLoopOptions, gate: LockGate): RunnerContext {
  return {
    workerId: options.workerId,
    leaseSeconds: options.leaseSeconds,
    model: options.model,
    tools: options.tools,
    heartbeat(runId, workerId, leaseSeconds) {
      return options.queue.heartbeat(runId, workerId, leaseSeconds).then((alive) => {
        if (!alive) {
          markLockLost(runId, gate);
        }
        return alive;
      });
    },
    finish(runId, workerId, outcome) {
      // I7: лок уже чужой. Очередь не зовём, succeeded отсюда не ставится.
      if (!gate.held) {
        return Promise.resolve(false);
      }
      return finishWhileHeld(options, gate, runId, workerId, outcome);
    },
    async appendStep(step) {
      // I7: ноль строк heartbeat — новые шаги не пишем, в том числе после ответа модели.
      if (!gate.held) {
        throw new WorkerError("lock_lost", "lock lost");
      }
      const alive = await options.queue.heartbeat(
        step.runId,
        options.workerId,
        options.leaseSeconds,
      );
      if (!alive || !gate.held) {
        markLockLost(step.runId, gate);
        throw new WorkerError("lock_lost", "lock lost");
      }
      await options.journal.appendStep(step);
    },
  };
}

function pulse(options: WorkerLoopOptions, runId: string, gate: LockGate): void {
  void options.queue.heartbeat(runId, options.workerId, options.leaseSeconds).then(
    (alive) => {
      if (!gate.active) {
        return;
      }
      if (!alive) {
        markLockLost(runId, gate);
      }
    },
    (error: unknown) => {
      logger.error({ run_id: runId, err: error }, "heartbeat failed");
    },
  );
}

/**
 * I7: исключение раннера переводит строку в failed только пока лок наш.
 * Ноль строк heartbeat — лок потерян: succeeded не ставим и новые шаги не пишем.
 */
/**
 * purpose cloud сверяется с черновиком до модели.
 * Отказ — failed и код cloud_draft_rejected, без текста черновика.
 */
async function cloudTurnAllowed(options: WorkerLoopOptions, claimed: ClaimedRun): Promise<boolean> {
  const db = options.selection?.sql;
  if (db === undefined) {
    return false;
  }
  try {
    return await cloudDraftAllowsTurn(db, claimed);
  } catch {
    return false;
  }
}

async function rejectCloudTurn(
  options: WorkerLoopOptions,
  runId: string,
  gate: LockGate,
): Promise<void> {
  if (!gate.held) {
    return;
  }
  let alive = false;
  try {
    alive = await options.queue.heartbeat(runId, options.workerId, options.leaseSeconds);
  } catch {
    logger.error({ run_id: runId }, "heartbeat failed");
    return;
  }
  if (!alive) {
    markLockLost(runId, gate);
    return;
  }
  try {
    const wrote = await options.queue.finish(runId, options.workerId, {
      status: "failed",
      finalText: null,
      error: CLOUD_DRAFT_REJECTED,
      modelAlias: null,
      provider: null,
      promptTokens: null,
      completionTokens: null,
    });
    if (!wrote) {
      markLockLost(runId, gate);
    }
  } catch {
    logger.error({ run_id: runId }, "cloud draft rejection was not recorded");
  }
}

async function failOwnedRun(
  options: WorkerLoopOptions,
  runId: string,
  gate: LockGate,
): Promise<void> {
  if (!gate.held) {
    return;
  }

  let alive = false;
  try {
    alive = await options.queue.heartbeat(runId, options.workerId, options.leaseSeconds);
  } catch (error: unknown) {
    logger.error({ run_id: runId, err: error }, "heartbeat failed");
    return;
  }
  if (!alive) {
    markLockLost(runId, gate);
    return;
  }

  try {
    const wrote = await options.queue.finish(runId, options.workerId, failedOutcome());
    if (!wrote) {
      markLockLost(runId, gate);
    }
  } catch (error: unknown) {
    logger.error({ run_id: runId, err: error }, "runner failure was not recorded");
  }
}

function markLockLost(runId: string, gate: LockGate): void {
  if (!gate.active || !gate.held) {
    return;
  }
  gate.held = false;
  if (gate.timer !== undefined) {
    clearInterval(gate.timer);
    gate.timer = undefined;
  }
  logger.warn({ run_id: runId }, "lock lost");
}

/**
 * Флаг отмены подменяет любой итог, пока лок жив.
 * Иначе текст ответа модели попал бы в final_text, а чат увидел бы «Запуск не выполнен.»
 */
async function finishWhileHeld(
  options: WorkerLoopOptions,
  gate: LockGate,
  runId: string,
  workerId: string,
  outcome: FinishOutcome,
): Promise<boolean> {
  if (!gate.held) {
    return false;
  }
  const cancel = await options.queue.isCancelRequested(runId);
  if (!gate.held) {
    return false;
  }
  const recorded = cancel ? cancelledOutcome() : outcome;
  return options.queue.finish(runId, workerId, recorded);
}

function cancelledOutcome(): FinishOutcome {
  return {
    status: "cancelled",
    finalText: null,
    error: null,
    modelAlias: null,
    provider: null,
    promptTokens: null,
    completionTokens: null,
  };
}

function failedOutcome(): FinishOutcome {
  return {
    status: "failed",
    finalText: null,
    error: RUNNER_FAILED,
    modelAlias: null,
    provider: null,
    promptTokens: null,
    completionTokens: null,
  };
}

function assertLoopOptions(options: WorkerLoopOptions): void {
  if (options.workerId.trim().length === 0) {
    throw new WorkerError("invalid_worker", "worker id is empty");
  }
  if (!Number.isSafeInteger(options.leaseSeconds) || options.leaseSeconds <= 0) {
    throw new WorkerError("invalid_lease", "lease is invalid");
  }
  heartbeatDelayMs(options.heartbeatSeconds);
}

function heartbeatDelayMs(seconds: number): number {
  if (!Number.isSafeInteger(seconds) || seconds <= 0) {
    throw new WorkerError("invalid_heartbeat", "heartbeat is invalid");
  }
  const milliseconds = seconds * 1000;
  if (!Number.isSafeInteger(milliseconds) || milliseconds > MAX_TIMER_MS) {
    throw new WorkerError("invalid_heartbeat", "heartbeat is invalid");
  }
  return milliseconds;
}

function sleepForIdle(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || milliseconds <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) {
      finish();
    }
  });
}

function requireText(value: unknown): string {
  if (typeof value !== "string") {
    throw new WorkerError("invalid_agent", "agent column is invalid");
  }
  return value;
}

function requireProvider(value: unknown): Provider {
  if (value === "local" || value === "external") {
    return value;
  }
  throw new WorkerError("invalid_agent", "agent provider is invalid");
}

function requireMaxSteps(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 16) {
    throw new WorkerError("invalid_agent", "agent max steps is invalid");
  }
  return value;
}

function requireCompletionTokens(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_COMPLETION_TOKENS
  ) {
    throw new WorkerError("invalid_agent", "agent completion limit is invalid");
  }
  return value;
}

function requireStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new WorkerError("invalid_agent", "agent allowlist is invalid");
  }
  const names: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new WorkerError("invalid_agent", "agent allowlist is invalid");
    }
    names.push(item);
  }
  return names;
}

/**
 * Ход через LiteLLM в процессе воркера. Не из окружения: у класса по умолчанию 60 секунд.
 * Десять минут: внешняя модель может отвечать дольше трёх, и обрыв прячет уже готовый текст.
 */
export const WORKER_MODEL_TIMEOUT_MS = 600_000;

export function createWorkerChatModel(options: {
  baseUrl: string;
  apiKey: string;
  secrets: readonly string[];
}): LiteLLMChatModel {
  return new LiteLLMChatModel({
    baseUrl: options.baseUrl,
    apiKey: options.apiKey,
    secrets: options.secrets,
    timeoutMs: WORKER_MODEL_TIMEOUT_MS,
  });
}

/**
 * Расхождение MODEL_SLOTS и count(*) останавливает процесс до захвата.
 * В лог попадает код, не строка базы.
 */
export async function assertModelSlotCount(slots: ModelSlots, modelSlots: number): Promise<void> {
  if (!Number.isSafeInteger(modelSlots) || modelSlots < 1) {
    logger.error(
      { code: "model_slots_mismatch", model_slots: modelSlots },
      "model slot count mismatch",
    );
    throw new WorkerError("model_slots_mismatch", "model slot count does not match MODEL_SLOTS");
  }
  const rows = await slots.count();
  if (rows !== modelSlots) {
    logger.error(
      { code: "model_slots_mismatch", model_slots: modelSlots, slot_rows: rows },
      "model slot count mismatch",
    );
    throw new WorkerError("model_slots_mismatch", "model slot count does not match MODEL_SLOTS");
  }
}

/** Проверка числа строк, затем цикл. Несовпадение не доходит до claimNext. */
export async function runReadyWorker(
  options: WorkerLoopOptions,
  inventory: { slots: ModelSlots; modelSlots: number },
): Promise<void> {
  await assertModelSlotCount(inventory.slots, inventory.modelSlots);
  await runWorker(options);
}

function workerLoopOptions(
  config: Config,
  sql: Sql,
  signal: AbortSignal,
  services: ServiceManifestLoad | null,
  slots: ModelSlots,
): WorkerLoopOptions {
  const secrets = collectSecrets({
    databaseUrl: config.databaseUrl,
    harnessTestDatabaseUrl: config.harnessTestDatabaseUrl,
    litellmApiKey: config.litellmApiKey,
    harnessApiToken: config.harnessApiToken,
    harnessAdminToken: config.harnessAdminToken,
    telegramBotToken: config.telegramBotToken,
    connectorSecretsKey: config.connectorSecretsKey,
  });
  // Bearer не читается из окружения: сейф отдаёт его в момент вызова по agent_id.
  const catalog =
    services === null
      ? undefined
      : createServiceCatalog({
          sql,
          manifest: services.manifest,
          vault: vaultForManifest(sql, services.manifest, config.connectorSecretsKey),
          redactSecrets: secrets,
        });
  // Одна очередь процесса: дочерняя строка ждёт следующий захват этого воркера.
  const queue = createRunQueue(sql);
  const delegation = createDelegationTools({ sql, queue });
  const localRunner = new OpenAICompatRunner({
    loadAgent(agentId: string): Promise<RunnerAgent> {
      return loadRunnerAgent(sql, agentId);
    },
    fileRoot: config.fileRoot,
    secrets,
    // Тот же пул процесса: правила и cost_usd не открывают второе соединение.
    sql,
    services: catalog,
  });
  return {
    queue,
    journal: createRunJournal(sql, secrets),
    model: createWorkerChatModel({
      baseUrl: config.litellmBaseUrl,
      apiKey: config.litellmApiKey,
      secrets,
    }),
    runner: localRunner,
    selection: {
      local: localRunner,
      createExternal(): Runner {
        throw new WorkerError("sdk_runner_unavailable", "claude sdk runner is not selectable");
      },
      loadAgent(agentId: string): Promise<RunnerAgent> {
        return loadRunnerAgent(sql, agentId);
      },
      sql,
    },
    // Allowlist агента по-прежнему решает, попадут ли эти имена в ход модели.
    tools: [...toolRegistry, delegation.createSubtask, delegation.approve],
    workerId: config.workerId,
    leaseSeconds: config.leaseSeconds,
    heartbeatSeconds: config.heartbeatSeconds,
    signal,
    maintainServices(): Promise<void> {
      return maintainServiceRows(sql);
    },
    slots,
  };
}

function vaultForManifest(
  sql: Sql,
  manifest: ServiceManifestLoad["manifest"],
  encryptionKey: string,
): SecretVault | null {
  for (const service of manifest.services) {
    if (service.auth.type === "bearer") {
      return createSecretVault(sql, encryptionKey);
    }
  }
  return null;
}

async function ensureFileRoot(fileRoot: string): Promise<void> {
  if (fileRoot.trim().length === 0) {
    throw new WorkerError("invalid_file_root", "file root is empty");
  }
  const root = path.resolve(fileRoot);
  // Корень задаёт конфигурация процесса. Текст модели сюда не приходит.
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- FILE_ROOT из конфига
  await mkdir(root, { recursive: true });
  await assertFileRoot(root);
}

function installProcessGuards(): void {
  process.on("uncaughtException", (error: unknown) => {
    logger.error({ err: error }, "uncaught exception");
    process.exit(1);
  });
  process.on("unhandledRejection", (reason: unknown) => {
    logger.error({ err: reason }, "unhandled rejection");
    process.exit(1);
  });
}

async function main(): Promise<void> {
  const config = loadConfig();
  const services = await readServiceManifest(config);
  const sql = createSql(config.databaseUrl);
  await ensureFileRoot(config.fileRoot);
  const stop = new AbortController();
  // Сигнал не вызывает finish. Процесс выходит, строку вернёт reap по аренде.
  bindWorkerSignals(() => {
    stop.abort();
    process.exit(0);
  });
  installProcessGuards();
  const slots = createModelSlots(sql);
  await assertModelSlotCount(slots, config.modelSlots);
  logger.info({ worker_id: config.workerId, model_slots: config.modelSlots }, "worker started");
  try {
    await runWorker(workerLoopOptions(config, sql, stop.signal, services, slots));
  } finally {
    await sql.end({ timeout: 5 });
  }
  logger.info({ worker_id: config.workerId }, "worker stopped");
}

if (isMainModule(import.meta.url)) {
  void main().catch((error: unknown) => {
    logger.error({ code: errorCode(error) }, "worker failed");
    process.exit(1);
  });
}
