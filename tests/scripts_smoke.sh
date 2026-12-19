#!/usr/bin/env bash
# Smoke tests run the same executable a user invokes, with only dummy values.
set -eu
cd "$(dirname "$0")/.."
results=$(mktemp -d /tmp/node-mbt-tests.XXXXXXXX)
echo "Test evidence in $results"
python3 tests/engine.py --out "$results/engine.json"
