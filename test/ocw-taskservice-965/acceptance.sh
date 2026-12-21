#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
export LC_ALL=C GIT_TERMINAL_PROMPT=0

# Only disposable GitHub-hosted Ubuntu. Never run on a self-hosted or shared runner.
[[ "$RUNNER_ENVIRONMENT" == github-hosted && "$RUNNER_OS" == Linux && "$(uname -m)" == x86_64 ]]
[[ "$GITHUB_RUN_ID" =~ ^[0-9]+$ && "$GITHUB_RUN_ATTEMPT" =~ ^[0-9]+$ ]]
[[ "$GITHUB_REPOSITORY" == Jason1258t/tfc-server && "$GITHUB_EVENT_NAME" == pull_request ]]
[[ -d "$RUNNER_TEMP" && "$(node --version)" == v24.22.3 ]]
for tool in curl git sha256sum tar docker psql jq; do command -v "$tool" >/dev/null; done
test "$(docker version --format '{{.Server.Version}}' | cut -d. -f1)" -ge 28

# Two distinct immutable inputs: original dual-profile suite and current accepted server.
readonly PLANS_SHA=4155286ad83bd3988eb692e7ee1c05b7344a5aa5
readonly HARNESS_SHA=322099ec80c075ac4c4eba0d784b29c9435064fafe47f8ae6cd9c19bded87c25
readonly SERVER_SHA=c4f3d68b69e11571504c34b1cc07fd008a8e0c3c
readonly CLI_VERSION=3.7.0
readonly CLI_SHA=d2e87eaf79f96dce47c3fbfb116e0e83afdd8d4bc8c5ef83261d4eb074e6b3c1
readonly PROJECT="ocw965-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
readonly NET="$PROJECT-loopback"
readonly TOP="$PWD"
ROOT="$(mktemp -d "$RUNNER_TEMP/ocw965.XXXXXXXX")"
readonly ROOT
[[ "$ROOT" == "$RUNNER_TEMP"/ocw965.* && -d "$ROOT" ]]
readonly CLI="$ROOT/bin/supabase"
readonly STATE="$ROOT/state"
no_network=1
teardown() {
  local rv=$? done=0
  set +e
  if [[ "$no_network" == 0 ]]; then
    (cd "$ROOT/$PROJECT" && sb stop --no-backup >"$ROOT/stop.private.log" 2>&1) || done=1
    if docker network inspect "$NET" >/dev/null 2>&1; then
      docker network rm "$NET" >/dev/null 2>&1 || done=1
    fi
    if docker ps -aq --filter "label=com.supabase.cli.project=$PROJECT" | grep -q .; then done=1; fi
    if ! docker ps -aq >/dev/null 2>&1; then done=1; fi
  fi
  # The root is our unique mktemp child: it contains disposable secrets; never upload it.
  rm -rf -- "$ROOT" || done=1
  if (( done != 0 )); then echo 'isolated cleanup not confirmed' >&2; exit 1; fi
  if (( rv == 0 )); then printf 'disposable stack stopped and removed\n' >"$TOP/evidence-965/cleanup.txt"; fi
  exit "$rv"
}
trap teardown EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'printf "CI fixture failed at script line %s\n" "$LINENO" >&2' ERR
mkdir -p "$ROOT/bin" "$ROOT/home" "$ROOT/$PROJECT" "$ROOT/test"
mkdir -p "$ROOT/server/ocw-server/lib" "$ROOT/server/ocw-server/migrations"
mkdir "$TOP/evidence-965"

# Clean environment disables any hosted auth/config inheritance. No link/login/remote flags.
sb() {
  env -i HOME="$ROOT/home" PATH="$PATH" SUPABASE_HOME="$STATE" CI=true "$CLI" "$@"
}
check_main() {
  local tip
  tip="$(git -c credential.helper= ls-remote https://github.com/Jason1258t/tfc-server.git refs/heads/main | cut -f1)"
  [[ "$tip" == "$SERVER_SHA" ]] || { echo 'server main changed: fixture is stale; repin and review first' >&2; return 1; }
}
fetch() {
  curl -fsSL --retry 2 --max-time 120 --proto '=https' "$1" -o "$2"
}
blob() {
  local p="$1" expected="$2" dest="$ROOT/server/$1"
  fetch "https://raw.githubusercontent.com/Jason1258t/tfc-server/$SERVER_SHA/$p" "$dest"
  [[ "$(git hash-object "$dest")" == "$expected" ]]
}
check_main
fetch "https://github.com/supabase/cli/releases/download/v$CLI_VERSION/supabase_${CLI_VERSION}_linux_amd64.tar.gz" "$ROOT/cli.tgz"
printf '%s  %s\n' "$CLI_SHA" "$ROOT/cli.tgz" | sha256sum --status -c
tar -xzf "$ROOT/cli.tgz" -C "$ROOT/bin" supabase
[[ "$(sb --version)" == "$CLI_VERSION" ]]
fetch "https://raw.githubusercontent.com/Jason1258t/tfc-plans/$PLANS_SHA/test/ocw-task-service-conformance.mjs" "$ROOT/test/ocw-task-service-conformance.mjs"
printf '%s  %s\n' "$HARNESS_SHA" "$ROOT/test/ocw-task-service-conformance.mjs" | sha256sum --status -c
blob ocw-server/lib/task-store.mjs a11c2998be511eb7bb19156246ab316cd6231fba
blob ocw-server/lib/task-store-supabase.mjs bd0a126515b6dd257bce5d68bb3a2e45f502d933
blob ocw-server/lib/task-api.mjs 1e3d4d3bcf992924ec81d5dbb269e35a6b80777f
blob ocw-server/lib/util.mjs b45279f19297e3d1f5671b30ec651508da7340a1
blob ocw-server/migrations/001_init.sql 69b5c0d1d167220964bc0c11da790ff32fc021ec
blob ocw-server/migrations/002_prepare_dependencies.sql cb2563a967464a0bbf4911d1e479a4db3e1c2665

(cd "$ROOT" && env -i HOME="$ROOT/home" PATH="$PATH" OCW_CONFORMANCE_STORAGE=sqlite \
  node test/ocw-task-service-conformance.mjs) >"$ROOT/sqlite.log"
grep -Fx '=== TaskService v1 conformance (builtin/sqlite) ===' "$ROOT/sqlite.log"
grep -Fx '=== ИТОГО: 23 пройдено, 0 ошибок ===' "$ROOT/sqlite.log"
printf '%s  %s\n' ed211dd311d98be9a4b80040788889be03925b0901bbc19fbdab9785ffbbd0b6 "$ROOT/sqlite.log" | sha256sum --status -c

cd "$ROOT/$PROJECT"
sb telemetry disable >"$ROOT/telemetry.private.log" 2>&1
sb init >"$ROOT/init.private.log" 2>&1
grep -Eq "project_id.*\"$PROJECT\"" supabase/config.*
docker network create --driver bridge --opt com.docker.network.bridge.host_binding_ipv4=127.0.0.1 "$NET" >/dev/null
no_network=0
[[ "$(docker network inspect "$NET" --format '{{ index .Options "com.docker.network.bridge.host_binding_ipv4" }}')" == 127.0.0.1 ]]
# Keep local Auth enabled: CLI v3.7.0 status reports its local service-role key only when Auth is active.
sb --network-id "$NET" start --exclude 'realtime,storage-api,imgproxy,mailpit,postgres-meta,studio,edge-runtime,logflare,vector,supavisor' >"$ROOT/start.private.log" 2>&1 ||
  { echo 'isolated Supabase startup failed; no acceptance result' >&2; exit 1; }
sb status --output json >"$ROOT/status.private.json" 2>"$ROOT/status.private.err"
members="$(docker network inspect "$NET" --format '{{json .Containers}}' | jq -er 'keys[]')"
mapfile -t ids <<<"$members"
for id in "${ids[@]}"; do [[ "$id" =~ ^[0-9a-f]{64}$ ]]; done
(( ${#ids[@]} > 0 ))
# Fail before creating any synthetic behavior on a wrongly exposed or non-Supabase stack.
docker inspect --format '{{json .NetworkSettings.Ports}}' "${ids[@]}" | jq -se '
  [ .[] | (. // {}) | to_entries[] | .value[]? ] as $ports |
  ($ports | length) >= 2 and all($ports[]; .HostIp == "127.0.0.1" or .HostIp == "::1")
' >/dev/null
docker inspect --format '{{.Config.Image}}' "${ids[@]}" >"$ROOT/images.txt"
grep -E '(^|/)postgrest:' "$ROOT/images.txt" >"$ROOT/postgrest-image.txt"

# The status document and locally generated credentials remain private and never are evaluated as shell.
DB_URL="$(jq -er '.DB_URL // .db.url | select(type=="string" and length>0)' "$ROOT/status.private.json")"
API_URL="$(jq -er '.API_URL // .api.url | select(type=="string" and length>0)' "$ROOT/status.private.json")"
KEY="$(jq -er '.SERVICE_ROLE_KEY // .auth.service_role_key | select(type=="string" and length>0)' "$ROOT/status.private.json")"
DB_URL="$DB_URL" API_URL="$API_URL" node --input-type=module - <<'JS'
import assert from 'node:assert/strict';
const local = new Set(['127.0.0.1','localhost','[::1]']);
for (const [name, schemes] of [['DB_URL',['postgres:','postgresql:']],['API_URL',['http:']]]) {
  const u = new URL(process.env[name]);
  assert(local.has(u.hostname) && schemes.includes(u.protocol) && u.port, name + ' is not local');
}
JS
env -i HOME="$ROOT/home" PATH="$PATH" psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 \
  -c "select count(*) from pg_tables where schemaname='public' and tablename like 'ts_%'" | grep -Fx 0
env -i HOME="$ROOT/home" PATH="$PATH" psql "$DB_URL" -X -1 -v ON_ERROR_STOP=1 \
  -f "$ROOT/server/ocw-server/migrations/001_init.sql" -f "$ROOT/server/ocw-server/migrations/002_prepare_dependencies.sql" >"$ROOT/migrations.private.log" 2>&1
env -i HOME="$ROOT/home" PATH="$PATH" psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 -c "notify pgrst, 'reload schema'" >/dev/null
DB_URL= API_URL="$API_URL" KEY="$KEY" env -i HOME="$ROOT/home" PATH="$PATH" API_URL="$API_URL" KEY="$KEY" node --input-type=module - <<'JS'
import assert from 'node:assert/strict';
const url = new URL('/rest/v1/ts_tasks?select=id', process.env.API_URL);
const headers = { apikey: process.env.KEY, Authorization: 'Bearer '+process.env.KEY };
for (let i=0; i<20; ++i) {
  const response = await fetch(url, {headers,redirect:'error',signal:AbortSignal.timeout(2000)}).catch(()=>null);
  if (response?.ok) {
    assert.deepEqual(await response.json(), []);
    process.exit(0);
  }
  await new Promise(resolve=>setTimeout(resolve,500));
}
throw new Error('verified local PostgREST schema not ready');
JS
(cd "$ROOT" && env -i HOME="$ROOT/home" PATH="$PATH" OCW_CONFORMANCE_STORAGE=supabase \
  OCW_TASKS_SUPABASE_URL="$API_URL" OCW_TASKS_SUPABASE_SERVICE_ROLE_KEY="$KEY" \
  node test/ocw-task-service-conformance.mjs) >"$ROOT/supabase.log"
unset KEY DB_URL API_URL
grep -Fx '=== TaskService v1 conformance (builtin/supabase) ===' "$ROOT/supabase.log"
grep -Fx '=== ИТОГО: 23 пройдено, 0 ошибок ===' "$ROOT/supabase.log"
printf '%s  %s\n' eec383b619f8f9b2f93acb7d324d0640208d7425409cb15dff058d5d9476dc6e "$ROOT/supabase.log" | sha256sum --status -c
check_main
# Publish only fixed summaries and hashes, not all process output. Private logs are discarded.
{
  printf 'runner=isolated GitHub-hosted Ubuntu\\nmode=independent local real Supabase/PostgREST through Docker\\n'
  printf 'historical_harness=%s\nserver=%s\ncli=%s\ncli_asset_sha256=%s\n' "$PLANS_SHA" "$SERVER_SHA" "$CLI_VERSION" "$CLI_SHA"
  printf 'node=%s\n' "$(node --version)"
  cat "$ROOT/postgrest-image.txt"
  (cd "$ROOT" && sha256sum sqlite.log supabase.log)
  printf 'sqlite=23/23\nsupabase=23/23\nproduction_touched=false\nhosted_supabase_touched=false\n'
} >"$TOP/evidence-965/verdict.txt"
