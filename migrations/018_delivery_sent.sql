-- STUCK-2. sent_at — Bot API принял итог. До этой миграции отметка значила «текст подготовили».
-- Старые строки не рассылаются снова: тогдашнюю ошибку от успеха по таблице не отличить.
-- attempts не больше трёх: четвёртого send нет. Файл 005 не меняется.

alter table run_deliveries
  add column sent_at timestamptz,
  add column attempts integer not null default 0,
  add constraint run_deliveries_attempts_range check (attempts between 0 and 3);

update run_deliveries
set sent_at = prepared_at
where sent_at is null;
