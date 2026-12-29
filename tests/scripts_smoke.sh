#!/usr/bin/env bash
# Run local smoke tests only, using fixed fixtures and the installed CLI.
set -euo pipefail
cd "$(dirname "$0")/.."
run_suites() {
results=$(mktemp -d /tmp/node-mbt-tests.XXXXXXXX)
echo "Test evidence in $results"
node26=
for candidate in "${NODE26:-}" "$(dirname "$(command -v npm || echo /dev/null)")/node" "$(command -v node || true)"; do
  if test -x "$candidate" && test "$(env -i "$candidate" --version)" = v26.15.0; then
    node26=$candidate
    break
  fi
done
if test -z "$node26"; then
  echo "Set NODE26 to the Node v26.15.0 executable." >&2
  exit 2
fi
status=0
fs_packages() {
  local npm_dependencies="$(dirname "$node26")/../lib/node_modules/npm/node_modules"
  local npm_files=()
  if test -f "$npm_dependencies/write-file-atomic/package.json"; then npm_files=(--npm-modules "$npm_dependencies"); fi
  python3 tests/fs/packages.py --extended --tooling --serve "${npm_files[@]}" \
    --node "$node26" --modules tests/apps/node_modules --out "$results/fs-apps.json"
}
if test "${1:-}" = --serve; then
  fs_packages
  exit $?
fi
if test "${1:-}" = --http-tcp; then
  python3 tests/http/run.py --mode tcp --node "$node26" --runtime dist/node-mbt --out "$results/http.json"
  exit $?
fi
if test "${1:-}" = --https; then
  python3 tests/https/run.py --node "$node26" --runtime dist/node-mbt --out "$results/https.json"
  exit $?
fi
if test "${1:-}" = --addon; then
  python3 -B tests/addon/upstream.py --node "$node26" --out "$results/addon-upstream.json"
  exit $?
fi
if test "${1:-}" = --families; then
  python3 tests/net/run.py --node "$node26" --runtime dist/node-mbt --out "$results/net.json" \
    --only family-v4 family-v6 family-after-connect-v4 family-after-connect-v6
  exit $?
fi
if test "${1:-}" = --undici-dns; then
  python3 tests/tls/apps.py --node "$node26" --runtime dist/node-mbt --out "$results/tls-apps.json" --app undici
  exit $?
fi
if test "${1:-}" = --discovery; then
  python3 tests/tls/apps.py --node "$node26" --runtime dist/node-mbt --out "$results/tls-apps.json" --app discovery
  exit $?
fi
if test "${1:-}" = --network-hooks; then
  python3 tests/net/run.py --node "$node26" --runtime dist/node-mbt --out "$results/net.json" \
    --only async-offline async-tcp async-udp || status=1
  python3 tests/tls/run.py --node "$node26" --runtime dist/node-mbt --out "$results/tls.json" \
    --only async-12 async-13 || status=1
  exit "$status"
fi
if test "${1:-}" = --network; then
  python3 tests/net/run.py --node "$node26" --runtime dist/node-mbt --out "$results/net.json" || status=1
  python3 tests/tls/run.py --node "$node26" --runtime dist/node-mbt --out "$results/tls.json" || status=1
  exit "$status"
fi
browser_tests() {
  local browser_options=()
  if test -d tests/apps/node_modules; then browser_options=(--modules tests/apps/node_modules); fi
  python3 tests/browser/run.py --node "$node26" --out "$results/browser.json" "${browser_options[@]}"
}
if test "${1:-}" = --browser; then
  browser_tests
  exit $?
fi
if test "${1:-}" = --process; then
  python3 tests/compare.py --node "$node26" --out "$results/process.json" child ipc signals cluster resources
  exit $?
fi
if test "${1:-}" = --interop; then
  python3 tests/loader/interop.py --node "$node26" --out "$results/interop.json"
  exit $?
fi
if test "${1:-}" = --mqtt; then
  python3 tests/tls/apps.py --node "$node26" --runtime dist/node-mbt \
    --out "$results/tls-apps.json" --app mqtt
  exit $?
fi
if test "${1:-}" = --tls-framework-client; then
  python3 tests/tls/apps.py --node "$node26" --runtime dist/node-mbt \
    --out "$results/tls-apps.json" --mode client --app framework --repeat 5
  exit $?
fi
if test "${1:-}" = --tls-onread; then
  python3 tests/tls/run.py --node "$node26" --runtime dist/node-mbt --out "$results/tls.json" \
    --only onread-static onread-explicit onread-dynamic onread-burst
  exit $?
fi
if test "${1:-}" = --grpc; then
  python3 tests/http2/grpc.py --node "$node26" --modules "${2:-tests/apps/node_modules}" --out "$results/grpc.json"
  exit $?
fi
if test "${1:-}" = --multiplex-immediate; then
  python3 tests/http/clients.py --node "$node26" --out "$results/http-clients.json" --app undici-multiplex --immediate-trailers
  exit $?
fi
if test "${1:-}" = --multiplex; then
  python3 tests/http/clients.py --node "$node26" --out "$results/http-clients.json" --app undici-multiplex
  exit $?
fi
if test "${1:-}" = --http-clients; then
  python3 tests/http/clients.py --node "$node26" --out "$results/http-clients.json"
  exit $?
fi
if test "${1:-}" = --web; then
  python3 tests/web/run.py --node "$node26" --runtime dist/node-mbt --out "$results/web.json"
  exit $?
fi
if test "${1:-}" = --emoon-apps; then
  work=${EMOON_WORK:-../phase-artifacts/work/path}
  appdir=${EMOON_APP_TESTS:-../phase-artifacts/work/path/apps-extra/tests}
  groups=()
  for name in express ws hono fastify socketio axios undici node-fetch react graphql; do
    groups+=(--app-group "$name")
  done
  python3 "$appdir/integration/nodecute.py" --work "$work" --node "$node26" \
    --output "$results/emoon-apps" --modules "$appdir/apps/node_modules" --step apps "${groups[@]}"
  exit $?
fi
if test "${1:-}" = --emoon-vm; then
  python3 tests/integration/standalone.py --work "${EMOON_WORK:-../phase-artifacts/work/path}" \
    --node "$node26" --runtime dist/node-mbt --output "$results/emoon-vm"
  exit $?
fi
if test "${1:-}" = --dsh-standalone; then
  python3 tests/integration/loopback.py --work "${EMOON_WORK:-../phase-artifacts/work/path}" \
    --node "$node26" --out "$results/dsh" --standalone-only dist/node-mbt --dsh-ready
  exit $?
fi
if test "${1:-}" = --emoon || test "${1:-}" = --emoon-ready; then
  emoon_variant=()
  if test -n "${2:-}"; then emoon_variant=(--variant "$2"); fi
  modes=(--headless --dsh-ready)
  if test "$1" = --emoon-ready; then modes=(--dsh-ready-only); fi
  python3 tests/integration/loopback.py --work "${EMOON_WORK:-../phase-artifacts/work/path}" \
    --node "$node26" --out "$results/emoon" "${modes[@]}" "${emoon_variant[@]}"
  exit $?
fi
if test "${1:-}" = --upstream; then
  shift
  options=()
  while test "$#" -gt 0; do
    case "$1" in
      --group|--case) options+=("$1" "$2"); shift 2;;
      *) echo 'Expected --group or --case.' >&2; exit 2;;
    esac
  done
  python3 tests/upstream/run.py --node "$node26" --out "$results/upstream.json" "${options[@]}"
  exit $?
fi
if test "${1:-}" = --app-select; then
  shift
  for name in "$@"; do
    case "$name" in
      graphql|node-fetch|rollup|mocha|protobuf|kysely|undici|axios|router|hydrate) ;;
      *) echo 'Expected a reviewed application group.' >&2; exit 2;;
    esac
  done
  python3 tests/apps/run.py --node "$node26" --runtime dist/node-mbt --out "$results/apps.json" "$@"
  exit $?
fi
if test "${1:-}" = --uploads; then
  python3 tests/tls/apps.py --node "$node26" --runtime dist/node-mbt \
    --out "$results/tls-apps.json" --app upload
  exit $?
fi
if test "${1:-}" = --apps; then
  python3 tests/apps/run.py --node "$node26" --runtime dist/node-mbt --out "$results/apps.json" || status=1
  python3 tests/tls/apps.py --node "$node26" --runtime dist/node-mbt --out "$results/tls-apps.json" || status=1
  exit "$status"
fi
if test "${1:-}" = --core; then
  python3 tests/engine.py --out "$results/engine.json" || status=1
  python3 tests/compare.py --node "$node26" --out "$results/compare.json" || status=1
  if test -f tests/cli/run.py; then
    python3 tests/cli/run.py --node "$node26" --out "$results/cli.json" || status=1
  fi
  exit "$status"
fi
modules=()
if test -d tests/apps/node_modules; then modules=(--modules tests/apps/node_modules); fi
if test -f build/node-mbt.browser.js; then
  browser_tests || status=1
fi
python3 tests/engine.py --out "$results/engine.json" || status=1
python3 tests/compare.py --node "$node26" --out "$results/compare.json" || status=1
python3 tests/cli/run.py --node "$node26" --out "$results/cli.json" || status=1
python3 tests/cli/interactive.py --node "$node26" --out "$results/interactive.json" || status=1
python3 tests/loader/interop.py --node "$node26" --out "$results/interop.json" || status=1
dsh_options=()
if test -n "${DSH_ROOT:-}"; then dsh_options=(--dsh "$DSH_ROOT"); fi
python3 tests/loader/dsh_compat.py --runtime dist/node-mbt --node "$node26" "${dsh_options[@]}" --out "$results/dsh-compat.json" || status=1
python3 tests/path/run.py --node "$node26" --runtime dist/node-mbt --output "$results/path.json" || status=1
python3 tests/utilities/run.py --node "$node26" --runtime dist/node-mbt --ipc --out "$results/utilities.json" || status=1
for suite in buffer diagnostics; do
  python3 "tests/$suite/run.py" --node "$node26" --runtime dist/node-mbt --out "$results/$suite.json" || status=1
done
python3 tests/fs/run.py --node "$node26" --runtime dist/node-mbt --out "$results/fs.json" || status=1
python3 tests/apps/run.py --node "$node26" --runtime dist/node-mbt --out "$results/semver.json" semver || status=1
python3 tests/net/run.py --node "$node26" --runtime dist/node-mbt --out "$results/net.json" || status=1
python3 tests/tls/run.py --node "$node26" --runtime dist/node-mbt --out "$results/tls.json" || status=1
python3 tests/http/run.py --node "$node26" --runtime dist/node-mbt --out "$results/http.json" || status=1
python3 tests/web/run.py --node "$node26" --runtime dist/node-mbt --out "$results/web.json" || status=1
python3 tests/stream/run.py --node "$node26" --suite stream --suite async_hooks --suite readline \
  --suite console --suite repl --suite domain --out "$results/stream.json" || status=1
python3 tests/apps/npm_offline.py --node "$node26" --out "$results/npm.json" || status=1
python3 tests/cli/npm_prompt.py --node "$node26" --runtime dist/node-mbt --out "$results/npm-prompt.json" || status=1
python3 tests/stream/packages.py --node "$node26" --out "$results/stream-apps.json" || status=1
python3 tests/worker/run.py --node "$node26" --runtime dist/node-mbt --out "$results/worker.json" || status=1
python3 tests/http2/run.py "${modules[@]}" --node "$node26" --runtime dist/node-mbt --out "$results/http2.json" || status=1
python3 tests/https/run.py --node "$node26" --runtime dist/node-mbt --out "$results/https.json" || status=1
wasm_options=()
if test -d tests/apps/node_modules/@swc/wasm; then wasm_options=(--swc); fi
addon_options=()
if test -d tests/addon/packages/node_modules; then addon_options=(--modules tests/addon/packages/node_modules); fi
python3 -B tests/addon/run.py --node "$node26" --out "$results/addon.json" "${addon_options[@]}" || status=1
python3 -B tests/addon/upstream.py --node "$node26" --out "$results/addon-upstream.json" || status=1
python3 tests/wasm/run.py "${modules[@]}" "${wasm_options[@]}" --node "$node26" --out "$results/wasm.json" || status=1
python3 tests/zlib/zip_interop.py --node "$node26" --runtime dist/node-mbt --out "$results/zip-interop.json" || status=1
python3 tests/zlib/run.py --node "$node26" --runtime dist/node-mbt --out "$results/zlib.json" || status=1
if test -d tests/apps/node_modules; then
  python3 tests/apps/program_name.py --node "$node26" --out "$results/program-name.json" || status=1
  python3 tests/serialization/webpack_cache.py --node "$node26" --hash default --out "$results/webpack-cache.json" || status=1
  python3 tests/http2/grpc.py --node "$node26" --out "$results/grpc.json" || status=1
  python3 -B tests/serialization/run.py --node "$node26" --out "$results/serialization.json" || status=1
  python3 tests/http/clients.py --node "$node26" --out "$results/http-clients.json" || status=1
  python3 tests/http/cache.py --node "$node26" --out "$results/http-cache.json" || status=1
  python3 tests/apps/run.py --node "$node26" --runtime dist/node-mbt --out "$results/apps.json" || status=1
  fs_packages || status=1
  python3 tests/worker/apps.py --node "$node26" --out "$results/worker-apps.json" || status=1
  if test -f tests/tls/apps.py; then
    python3 tests/tls/apps.py --node "$node26" --runtime dist/node-mbt --out "$results/tls-apps.json" || status=1
  fi
fi
RUST_LOG=warn python3 scripts/audit.py --out "$results/audit" || status=1
semver="$(dirname "$node26")/../lib/node_modules/npm/node_modules/semver/bin/semver.js"
if test -f "$semver"; then
  python3 tests/isolation/run.py --node "$node26" --out "$results/isolation.json" || status=1
  RUST_LOG=warn python3 scripts/audit.py --out "$results/semver-audit" "$semver" -r "^1.0.0" 2.0.0 1.4.0 1.0.0 || status=1
fi
exit "$status"
}
run_suites "$@"
