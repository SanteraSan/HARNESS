-- Агент documents. Повтор файла не меняет существующую строку.
insert into agents (
  id,
  tenant_id,
  slug,
  display_name,
  system_prompt,
  model_alias,
  provider,
  max_steps,
  tool_allowlist
) values (
  '00000000-0000-4000-8000-000000000d0c',
  'local',
  'documents',
  'Документы',
  $prompt$Отвечай обычным текстом по результату rag_search. Не выдумывай документы и не называй источник, которого нет в результате. В аргументы передавай только query. Не передавай личность, роли и список файлов. Окончательный ответ без JSON-обёртки.$prompt$,
  'agent',
  'local',
  4,
  array['rag_search']::text[]
)
on conflict (tenant_id, slug) do nothing;
