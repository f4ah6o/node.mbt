"""Assemble runtime adapters. No user code or npm sources are consumed here."""
from pathlib import Path
import sys

parts = ["""(function(H){
'use strict';
const R = {host: H, builtins: Object.create(null), readText: H.readText,
  unsupported(api) {
    const error = new Error(api + ' is not implemented in node.mbt');
    error.code = 'ERR_NOT_IMPLEMENTED';
    throw error;
  }
};
globalThis.__nodeMbt = R;""", Path("lib/engine.js").read_text(), Path("build/runtime.js").read_text(),
         "delete globalThis.__nodeMbt;"]
for name in sys.argv[1:]:
    parts += ["(function(R, H){", Path(name).read_text(), "})(R, H);"]
parts.append("""for (const key of ['process', 'console', 'DOMException', 'EventTarget', 'Event',
    'CustomEvent', 'AbortSignal', 'AbortController']) {
  if (Object.hasOwn(globalThis, key)) Object.defineProperty(globalThis, key, {enumerable:false});
}
return R;
})""")
Path("build/bootstrap.js").write_text("\n".join(parts) + "\n")
