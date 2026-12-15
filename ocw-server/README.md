# OCW сервер «TFC Studio»

Независимая служба OpenCode Worker: собственный процесс, конфиг (переменные окружения),
health/readiness, auth (ключи OCW, роли admin/worker/site, отдельные от pack-ключей),
состояние воркера (worker_snapshot) и сессии (worker_sessions).

- Код — `server/ocw-server/`. Без npm-зависимостей: только Node.js 22+.
- Ключи OCW отдельные от pack-ключей: pack-ключ не открывает OCW API, OCW-ключ не открывает pack API.
- Порт по умолчанию 8791 ( pack server — 8788), слушает только локально, наружу смотрит отдельный прокси/мост.
- Состояние — `<DATA_DIR>/dev.db` (node:sqlite, без отдельной службы, бэкап — копия папки).

## Что нужно

Node.js 22+. Открывать порт только после проверки `ss -tlu np`, `ufw status` и команды root (на хосте есть другие службы).

## Установка (локально)

```bash
cd server/ocw-server
node cli.mjs key add host --role admin   # ключ администратора в ./data/keys.json
node --watch server.mjs                  # http://127.0.0.1:8791, данные — ./data
```

Программа/воркер ходит на `http://127.0.0.1:8791` с заголовком `Authorization: Bearer <ключ OCW>`.

## Ключи

Выдаёт хост — через API (`POST /admin/keys`) или прямо на сервере (`node cli.mjs key ...`).
Ключ показывается один раз. Потерял — выдайте новый и отзовите старый. Последний ключ администратора
отозвать нельзя: сначала выдайте другой.

Роли:

- `admin` — полный доступ (ключи, снимок, сессии).
- `worker` — снимок воркера (`PUT /dev/worker`) и канал сессий (`/dev/worker/session`).
- `site` — чтение (`GET /dev/worker`, `GET /dev/sessions/:task`).

## API

| Запрос                             | Кто             | Что делает                                                   |
| ---------------------------------- | --------------- | ------------------------------------------------------------ |
| `GET /health`                      | все             | жив ли, готов ли к приёму запросов, статистика хранилища     |
| `GET /ready`                       | все             | готовность хранилища (ключи загружены, dev.db открыт)        |
| `GET /auth/me`                     | ключ любой роли | `{ id, name, role }` текущего ключа                          |
| `POST /admin/keys`                 | admin           | `{ name, role }` → `{ id, name, role, key }` (ключ один раз) |
| `GET /admin/keys`                  | admin           | ключи (имя, роль, кто выдал — без самих ключей)              |
| `DELETE /admin/keys/:id`           | admin           | отозвать                                                     |
| `PUT /dev/worker`                  | admin/worker    | снимок состояния воркера (опубликован воркером)              |
| `GET /dev/worker`                  | ключ любой роли | снимок для сайта (null, пока воркер не публиковал)           |
| `GET /dev/sessions/:task`          | ключ любой роли | итоги попыток сессий задачи (свежие сверху)                  |
| `GET /dev/sessions/:task/:attempt` | ключ любой роль | одна сессия с событиями                                      |

### Канал управления работником (gRPC + WebSocket)

| Запрос                   | Кто             | Что делает                                                                           |
| ------------------------ | --------------- | ------------------------------------------------------------------------------------ |
| `POST /dev/command`      | admin/worker    | команда через gRPC + command-journal (commandId, payload hash, expectedStateVersion) |
| `GET /dev/command/:w/:c` | ключ любой роли | результат команды из journal (без WS уведомления, GetCommandResult)                  |
| `GET /dev/state/:w`      | ключ любой роли | состояние работника через gRPC GetState (stateVersion, workerEpoch, streamCursor)    |

### Старые HTTP/SSE обёртки (только миграция)

| Запрос                       | Кто             | Что делает                                                         |
| ---------------------------- | --------------- | ------------------------------------------------------------------ |
| `POST /dev/sse/command`      | admin/worker    | тот же handler и journal, один writer; без скрытого fallback на WS |
| `GET /dev/sse/command/:w/:c` | ключ любой роли | тот же journal                                                     |
| `GET /dev/sse/state/:w`      | ключ любой роли | gRPC GetState через тот же handler                                 |

Ответы — JSON, ошибка — `{ error, ... }`.

### Сетевой мост (задача #764)

OCW сервер общается с независимым воркником через два разделённых канала:

- **gRPC WorkerControl** (управление) — приватный HTTP/2 + mTLS маршрут server→worker. Методы: GetCapabilities, GetState, PauseExecutor, ResumeExecutor, CancelAttempt, RetryTask, UpdateConfig, GetCommandResult. Публичного listener нет; endpoint слушает только приватный интерфейс. mTLS + peer identity + per-method auth. RPC deadline; повтор только с исходным commandId.
- **WebSocket события** (источник — воркер) — исходящее WSS соединение воркера → OCW сервер. Только event/status/log/snapshot + heartbeat/ack/resume/auth; бизнес-команды отклоняются. Envelope: workerEpoch, streamId, seq, eventId, stateVersion, commandId/operationId. Durable replay, cursor, gap → snapshot+watermark, bounded buffers, раздельное здоровье каналов.

Command-journal (`workerId`+`commandId` + payload hash) обеспечивает атомарную дедупликацию; состояния accepted/running/applied/failed/reconciling переживают рестарт. GetCommandResult/GetState восстанавливают результат без потерянного WS-события.

## Переменные окружения

См. `.env.example`.

## Перенос состояния из pack server

При первом запуске OCW сервер копирует таблицы `worker_snapshot` и `worker_sessions` из
pack-server `dev.db` (`packDataDir` — по умолчанию `../pack-server/data` относительно `DATA_DIR` OCW).
Перед копированием делается резервная копия pack-базы в `<packDataDir>/dev-backup/`.
Перенос идемпотентный: повторный запуск не дублирует записи (отмечено в `ocw_meta`).

После переноса pack server больше не пишет в эти таблицы — его `/dev/*` маршруты временно
проксируются на OCW сервер через compatibility proxy (срок удаления ограничен; см. задачу #821).

## Переменные окружения

См. `.env.example`.
