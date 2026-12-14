# Локальный запуск M1

Поднять API и воркер. Секреты в этот файл не записываются: пароль Postgres и ключ LiteLLM берутся из `/home/santera/dev-ai-stack/.env`, токен API человек задаёт сам. Объяснение тех же шагов — в [README](../README.md). Команды стека — в его README, здесь только ссылки на уже существующие.

M1 не проводит платежи и не ходит в 1С. Дорожная карта M2 и M3 — в [PLAN.md](PLAN.md).

Скрипты npm читают `.env` в корне репозитория (`--env-file=.env`). Значение, уже экспортированное в shell, перекрывает файл. Перед командами проверьте, что в окружении нет чужого `DATABASE_URL`.

## Порты

API слушает `127.0.0.1:8787` (`API_LISTEN_PORT` в `src/api/server.ts`).

HARNESS не занимает порты стека и TaskFlow:

| Порт | Сервис |
| --- | --- |
| 11434 | Ollama |
| 4000 | LiteLLM |
| 5442 | Postgres стека |
| 8765 | devmem |
| 3001 | Open WebUI |
| 3000, 5432, 5433, 5678, 6333, 6334, 6379, 8000, 8002, 8080, 9000, 9001, 9090, 18081, 18082, 19092 | TaskFlow, список из README стека |

Перед стартом API порт 8787 свободен. Postgres и шлюз уже слушают свои адреса:

```bash
ss -ltn | grep -E '127.0.0.1:5442|127.0.0.1:4000|127.0.0.1:11434'
```

Если 5442 или 4000 молчат, из каталога стека: `docker compose up -d`.

## Базы

Один раз, на уже поднятом Postgres `127.0.0.1:5442`. Роль приложения `harness` имеет `CONNECT` только к базе `harness`. Роль тестов — только к базе, имя которой кончается на `_test`. Пароль LiteLLM и роль `devai` в `.env` HARNESS не используются. Пока отдельные роли не созданы, работа через общего `devai` — известный дырявый предел, не норма: процесс HARNESS тогда читает и базу шлюза.

Базы и роли создаёт суперпользователь кластера. Пароль в этот файл не пишется. Имя тестовой базы кончается на `_test`.

```sql
create role harness login password 'замените';
create role harness_test login password 'замените';
create database harness owner harness;
create database harness_test owner harness_test;
revoke all on database harness from public;
revoke all on database harness_test from public;
grant connect on database harness to harness;
grant connect on database harness_test to harness_test;
```

`harness` не получает `CONNECT` к базе шлюза и к `harness_test`. `harness_test` не получает `CONNECT` к `harness`. Ответ «уже существует» на повторной подготовке значит, что шаг уже сделан.

В локальном `.env` HARNESS свои роли, не пользователь стека:

```text
DATABASE_URL=postgres://harness:<пароль роли harness>@127.0.0.1:5442/harness
HARNESS_TEST_DATABASE_URL=postgres://harness_test:<пароль роли harness_test>@127.0.0.1:5442/harness_test
```

Символы `@`, `:`, `/`, `#`, `?`, `%` в пароле кодируются в URL. Расширение `pgcrypto` создаёт `npm run migrate`. `FILE_ROOT` остаётся `./workspace`: корень репозитория, домашний каталог и каталог с `.env` воркер не примет.

## Переменные, без которых API и воркер не доходят до ответа

| Переменная | Значение M1 |
| --- | --- |
| `DATABASE_URL` | база `harness`, роль `harness` |
| `HARNESS_TEST_DATABASE_URL` | база `harness_test`, роль `harness_test` |
| `LITELLM_BASE_URL` | `http://127.0.0.1:4000/v1` |
| `LITELLM_ALLOWED_HOSTS` | пусто, пока шлюз на `127.0.0.1` |
| `LITELLM_API_KEY` | готовый ключ стека с моделью `agent` |
| `HARNESS_API_TOKEN` | свой bearer; в примерах плейсхолдер `test-secret-value`. Пустое значение API не открывает |
| `CLIENT_TOKEN_HASHES` | путь к файлу хешей, режим не слабее `0600`. Пусто — остаётся только `legacy` |
| `AGENT_SLUG` | `clerk` |
| `FILE_ROOT` | `./workspace` |
| `WORKER_ID` | пусто, тогда имя хоста |
| `LEASE_SECONDS` | `120` |
| `HEARTBEAT_SECONDS` | `15` |
| `HARNESS_LIVE_MODEL` | пусто |
| `TELEGRAM_BOT_TOKEN` | пусто, пока бот выключен |
| `TELEGRAM_ALLOWED_USER_IDS` | пусто, пока бот выключен |

Ключ с моделью `agent` в стеке уже выпускается `./litellm/issue-keys.sh`. Подходит `LITELLM_CONTINUE_KEY`, `LITELLM_TASKFLOW_KEY` и остальные клиентские ключи той таблицы, кроме `LITELLM_DEVMEM_KEY`. Значение копируется в локальный `.env` HARNESS и в git не коммитится.

`HARNESS_API_TOKEN` пустым не оставляют: `npm run api` с пустым токеном завершается до `listen`, даже если файл хешей непустой. Непустое значение становится именем `legacy`. Файл `CLIENT_TOKEN_HASHES` только добавляет другие имена. Плейсхолдер примеров — `test-secret-value`. В заголовок идёт сам токен, не его хеш и не имя строки. В файл хешей кладётся имя, один пробел и 64 hex SHA-256 этого токена. Имя `legacy` в файле вместе с непустым токеном окружения процесс не пускает. Повтор одной и той же суммы и сумма, совпавшая с SHA-256 токена окружения, тоже не пускают.

## Алиас `agent`

Из каталога стека, команда его README:

```bash
cd /home/santera/dev-ai-stack
./ollama/warmup.sh agent
```

Проверка тем же приёмом, что в README стека. Модель в теле — `agent`:

```bash
cd /home/santera/dev-ai-stack
set -a; . ./.env; set +a
curl -s 127.0.0.1:4000/v1/models -H "Authorization: Bearer $LITELLM_CONTINUE_KEY"
curl -s 127.0.0.1:4000/v1/chat/completions -H "Authorization: Bearer $LITELLM_CONTINUE_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"agent","messages":[{"role":"user","content":"Say OK"}]}'
ollama ps
```

После прогрева `ollama ps` показывает `qwen3.8:latest`. На 16 ГБ код выхода `warmup.sh` 2 ожидаем: модель загружена, но не целиком на GPU. Код 0 у этого профиля на этой карте не обещается.

## Процессы HARNESS

Node 22, как в `.nvmrc`. Из корня репозитория один раз скопируйте шаблон (файл `.env` в git не входит):

```bash
cp .env.example .env
```

Впишите в него `DATABASE_URL`, `HARNESS_TEST_DATABASE_URL`, `LITELLM_API_KEY` и `HARNESS_API_TOKEN` по таблице выше. Затем:

```bash
npm install
npm run migrate
npm run seed
mkdir -p workspace
printf '%s\n' 'hello harness' > workspace/note.txt
```

`migrate` и `seed` ходят в `DATABASE_URL` (`harness`) и завершаются. Повтор безопасен: миграция пропускает записанную версию, сид не создаёт второго `clerk`.

Два долгих процесса, два терминала:

```bash
npm run api
```

```bash
npm run worker
```

Воркер держит один запуск. `Ctrl+C` не ставит ему статус `succeeded`.

Число процессов воркера и число слотов задаёт установка, по умолчанию оба равны 1. Хаб `num_parallel` не читает и из имени модели слоты не выводит.

`MODEL_SLOTS` в `.env` — целое не меньше 1. Столько же строк вставляет человек после миграции:

```sql
insert into model_slots (slot_index) values (1);
```

Для двух слотов — значения `(1), (2)` и `MODEL_SLOTS=2`. Пока строка занята, число не меняют. Строку с непустым `locked_by` не удаляют. На старте воркер сверяет `count(*)` с `MODEL_SLOTS` и выходит до захвата, если они разошлись.

Второй процесс — второй экземпляр `harness-worker@<id>` с другим `WORKER_ID`. Шаблон юнита: `deploy/systemd/harness-worker@.service`. В нём `WORKER_ID=%i`, `NoNewPrivileges=yes`, `ProtectSystem=strict`. `ReadWritePaths` не включает `FILE_ROOT` и `BLOB_ROOT`. Путь юнита выбирает установка. Два ручных `npm run worker` без разных `WORKER_ID` сольют локи: код процессы не порождает и файловый лок не ставит. Один ручной процесс без `WORKER_ID` берёт имя хоста.

`GET /health` без токена:

```bash
curl -sS -w '\nHTTP %{http_code}\n' http://127.0.0.1:8787/health
```

Ожидается HTTP 200 и `{"ok":true}`.

`POST /v1/runs`. Тело — JSON, поле `message` до 8000 символов. Bearer — `HARNESS_API_TOKEN`. В команде плейсхолдер `test-secret-value`.

```bash
curl -sS -w '\nHTTP %{http_code}\n' \
  -H 'Authorization: Bearer test-secret-value' \
  -H 'Content-Type: application/json' \
  -d '{"agent_slug":"clerk","idempotency_key":"local-1","message":"Прочитай файл note.txt и назови его содержимое."}' \
  http://127.0.0.1:8787/v1/runs
```

| HTTP | `reason` | Смысл |
| --- | --- | --- |
| 201 | `created` | строка `queued`, в теле есть `id` |
| 200 | `replay` | тот же `idempotency_key`, тот же `id` |
| 202 | `buffered` | текст занятого чата лежит в буфере HTTP; в теле нет `id` и нет `status` |
| 409 | `buffer_full` | в буфере этого чата уже 8 строк, ключ новый; строка не пишется, в теле нет `id` |
| 409 | `dialog_busy` | постановка строку в буфер не положила; у этого `chat_id` уже есть живой запуск; в примере поля нет |
| 404 | `unknown_agent` | slug не `clerk` или сид не применялся |
| 401 | `unauthorized` | нет bearer, либо SHA-256 предъявленного токена не совпал ни с суммой `legacy`, ни со строкой файла. Имя и хеш в заголовок не кладут |

Чтение. Замените `<id>` на поле `id` из ответа POST, без угловых скобок:

```bash
RUN_ID="<id>"
curl -sS -w '\nHTTP %{http_code}\n' \
  -H 'Authorization: Bearer test-secret-value' \
  "http://127.0.0.1:8787/v1/runs/${RUN_ID}"
```

Повторять, пока `run.status` не станет `succeeded` или `failed`. Текст успеха — `run.final_text`. Шаги — массив `steps`. Статус `queued` дольше пары секунд значит, что воркер не запущен или смотрит в другую базу.

Следующий запуск — другой `idempotency_key`.

## Бот

`TELEGRAM_BOT_TOKEN` в репозитории пустой. Для включения в локальный `.env` записываются токен BotFather и `TELEGRAM_ALLOWED_USER_IDS` (числовые id через запятую). `AGENT_SLUG` остаётся `clerk`.

Рядом с воркером:

```bash
npm run telegram
```

Бот ставит запуск и опрашивает статус. Модель вызывает воркер. Чужой id получает отказ без строки в очереди. Принимается только текст.

## Тесты

```bash
npm test
```

Нужна уже созданная `harness_test`. Имя в URL кончается на `_test`, иначе хелпер падает до очистки. `HARNESS_LIVE_MODEL` пустой — живой `qwen` пропускается.

## Что смотреть в терминале

| Наблюдение | Причина |
| --- | --- |
| API сразу выходит | пустой `HARNESS_API_TOKEN` |
| Telegram сразу выходит | пустой `TELEGRAM_BOT_TOKEN` |
| POST 401 | bearer не совпал с токеном в `.env` |
| POST 404 `unknown_agent` | не выполнен `npm run seed` |
| `queued` не меняется | не запущен воркер или shell подменил `DATABASE_URL` |
| `failed` без шага модели | пустой `LITELLM_API_KEY`, шлюз не на `127.0.0.1:4000` или не выполнен `./ollama/warmup.sh agent` |
| `failed` после шагов | воркер ход закончил; ошибка выбора файла моделью ход очереди не отменяет |
