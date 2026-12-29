"""Assemble runtime adapters. No user code or npm sources are consumed here."""
import argparse
import json
from pathlib import Path


def disabled_stub_js(profile: str, disabled: list[str]) -> str:
    if not disabled:
        return ""
    lines = ["(function(R){"]
    for mod in disabled:
        msg = f"node:{mod} is not included in profile {profile!r}"
        code = "ERR_WEBASSEMBLY_NOT_SUPPORTED" if mod in ("wasm", "typescript") else "ERR_NOT_IMPLEMENTED"
        lines.append(
            f"  Object.defineProperty(R.builtins, {json.dumps(mod)}, {{"
            f" configurable: true, enumerable: true, get() {{"
            f" const e = new Error({json.dumps(msg)}); e.code = {json.dumps(code)}; throw e;"
            f" }} }});"
        )
    if "wasm" in disabled:
        lines.append(
            "  Object.defineProperty(globalThis, 'WebAssembly', {"
            " configurable: true, enumerable: false, get() {"
            f" const e = new Error('WebAssembly is not included in profile ' + {json.dumps(profile)});"
            " e.code = 'ERR_WEBASSEMBLY_NOT_SUPPORTED'; throw e;"
            " } });"
        )
    lines.append("})(R);")
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", default="full")
    parser.add_argument("--disable", action="append", default=[])
    parser.add_argument("--out", type=Path, default=Path("build/bootstrap.js"))
    parser.add_argument("files", nargs="+")
    args = parser.parse_args()

    parts = [f"""(function(H){{
'use strict';
// Keep adapters bound to the host process, even when a global script
// or REPL entry declares a lexical variable with the same name.
let process;
const R = {{host: H, profile: {json.dumps(args.profile)}, builtins: Object.create(null), readText: H.readText,
  unsupported(api) {{
    const error = new Error(api + ' is not implemented in node.mbt');
    error.code = 'ERR_NOT_IMPLEMENTED';
    throw error;
  }}
}};
globalThis.__nodeMbt = R;""", Path("lib/engine.js").read_text(), Path("build/runtime.js").read_text(),
             "delete globalThis.__nodeMbt;"]
    # Keep real adapter coordinates for stack traces in bundled/bytecode
    # builds. Only line ranges and paths relative to lib/ enter the image.
    sources = []
    offset = sum(part.count("\n") + 1 for part in parts)
    for name in args.files:
        path = Path(name)
        body = path.read_text()
        first = offset + 2
        label = path.relative_to("lib").with_suffix("").as_posix()
        sources.append([first, first + body.count("\n"), label])
        parts += ["(function(R, H){", body, "})(R, H);"]
        if label == "process":
            parts[-1] += " process = R.builtins.process;"
        offset += body.count("\n") + 3
    parts.append("R.bootstrapSources = " + json.dumps(sources, separators=(",", ":")) + ";")
    stub = disabled_stub_js(args.profile, args.disable)
    if stub:
        parts.append(stub)
    parts.append("""for (const key of ['process', 'console', 'DOMException', 'EventTarget', 'Event',
    'CustomEvent', 'AbortSignal', 'AbortController']) {
  if (Object.hasOwn(globalThis, key)) Object.defineProperty(globalThis, key, {enumerable:false});
}
return R;
})""")
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text("\n".join(parts) + "\n")


if __name__ == "__main__":
    main()
