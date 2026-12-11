import type { Provider, ToolEffect } from "../contracts/types.js";
import type { Sql } from "../db/client.js";

export interface ResolvedModel {
  modelAlias: string;
  provider: Provider;
}

/** Поля агента, по которым выбирается алиас. Строка agents здесь не перечитывается. */
export interface ResolveModelAgent {
  id: string;
  tenantId: string;
  modelAlias: string;
  provider: Provider;
}

/** Эффекты инструментов, уже вызванных в этом запуске. Пустой список — ход чтения. */
export interface ResolveModelContext {
  toolEffects: readonly ToolEffect[];
}

const WRITE_KIND = "write_tool";

interface RuleRow {
  kind: string;
  model_alias: string;
  provider: string;
}

/**
 * Алиас агента, пока нет сработавшего правила write_tool.
 * Эффект write в уже случившемся вызове берёт внешний алиас из этого правила.
 * Вид second_parse_error не читается: вставленная строка алиас не меняет.
 * Имя алиаса в коде не зашито.
 */
export async function resolveModel(
  sql: Sql,
  agent: ResolveModelAgent,
  context: ResolveModelContext,
): Promise<ResolvedModel> {
  const rules = await loadRules(sql, agent);
  return chooseAlias(agent, context.toolEffects, rules);
}

function chooseAlias(
  agent: ResolveModelAgent,
  toolEffects: readonly ToolEffect[],
  rules: readonly RuleRow[],
): ResolvedModel {
  if (toolEffects.includes("write")) {
    const writeRule = ruleFor(rules, WRITE_KIND);
    if (writeRule !== null) {
      return writeRule;
    }
  }

  return {
    modelAlias: agent.modelAlias,
    provider: agent.provider,
  };
}

function ruleFor(rules: readonly RuleRow[], kind: string): ResolvedModel | null {
  for (const rule of rules) {
    if (rule.kind !== kind || rule.provider !== "external") {
      continue;
    }
    const modelAlias = rule.model_alias.trim();
    if (modelAlias.length === 0) {
      continue;
    }
    return {
      modelAlias,
      provider: "external",
    };
  }
  return null;
}

async function loadRules(sql: Sql, agent: ResolveModelAgent): Promise<readonly RuleRow[]> {
  const rows = await sql<RuleRow[]>`
    select kind, model_alias, provider
    from route_rules
    where tenant_id = ${agent.tenantId}
      and agent_id = ${agent.id}
    order by id asc
  `;
  return rows;
}
