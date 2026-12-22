#!/usr/bin/env bash
# Установка таймера из автономного серверного архива; сервер сборки не перезапускается.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo 'Запустите через sudo'; exit 1; }
SRC=$(cd "$(dirname "$0")/../.." && pwd)
ENV_FILE=/etc/tfc-pack.env
APP=/opt/tfc-pack-maintenance
# Проверка закреплённого Scripts и ключа до замены unit. Ничего не удаляет.
sudo -u tfcpack test -r /etc/tfc-pack/firebase-sa.json
SCRIPTS_DIR=$(sed -n 's/^TFC_SCRIPTS_DIR=//p' "$ENV_FILE" | tail -1)
SCRIPTS_VERSION=$(sed -n 's/^TFC_SCRIPTS_VERSION=//p' "$ENV_FILE" | tail -1)
PROJECT=$(sed -n 's/^TFC_FIREBASE_PROJECT=//p' "$ENV_FILE" | tail -1)
[ -n "$PROJECT" ] || PROJECT=$(sed -n 's/^FIREBASE_PROJECT_ID=//p' "$ENV_FILE" | tail -1)
PROJECT=${PROJECT:-tfc-plans-fd2c}
# Only non-secret, validated literal fields enter the maintenance environment; never copy Pack credentials.
[[ "$SCRIPTS_DIR" =~ ^/[a-zA-Z0-9._/-]+$ && "$SCRIPTS_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$PROJECT" =~ ^[a-z][a-z0-9-]+$ ]] || {
  echo 'Некорректная конфигурация закреплённого Scripts/проекта'; exit 1;
}
sudo -u tfcpack node --input-type=module - "$SRC/pack-server/lib/scripts-runtime.mjs" "$SCRIPTS_DIR" "$SCRIPTS_VERSION" <<'JS'
import { pathToFileURL } from 'node:url';
import { accessSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const { scriptsRuntime } = await import(pathToFileURL(process.argv[2]));
const runtime = scriptsRuntime({ dir: process.argv[3], version: process.argv[4] });
accessSync(fileURLToPath(runtime.module('visits-cleanup.mjs')));
JS
MAINT_ENV=$(mktemp /etc/tfc-visits-cleanup.env.XXXXXX)
trap 'rm -f -- "$MAINT_ENV"' EXIT
printf 'TFC_SCRIPTS_DIR=%s\nTFC_SCRIPTS_VERSION=%s\nTFC_FIREBASE_PROJECT=%s\n' "$SCRIPTS_DIR" "$SCRIPTS_VERSION" "$PROJECT" > "$MAINT_ENV"
chown root:tfcpack "$MAINT_ENV"
chmod 640 "$MAINT_ENV"
mv -f -- "$MAINT_ENV" /etc/tfc-visits-cleanup.env
install -d -m 755 "$APP"
install -m 644 "$SRC/maintenance/deploy/visits-cleanup.mjs" "$SRC/pack-server/lib/scripts-runtime.mjs" "$APP/"
install -m 644 "$SRC/maintenance/deploy/"tfc-visits-cleanup.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now tfc-visits-cleanup.timer
systemctl list-timers tfc-visits-cleanup.timer --no-pager
