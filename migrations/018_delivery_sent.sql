-- STUCK-2. sent_at — Bot API принял итог. До этой миграции отметка значила «текст подготовили».
-- Старые строки не рассылаются снова: тогдашнюю ошибку от успеха по таблице не отличить.
-- attempts не больше трёх: четвёртого send нет. Файл 005 не меняется.

-- Повторный прогон не падает, если колонки уже есть, а строка версии ещё нет.
alter table run_deliveries
  add column if not exists sent_at timestamptz,
  add column if not exists attempts integer not null default 0;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'run_deliveries_attempts_range'
  ) then
    alter table run_deliveries
      add constraint run_deliveries_attempts_range check (attempts between 0 and 3);
  end if;
end $$;

-- attempts = 0: уже записанная неудачная попытка не становится отправленной.
update run_deliveries
set sent_at = prepared_at
where sent_at is null
  and attempts = 0;
