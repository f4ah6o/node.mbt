"""Compare worker/channel scripts in fresh directories using the two real CLIs."""
import argparse
from collections import Counter
import json
from pathlib import Path
import shutil
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE.parent))
from compare import compare_case, digest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", type=Path, default=shutil.which("node"))
    parser.add_argument("--runtime", type=Path, default=ROOT / "dist/node-mbt")
    parser.add_argument("--out", type=Path)
    opts = parser.parse_args()
    if not opts.node or not opts.node.is_file() or not opts.runtime.is_file():
        parser.error("set --node to Node v26.15.0 and --runtime to the standalone binary")
    node, runtime = opts.node.resolve(), opts.runtime.resolve()
    if node.samefile(runtime):
        parser.error("reference and candidate must be distinct executables")
    before = digest(runtime)
    version = subprocess.check_output([node, "--version"], text=True, env={}).strip()
    if version != "v26.15.0":
        parser.error("expected v26.15.0 reference")
    config = {
        'gc': {'__flags__': ['--expose-gc']},
        'vm-module-entry': {'__flags__': ['--experimental-vm-modules', '--no-warnings']},
        'vm-module-gc': {'__flags__': ['--experimental-vm-modules', '--no-warnings', '--expose-gc']},
        'vm-module-graph': {'__flags__': ['--experimental-vm-modules', '--no-warnings']},
        'vm-module-lifecycle': {'__flags__': ['--experimental-vm-modules', '--no-warnings']},
        'vm-module-loader': {'__flags__': ['--experimental-vm-modules', '--no-warnings']},
        'vm-module-phase': {'__flags__': ['--experimental-vm-modules', '--no-warnings']},
        'realm-close-gc': {'__flags__': ['--expose-gc']},
        'signal-gc': {'__flags__': ['--expose-gc']},
        'util-aborted-gc': {'__flags__': ['--expose-gc']},
        'event-internals': {'__flags__': ['--expose-internals']},
        'navigator-internal': {'__flags__': ['--expose-internals']},
        'navigator-flags': {'__flags__': ['--no-experimental-global-navigator'],
                            '__node_options__': '--experimental-global-navigator'},
        'worker-environment-data': {'__flags__': ['--expose-internals']},
        'title-transfer': {'__flags__': ['--expose-internals', '--title=main-fixture'],
                           '__node_options__': '--title=env-fixture'},
        'stack-options': {'__flags__': ['--expose-internals'], '__node_options__': '--stack-trace-limit=6',
                          '__timeout__': 30},
        'trace-exit': {'__timeout__': 30},
        'module-tracing': {'__timeout__': 30},
        'package-map': {'__timeout__': 30},
        'import-text': {'__timeout__': 30},
        'web-worker-flags': {'__flags__': ['--experimental-web-worker']},
        'web-worker-entry': {'__flags__': ['--experimental-web-worker']},
        'web-worker-message': {'__flags__': ['--experimental-web-worker']},
        'web-worker-lifecycle': {'__flags__': ['--experimental-web-worker']},
        'web-worker-conditions': {'__flags__': ['--experimental-web-worker']},
        'cli-options': {'__flags__': ['--expose-internals', '--expose-gc', '--no-warnings',
                                     '--no-experimental-detect-module', '--conditions=alpha', '-C', 'beta']},
        'process-options': {'__flags__': ['--zero-fill-buffers'], '__timeout__': 30},
        'environment-options': {'__node_options__': '--enable-source-maps --no-strip-types',
                                '__timeout__': 30},
        'execargv': {'__timeout__': 30},
        'worker-buffer': {'__timeout__': 30},
    }
    results = [
        compare_case("worker/" + path.stem, {
            path.name: path.read_text(),
            **config.get(path.stem, {}),
        }, node, runtime)
        for path in sorted((HERE / "cases").glob("*.[cm]js"))
    ]
    summary = Counter(item["status"] for item in results)
    print(dict(summary))
    unchanged = digest(runtime) == before
    if opts.out:
        opts.out.parent.mkdir(parents=True, exist_ok=True)
        opts.out.write_text(json.dumps({
            "reference": version, "runtime_sha256": before, "runtime_unchanged": unchanged,
            "summary": summary, "tests": results,
        }, ensure_ascii=False, indent=2) + "\n")
    return int(not unchanged or summary["PASS"] != len(results))


if __name__ == "__main__":
    raise SystemExit(main())
