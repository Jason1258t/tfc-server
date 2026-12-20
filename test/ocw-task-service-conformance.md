# TaskService builtin/sqlite — локальная приёмка (конформ-тест)

## Результат

| Поле            | Значение                                     |
| --------------- | -------------------------------------------- |
| Команда         | `node test/ocw-task-service-conformance.mjs` |
| Node            | v24.22.3                                     |
| SHA             | `2374b536dc5745ebbfed314a909d111c53323d3d`   |
| Passed / Failed | 23 / 23                                      |
| _EXIT code_     | `0`                                          |

Все 23 проверки профиля `builtin/sqlite` пройдены.

## Команда

Запуск из корня репозитория `tfc-server` (изолированный checkout, ветка `feat/ocw-986-4b1648aa-1`):

```bash
cd server/  # корень клона tfc-server
node test/ocw-task-service-conformance.mjs
```

Тест использует временную директорию под `DATA_DIR` (via `os.tmpdir()`), создаёт там новый `dev.db` (node:sqlite, WAL), прогоняет 23 проверки контракта `task-service/v1` и удаляет временную БД при завершении.

## Что проверяется (23 пункта)

1. `insertTask` создаёт задачу: `id`, `rev=1`, `state=open`, все поля
2. `insertTask` без `title` → `HttpError 400`
3. `insertTask` с `dependsOn`
4. `getTask` читает существующую задачу
5. `getTask` для несуществующего `id` → `null`
6. `listTasks` без фильтра — все задачи
7. `listTasks` с фильтром `state=open`
8. `listTasks` с фильтром `project`
9. `updateTask` с верным `expectedRev` — `rev` инкрементируется
10. `updateTask` со старым `expectedRev` → `HttpError 409 REVISION_CONFLICT`
11. Ревизия через `getTask` после обновления
12. Очередь: `state=queued` ставит `queuedAt`
13. `claim`: `state=claimed`, `claimId`, `rev +1`
14. `heartbeat` (повторный `claim`): `claimExpiresAt` продлён, `rev +1`
15. `finish`: `clearClaimFields state=finished`, claim очищен
16. `release`: `clearClaimFields state=open`, claim очищен
17. `clearClaimFields` со старым `rev` → `HttpError 409`
18. Чек-лист: `updateTask` добавляет пункт, `rev +1`
19. `insertNote`: запись журнала (`kind=system`)
20. `listNotes`: записи в порядке создания
21. `insertDoc`: запись документа, возвращает поля
22. `insertArtifact`: запись артефакта, возвращает поля
23. Идемпотентность: `idempotencyPut`/`idempotencyGet`, кэшированный результат

## Воспроизводимость

- Код и lockfile не менялись. Новый файл: `test/ocw-task-service-conformance.mjs`.
- Supabase, внешние хранилища, сеть TFC — не используются. Профиль `builtin/sqlite` работает локально без них.
- Секреты не запрашиваются, сервисы не меняются, публикация не выполняется.
- Живая приёмка `builtin/supabase` остаётся в задаче #965.

## Как запустить повторно

```bash
node test/ocw-task-service-conformance.mjs
# выход: 23/23 проверок пройдено, код 0
```
