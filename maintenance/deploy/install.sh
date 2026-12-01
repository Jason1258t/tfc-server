#!/usr/bin/env bash
# Установка таймера из чистого main /opt/tfc-plans; сервер сборки не перезапускается.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo 'Запустите через sudo'; exit 1; }
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
[ "$REPO" = /opt/tfc-plans ] || { echo 'Нужна копия main в /opt/tfc-plans'; exit 1; }
[ "$(git -C "$REPO" branch --show-current)" = main ] && [ -z "$(git -C "$REPO" status --porcelain)" ] || {
  echo 'Нужен чистый main'; exit 1;
}
sudo -u tfcpack test -r /etc/tfc-pack/firebase-sa.json
sudo -u tfcpack test -r "$REPO/scripts/visits-cleanup.mjs"
install -m 644 "$REPO/server/maintenance/deploy/"tfc-visits-cleanup.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now tfc-visits-cleanup.timer
systemctl list-timers tfc-visits-cleanup.timer --no-pager
