#!/usr/bin/env bash
# Базовые утилиты разработки из настроенных репозиториев Ubuntu, без обновления системы.
set -euo pipefail
mode=${1:---check}
case "$mode" in --check|--install) ;; *) echo 'Использование: setup-tools.sh [--check|--install]' >&2; exit 2 ;; esac
# Одна строка — пакет и команды, которые нужны агенту.
packages=()
while read -r package commands; do
  for command in $commands; do
    if ! command -v "$command" >/dev/null 2>&1; then
      packages+=("$package")
      break
    fi
  done
done <<'PACKAGES'
git git
openssh-client ssh
curl curl
wget wget
unzip unzip
zip zip
tar tar
gzip gzip
bzip2 bzip2
xz-utils xz
zstd zstd
7zip 7z
ripgrep rg
jq jq
patch patch
diffutils diff
file file
rsync rsync
coreutils timeout
util-linux flock
build-essential gcc g++ make
pkg-config pkg-config
python3 python3
python3-pip pip3
shellcheck shellcheck
PACKAGES
# У python3-venv нет стабильного имени команды; проверяем модули.
if ! python3 -c 'import venv, ensurepip' >/dev/null 2>&1; then packages+=(python3-venv); fi
if [[ ! -s /etc/ssl/certs/ca-certificates.crt ]]; then packages+=(ca-certificates); fi
if [[ ${#packages[@]} == 0 ]]; then echo 'Базовые утилиты доступны.'; exit 0; fi
printf 'Недостающие пакеты: %s\n' "${packages[*]}"
if [[ "$mode" == --check ]]; then exit 1; fi
if [[ $(id -u) != 0 ]]; then echo 'Установку выполняет администратор: sudo bash setup-tools.sh --install' >&2; exit 1; fi
command -v apt-get >/dev/null || { echo 'Нужна Ubuntu с apt-get.' >&2; exit 1; }
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${packages[@]}"
# Проверка после установки обнаруживает ошибки PATH и недоступные команды.
bash "$0" --check
