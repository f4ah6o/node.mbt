#!/usr/bin/env python3
"""Build a nodecute lib/path.js replacement from the standalone path sources."""

import argparse
import pathlib
import subprocess
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[2]


def render(compiled):
    # Keep the installation slot local. A builtin can be initialized before
    # process.cwd() exists, and must not leave writable hooks on the guest.
    notice = (ROOT / 'src/path/NOTICE').read_text()
    adapter = (ROOT / 'lib/path.js').read_text()
    return f"""'use strict';
/*
{notice}*/
const state = {{ builtins: Object.create(null) }};
(function (globalThis, exports) {{
{compiled}
exports.install();
}})({{ __nodeMbt: state }}, {{}});
(function (R, H) {{
{adapter}
}})(state, {{ cwd: () => process.cwd() }});
module.exports = state.builtins.path;
"""


def build(output, target):
    subprocess.run(['moon', 'build', '--target', 'js', '--release', 'src/path',
                    '--target-dir', str(target.resolve())], cwd=ROOT, check=True)
    code = (target / 'js/release/build/path/path.js').read_text()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(render(code))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=pathlib.Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='node-mbt-path-') as target:
        build(args.output, pathlib.Path(target))


if __name__ == '__main__':
    main()
