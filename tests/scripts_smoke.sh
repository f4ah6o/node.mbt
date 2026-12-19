#!/usr/bin/env bash
# Run local smoke tests only, using fixed fixtures and the installed CLI.
set -euo pipefail
cd "$(dirname "$0")/.."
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
python3 tests/engine.py --out "$results/engine.json" || status=1
python3 tests/compare.py --node "$node26" --out "$results/compare.json" || status=1
python3 tests/fs/run.py --node "$node26" --runtime dist/node-mbt --out "$results/fs.json" || status=1
python3 tests/apps/run.py --node "$node26" --runtime dist/node-mbt --out "$results/semver.json" semver || status=1
python3 tests/net/run.py --node "$node26" --runtime dist/node-mbt --out "$results/net.json" || status=1
python3 tests/tls/run.py --node "$node26" --runtime dist/node-mbt --out "$results/tls.json" || status=1
python3 tests/http/run.py --node "$node26" --runtime dist/node-mbt --out "$results/http.json" || status=1
python3 tests/web/run.py --node "$node26" --runtime dist/node-mbt --out "$results/web.json" || status=1
python3 tests/stream/run.py --node "$node26" --suite stream --suite async_hooks --suite readline --out "$results/stream.json" || status=1
python3 tests/worker/run.py --node "$node26" --runtime dist/node-mbt --out "$results/worker.json" || status=1
python3 tests/http2/run.py --node "$node26" --runtime dist/node-mbt --out "$results/http2.json" || status=1
python3 tests/https/run.py --node "$node26" --runtime dist/node-mbt --out "$results/https.json" || status=1
python3 tests/zlib/run.py --node "$node26" --runtime dist/node-mbt --out "$results/zlib.json" || status=1
if test -d tests/apps/node_modules; then
  python3 tests/apps/run.py --node "$node26" --runtime dist/node-mbt --out "$results/apps.json" || status=1
fi
RUST_LOG=warn python3 scripts/audit.py --out "$results/audit" || status=1
semver="$(dirname "$node26")/../lib/node_modules/npm/node_modules/semver/bin/semver.js"
if test -f "$semver"; then
  RUST_LOG=warn python3 scripts/audit.py --out "$results/semver-audit" "$semver" -r "^1.0.0" 2.0.0 1.4.0 1.0.0 || status=1
fi
exit "$status"
