# Additional HTTP tests in a loopback-only guest

Some original Node tests call `listen(0)` without a host. The supplemental
selection in `upstream-isolated.json` is separate from the standard selection
so these servers never need to be exposed on a normal host. The runner uses
the same source archive checks, test programs, environment, per-process
comparison, and diagnostics as `tests/upstream/run.py`.

Stage the test files on the build machine. The destination must be new.

```sh
python3 tests/http/run_isolated.py \
  --prepare .deps/node-v26.15.0.tar.xz --tree /tmp/http-tests
```

Copy that tree, the two HTTP runner files (`run_isolated.py` and
`upstream-isolated.json`), `tests/upstream/run.py`, the official Node.js
v26.15.0 Linux x64 executable and the built `dist/node-mbt` into a disposable
Linux x86-64 image. Preserve the repository layout for the runners and include
Python 3 and all runtime libraries. Boot without an external network interface,
shared host directories or host credentials. Bring up IPv4 loopback and map
localhost to 127.0.0.1. Run from the project directory with an unprivileged
account and a writable temporary directory.

```sh
python3 -B tests/http/run_isolated.py --tree /tmp/http-tests \
  --node /usr/bin/node --runtime dist/node-mbt --out /tmp/http-results.json
```

Each program runs once per executable. The runner verifies the source files,
test helpers and reference binary, and refuses to run as root or if another
network interface exists. The exit status is nonzero for any result other than
PASS, including failed reference runs. To investigate a single program, add
`--case test-http-response-cork.js` and use a different output file. Keep
the first run and any retries separate.
