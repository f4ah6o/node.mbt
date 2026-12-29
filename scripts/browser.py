"""Build the browser host from the very same MoonBit JS and CommonJS adapters."""
from pathlib import Path

root = Path(__file__).resolve().parent.parent
wrapper = (root / "lib/browser.js").read_text()
shared = ["globalThis.__nodeMbt = R;", (root / "build/runtime.js").read_text(),
          "delete globalThis.__nodeMbt;"]
for name in ("buffer", "events", "path", "data_url", "browser_fs", "options", "hooks", "modules/helpers", "loader"):
    shared.extend(["(function(R,H){", (root / f"lib/{name}.js").read_text(), "})(R,H);"])
marker = "/* SHARED_RUNTIME */"
assert wrapper.count(marker) == 1
(root / "build/node-mbt.browser.js").write_text(wrapper.replace(marker, "\n".join(shared)))
