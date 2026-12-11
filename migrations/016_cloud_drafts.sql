-- CLOUD-3b. Черновик внешнего хода.
-- Столбца исходного текста нет. Карты замен нет. Индекса по тексту нет.
-- Срок считает now() Postgres в операторе /send и /drop. Крона нет.

create table cloud_drafts (
  id uuid primary key,
  tenant_id text not null,
  chat_id bigint not null,
  span_idempotency_key text not null,
  scrubbed_text text not null,
  status text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  constraint cloud_drafts_tenant_length check (char_length(tenant_id) between 1 and 64),
  constraint cloud_drafts_key_length check (char_length(span_idempotency_key) between 1 and 200),
  constraint cloud_drafts_text_length check (char_length(scrubbed_text) between 1 and 8000),
  constraint cloud_drafts_status check (
    status in ('pending_span', 'pending_confirm', 'sent', 'rejected', 'expired')
  ),
  constraint cloud_drafts_span_key_unique unique (span_idempotency_key)
);
