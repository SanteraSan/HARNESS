# STUCK-2. Повтор доставки, если отправка не прошла

## Красный прогон

Команда:

```
export PATH="$HOME/.nvm/versions/node/v22.23.4/bin:$PATH"
cd "/home/santera/ALL PROJECTS/HARNESS-stuck-2"
flock /tmp/harness-cloud-test.lock -c 'node --env-file="/home/santera/ALL PROJECTS/HARNESS/.env" ./node_modules/vitest/vitest.mjs run test/telegram/delivery-retry.test.ts test/telegram/buffer.test.ts test/contracts/schema.test.ts'
```

Итог: 6 упали, 13 прошли, всего 19. Файлы: 2 упали, 1 прошёл. Скипов нет.

До кода `send` после ошибки не повторялся: один вызов вместо двух и вместо трёх. Колонок `sent_at` и `attempts` не было, вставка в `run_deliveries` падала. Список версий уже ждал `018_delivery_sent.sql`, файла миграции не было. В `schema_migrations` строки `014_documents_agent.sql` не было, чужую версию не снимал.

Тест буфера «должен не готовить тот же итог второй раз после перезапуска процесса» до кода получил `commitDelivery`. Имя `it` и ожидания «итог», второй `prepare` равен `null`, одна строка `run_deliveries` не менялись. Тест «должен не ставить отметку, пока запуск не завершён» не ослаблялся.

Тесты после этого прогона не менялись.

## Что сделал код

`sent_at` пишется только после успешного `send`, вместе с `attempts + 1`. Ошибка `send` оставляет `sent_at` пустым и увеличивает `attempts`, пока их меньше трёх. Четвёртого `send` нет: проверка `attempts between 0 and 3`.

`prepareRunDelivery` для неконечного запуска строку не пишет. Для конечного с уже записанным `sent_at` или с `attempts >= 3` текст не готовит. Иначе возвращает прежний `outgoingText` и держит одну строку `run_deliveries`.

`followRun` ждёт `commitDelivery` и только потом спит или возвращает управление. `onSettled` у конечного запуска один раз: `sent_at` записан, третья ошибка или срок `POLL_LIMIT_MS`, в том числе если `sent_at` ещё пуст. Пока до следующей попытки при `attempts < 3` цикл ещё будет спать, `onSettled` не зовётся. Пока статус не конечный, выход по `POLL_LIMIT_MS` буфер не выпускает. Нет `commitDelivery` при готовом тексте — `TelegramError` `delivery_commit_missing` до `send`.

`startFollow` и `resumeUndelivered` передают один и тот же `commitDelivery`. Обход не зовёт `startFollow`: до двадцати строк, по одной, `await followRun`, второй аргумент — десятичная строка `runs.chat_id`. `Number()` для неё не вызывается. `index.ts` один раз ждёт этот обход после `createTelegramBot` и до `bot.start`. Возврат `createTelegramBot` остаётся `Bot`.

Старые строки `run_deliveries` получают `sent_at = prepared_at`. Файл `005` не переписывался.

Текст отправки в журнал не пишется. В строке ошибки есть `run_id`.

## Зелёный прогон

Та же команда. Итог: 19 прошли, 0 упали. Скипов нет.

`npx tsc --noEmit` завершился с кодом 0.

## Вывод

Успешный итог уходит один раз: и в том же процессе, и после нового. Ошибка `send` готовит тот же текст снова, но не больше трёх вызовов. На старте процесса подхватывается только конечный telegram-запуск арендатора `local` моложе 11 минут без успешной отметки и с `attempts < 3`. Запуск в `running` этот обход не берёт.

Повторная сверка. Один сбой `followRun` на стартовом обходе пишется в лог с `run_id` и не останавливает остальные строки и старт бота. Повтор миграции `018` ставит `sent_at` только строкам с `attempts = 0`: уже записанная неудачная попытка не становится отправленной.
