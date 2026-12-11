# CLOUD-1. Снять автоматический увод по кривому разбору

## Красный прогон

Команда пакета до кода продукта: `npx vitest run test/routing/resolve.test.ts test/routing/external-only.test.ts test/runner/route.test.ts test/runner/claude-sdk.test.ts test/acceptance/m2.test.ts`.

Итог: 6 упали, 15 прошли, всего 21. Падения — утверждения, не пропуск. Следующий запуск после `parse_error` всё ещё получал `coder-cloud`, а сиды всё ещё отдавали строку `second_parse_error`.

Отдельный прогон `test/contracts/schema.test.ts` до файла миграции: 1 упал, 6 прошли, всего 7. В `schema_migrations` уже лежала версия `014_documents_agent.sql`, файла 014 в этом worktree нет.

## Что исправлено

`chooseAlias` больше не читает вид `second_parse_error`. Вставленная вручную строка этого вида алиас не меняет. Вид `write_tool` читается как раньше.

`seed/route_rules.sql` больше не вставляет `00000000-0000-4000-8000-0000000000b2`. Строка `write_tool` `00000000-0000-4000-8000-0000000000b1` осталась.

`seed/external_only.sql` по-прежнему переводит клерка на `coder-cloud` / `external`. Из вставки ушёл только вид `second_parse_error`.

`migrations/015_drop_second_parse_error_rule.sql` удаляет только строку `00000000-0000-4000-8000-0000000000b2`, если она есть. Другие строки `route_rules` не удаляет. Повторный `delete` по отсутствующему id безопасен.

В `expectedVersions` после `013_service_report_not_null.sql` добавлено имя `015_drop_second_parse_error_rule.sql`. Имя 014 в список не вписывалось: в файле его не было.

`parse_error` как статус хода не отключался. Тест про тело файла не ослаблялся.

## Зелёный прогон

Та же команда пакета: 21 прошёл, 0 упало.

Повторный кривой разбор остаётся на алиасе `agent`. Запись `write_tool` на месте и по-прежнему выбирает `coder-cloud` без результатов инструментов.

## Схема

Повторный прогон `test/contracts/schema.test.ts` после миграции: 1 упал, 6 прошли, всего 7. Список в базе содержит и `014_documents_agent.sql`, и `015_drop_second_parse_error_rule.sql`. Ожидание этого пакета содержит 015 и не содержит 014. Строку 014 из `schema_migrations` не удалял: файл принадлежит шву документов, этот пакет его не правит.

## Вывод

Увод следующего вопроса клерка в Gemini после одного `parse_error` снят. Статус пакета не менялся.
