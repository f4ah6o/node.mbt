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

## HTTP/2 streams, sessions and compatibility API

The HTTP/2 suite uses the same guest controls and comparison logic.
It covers the compatibility API, ordered headers, informational responses,
trailers, flow control, server push, rejection handling, PING callbacks,
stream ID exhaustion, resets and session teardown. Its separate manifest is `tests/http2/upstream-isolated.json`. Prepare a new
tree on the build machine.

```sh
python3 tests/http/run_isolated.py --suite http2 \
  --prepare .deps/node-v26.15.0.tar.xz --tree /tmp/http2-tests
```

Copy the HTTP/2 tree and manifest alongside the same runners and executables
as above. In the unprivileged guest, run the following command. These tests
use cleartext HTTP/2 over loopback and require no TLS credentials.

```sh
python3 -B tests/http/run_isolated.py --suite http2 --tree /tmp/http2-tests \
  --node /usr/bin/node --runtime dist/node-mbt --out /tmp/http2-results.json
```

## Stream tests that open local servers

Several Node stream tests use an ephemeral port without an explicit bind
address. Run these programs in the same loopback-only guest. Prepare the
sources in a fresh directory on the build machine.

```sh
python3 tests/http/run_isolated.py --suite stream \
  --prepare .deps/node-v26.15.0.tar.xz --tree /tmp/stream-tests
```

Include `tests/stream/upstream-isolated.json`, the two runners, the prepared
tree, and the same binaries in the guest. As the unprivileged guest user, run

```sh
python3 -B tests/http/run_isolated.py --suite stream --tree /tmp/stream-tests \
  --node /usr/bin/node --runtime dist/node-mbt --out /tmp/stream-results.json
```

Keep this result separate from the standard selection and from the HTTP
and HTTP/2 manifests.
