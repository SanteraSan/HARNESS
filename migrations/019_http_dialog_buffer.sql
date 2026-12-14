-- H4-P1. 001–016 не меняются. 017 и 018 — отмена и доставка, этот файл их не трогает.
-- Буфер HTTP отдельно от dialog_buffer. Столбца source нет:
-- source api пишется только в момент выпуска строки в runs.
-- chat_id остаётся bigint. Каскад от agents, как в 005.

create table http_dialog_buffer (
  id uuid primary key default gen_random_uuid(),
  buffer_seq bigserial not null,
  tenant_id text not null,
  agent_id uuid not null references agents (id) on delete cascade,
  chat_id bigint not null,
  idempotency_key text not null,
  message text not null,
  created_at timestamptz not null default now(),
  unique (agent_id, idempotency_key),
  constraint http_dialog_buffer_message_length check (char_length(message) between 1 and 8000),
  constraint http_dialog_buffer_key_length check (char_length(idempotency_key) between 1 and 200)
);

create index http_dialog_buffer_chat_idx on http_dialog_buffer (agent_id, chat_id, buffer_seq);
