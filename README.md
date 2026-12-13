# tfc-server — Сервер сборки и файлов TFC Studio

Этот репозиторий хранит код и историю пакета. В [tfc-plans](https://github.com/Jason1258t/tfc-plans)
он подключён как подмодуль `server/` с фиксированным коммитом.

## Разработка и проверка

Пакеты устанавливаются и проверяются вместе с потребителями через корень композиции:

```bash
git clone --recurse-submodules https://github.com/Jason1258t/tfc-plans.git
cd tfc-plans
npm ci
git -C server switch -c fix/my-change
# Изменения кода — в server/
npm run check -- --base main --gate ci
```

Изменения коммитятся и отправляются в этот репозиторий; после слияния в его `main` обновляется
указатель подмодуля в tfc-plans. Установка npm-зависимостей выполняется только в корне композиции.
CI этого репозитория подставляет проверяемую версию пакета в свежую композицию и проверяет код и потребителей.
Самостоятельная установка пакетов из npm не используется: исходники фиксируются Git-подмодулями,
а зависимости внутри композиции связывает npm workspaces.

Правила агентов — [AGENTS.md](AGENTS.md) и
[общие инструкции](https://github.com/Jason1258t/tfc-plans/blob/main/AGENTS.md).

## Установка сервиса на VPS

Исходники сервера — `/opt/tfc-server`, установленный сервис — `/opt/tfc-pack`.
Обновление выполняется командой `bash /opt/tfc-server/pack-server/deploy/install.sh`.
Копия сборщиков `/var/lib/tfc-pack/repo` остаётся композицией tfc-plans и обновляется через `tfc admin rebuild --pull`.
Настройки и данные сервиса не хранятся в этом репозитории. Подробности —
[инструкция сервера](pack-server/README.md).
