#!/usr/bin/env bash
# Установка и обновление OCW сервера «TFC Studio» на Ubuntu 22.04 / 24.04.
# Запуск от root из папки server/ocw-server:
#   sudo bash deploy/install.sh         — первая установка
#   sudo bash deploy/install.sh         — обновление кода (настройки, ключи, данные не трогает)
set -euo pipefail

APP=/opt/tfc-ocw
ENV_FILE=/etc/tfc-ocw.env
SRC="$(cd "$(dirname "$0")/.." && pwd)"

[ "$(id -u)" = 0 ] || { echo "Запустите через sudo"; exit 1; }

# Node.js 22+ (из NodeSource, если системный старее)
NODE_MAJOR=$(node -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/' || echo 0)
if [ "${NODE_MAJOR:-0}" -lt 22 ]; then
  echo "→ Ставлю Node.js 22"
  apt-get update
  apt-get install -y ca-certificates curl gnupg
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

# git — не нужен для работы сервера, но полезен для отладки
command -v git >/dev/null || { apt-get update; apt-get install -y git; }

# Настройки — только при первой установке
if [ ! -f "$ENV_FILE" ]; then
  echo "→ Создаю $ENV_FILE"
  cp "$SRC/.env.example" "$ENV_FILE"
  chmod 640 "$ENV_FILE"
fi
DATA=$(sed -n 's/^DATA_DIR=//p' "$ENV_FILE" | tail -1)
DATA=${DATA:-/var/lib/tfc-ocw}

# Пользователь и папки
id tfcocw >/dev/null 2>&1 || useradd --system --home "$DATA" --shell /usr/sbin/nologin tfcocw
chown root:tfcocw "$ENV_FILE"
mkdir -p "$APP" "$DATA"
chown tfcocw:tfcocw "$DATA"
chmod 750 "$DATA"

# Останавливаем до замены файлов: сервер завершит очередь до выхода.
exec 9>/run/lock/tfc-ocw-install.lock
flock 9
sed "s|/var/lib/tfc-ocw|$DATA|" "$SRC/deploy/tfc-ocw.service" > /etc/systemd/system/tfc-ocw.service
systemctl daemon-reload
if systemctl is-active --quiet tfc-ocw; then
  echo "→ Останавливаю OCW сервер"
  systemctl stop tfc-ocw
fi

# Код
echo "→ Копирую сервер в $APP"
rm -rf "$APP/lib"
cp -r "$SRC/server.mjs" "$SRC/cli.mjs" "$SRC/lib" "$SRC/proto" "$SRC/package.json" "$SRC/README.md" "$SRC/.env.example" "$APP/"

# Песочница службы пишет только в папку данных — если её перенесли, правим и службу
sed "s|/var/lib/tfc-ocw|$DATA|" "$SRC/deploy/tfc-ocw.service" > /etc/systemd/system/tfc-ocw.service
systemctl daemon-reload
systemctl enable tfc-ocw >/dev/null
systemctl restart tfc-ocw

# Первый ключ администратора
NEW_KEY=""
if [ ! -s "$DATA/keys.json" ]; then
  echo "→ Создаю первый ключ администратора"
  NEW_KEY=$(cd "$APP" && sudo -u tfcocw env DATA_DIR="$DATA" node cli.mjs key add host --role admin | tail -1)
fi

sleep 1
systemctl --no-pager --lines=5 status tfc-ocw || true
echo
PORT=$(sed -n 's/^PORT=//p' "$ENV_FILE" | tail -1)
curl -fsS "http://127.0.0.1:${PORT:-8791}/health" && echo
if [ -n "$NEW_KEY" ]; then
  echo
  echo "Ключ администратора OCW (сохраните — больше он нигде не показывается):"
  echo "  $NEW_KEY"
fi
