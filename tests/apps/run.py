#!/usr/bin/env python3
"""Run the same original package entry points on Node v26.15.0 and node-mbt."""

import argparse
import base64
import hashlib
import http.client
import json
import os
import re
import select
import shutil
import subprocess
import tempfile
import time
import zipfile
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

HERE = Path(__file__).resolve().parent
FIXTURES = HERE / "fixtures"
NODE = "v26.15.0"
COMMIT = "d818f1a89471e73fe9d139b743784b7a9d24224c"
SEMVER_TREE = "c81e85cf5638aa9c4eafc7b5f2afddfd26b65d44970b0ca5a237fb313410dbab"
GROUPS = ("semver", "commander", "yaml", "tsc", "express", "ws", "hono", "prettier",
          "acorn", "marked", "eslint", "webpack", "fastify", "babel", "socketio", "axios",
          "terser", "postcss", "asar", "undici", "node-fetch", "react", "vue", "svelte", "protobuf",
          "rollup", "mocha", "jiti", "vfs", "vfs-real", "vfs-dir", "vfs-zip", "vfs-archive", "linked", "bindings", "mapped", "sources", "kysely", "graphql", "hydrate", "router")
BUILD_GROUPS = ("tsc", "webpack", "babel", "terser", "postcss", "asar", "vue", "svelte", "protobuf",
                "rollup", "kysely", "hydrate")
BINDINGS = {
    "react": ("react", "react-dom", "react-dom/server"),
    "vue": ("@vue/compiler-sfc", "@vue/server-renderer"),
    "grpc": ("@grpc/grpc-js", "@grpc/proto-loader"),
    "tools": ("acorn", "postcss", "yaml", "commander"),
    "compile": ("eslint", "@babel/core"),
    "servers": ("fastify", "express"),
}
ENV = {"PATH": "", "LANG": "C.UTF-8", "TZ": "UTC", "NODE_DISABLE_COMPILE_CACHE": "1"}
LISTEN = re.compile(rb"^LISTEN ([0-9]+)\n")
TS_FLAGS = ("--pretty", "false", "--target", "ES2020", "--module", "nodenext",
            "--skipLibCheck", "--outDir", "out", "--noEmitOnError")
DOC = "base: &base\n  count: 7\nbox:\n  <<: *base\n  tags: [one, 二]\n"


@dataclass(frozen=True)
class Case:
    group: str
    name: str
    args: tuple
    exit_code: int = 0
    stdin: str = ""
    files: tuple = ()
    emitted: str = ""
    server: str = ""
    verify: tuple = ()
    client: tuple = ()
    client_flags: tuple = ()
    client_under_test: bool = False
    stop_http: bool = False
    steps: tuple = ()


def cases(semver, modules):
    cli = str(semver / "bin/semver.js")
    for name, code, argv in [
        ("range", 0, ("-r", "^1.0.0", "2.0.0", "1.4.0", "1.0.0")),
        ("no-match", 1, ("-r", "^3.0.0", "2.0.0")),
        ("help", 0, ("--help",)),
        ("invalid", 1, ("not.a.version", "1", "1..2")),
        ("prerelease", 0, ("-p", "-r", "~2.4.0", "2.4.3-beta.2", "2.4.1", "2.5.1")),
        ("coerce", 0, ("--coerce", "--rtl", "v5.17.8.3", "release-19")),
        ("increment", 0, ("--inc=prerelease", "--preid", "next", "2.7.8")),
        ("increment-error", 1, ("--inc", "patch", "1.0.0", "2.0.0")),
        ("unknown", 0, ("--unknown", "v6.0.0", "--reverse", "0.0.3", "9.1.2+meta")),
    ]:
        yield Case("semver", name, (cli, *argv), code)

    for name, code, argv in [
        ("labels", 0, ("labels.cjs", "-pu:", "-u", "hello", "café")),
        ("help", 0, ("labels.cjs", "--help")),
        ("missing", 1, ("labels.cjs", "item")),
        ("unknown", 1, ("labels.cjs", "-p", "t:", "--prifix", "tag", "item")),
        ("esm", 0, ("colors.mjs", "--color", "red", "apple")),
        ("esm-choice", 1, ("colors.mjs", "--color", "green", "apple")),
    ]:
        yield Case("commander", name, argv, code, files=(argv[0],))

    yaml = str(modules / "yaml/bin.mjs")
    yield Case("yaml", "document", ("document.cjs", DOC, "試験"), files=("document.cjs",))
    yield Case("yaml", "json", (yaml, "-m", "-j", "-1"), stdin=DOC)
    yield Case("yaml", "validate", (yaml, "valid"), stdin="items: [a, b]\n")
    yield Case("yaml", "lexer", (yaml, "lex", "--json"), stdin="a: 42\nb: hi\n")
    yield Case("yaml", "visit", (yaml, "-j", "--visit", "visit.mjs"),
               stdin="a: [3, 7]\n", files=("visit.mjs",))
    yield Case("yaml", "empty", (yaml, "--single"), 3)
    yield Case("yaml", "unknown", (yaml, "unknown"), 2)

    tsc = str(modules / "typescript/bin/tsc")
    yield Case("tsc", "version", (tsc, "--version"))
    yield Case("tsc", "compile", (tsc, *TS_FLAGS, "good.ts"),
               files=("good.ts",), emitted="out/good.js")
    yield Case("tsc", "type-error", (tsc, *TS_FLAGS, "bad.ts"), 1, files=("bad.ts",))
    yield Case("tsc", "project", (tsc, "--pretty", "false", "-p", "."),
               files=("tsconfig.json", "lib.ts", "main.ts"), emitted="out/main.js")
    yield Case("tsc", "declarations", (tsc, *TS_FLAGS, "--declaration", "--sourceMap", "lib.ts", "main.ts"),
               files=("lib.ts", "main.ts"), emitted="out/main.js")

    for server in ("express", "ws"):
        yield Case(server, "load", ("load.cjs", server), files=("load.cjs",))
        shared = ("routes.cjs",) if server == "express" else ()
        memory = server + "-memory.cjs"
        yield Case(server, "memory", (memory,), files=(memory, *shared))
        if server == "express":
            files = ("express-wire.cjs", "routes.cjs", "wire.cjs", "duplex.cjs")
            yield Case(server, "wire", ("express-wire.cjs",), files=files)
            yield Case(server, "gzip", ("express-wire.cjs", "gzip"), files=files)
        else:
            yield Case(server, "deflate", ("ws-deflate.cjs",), files=("ws-deflate.cjs",))
        entry = server + ".cjs"
        client = ("ws-client.mjs",) if server == "ws" else ()
        yield Case(server, "tcp", (entry,), files=(entry, *shared, *client), server=server, client=client)
    yield Case("ws", "client-tcp", ("ws.cjs",), files=("ws.cjs", "ws-flow.mjs"),
               server="ws-client", client=("ws-flow.mjs",), client_under_test=True)
    for mode in ("reuse", "reset"):
        yield Case("ws", "client-deflate-" + mode, ("ws-deflate-server.cjs", mode),
                   files=("ws-deflate-server.cjs", "ws-deflate-flow.mjs"), server="ws-" + mode,
                   client=("ws-deflate-flow.mjs",), client_under_test=True)
    for framework in ("express", "fastify"):
        yield Case(framework, "body-errors", ("body-errors.cjs", framework),
                   files=("body-errors.cjs", "duplex.cjs"))

    yield Case("hono", "fetch", ("hono-fetch.mjs",), files=("hono-fetch.mjs", "hono-app.mjs"))
    yield Case("hono", "wire", ("hono-wire.mjs",),
               files=("hono-wire.mjs", "hono-app.mjs", "wire.cjs", "duplex.cjs"))
    yield Case("hono", "tcp", ("hono-server.mjs",),
               files=("hono-server.mjs", "hono-app.mjs"), server="hono")
    transfer = ("hono-transfer.mjs", "hono-transfer-client.mjs")
    yield Case("hono", "transfer", ("hono-transfer-client.mjs",), files=transfer)
    for role in ("server", "client"):
        yield Case("hono", "transfer-" + role, ("hono-transfer-server.mjs",),
                   files=(*transfer, "hono-transfer-server.mjs"), client=("hono-transfer-client.mjs",),
                   server="hono-transfer", client_under_test=role == "client", stop_http=True)

    prettier = str(modules / "prettier/bin/prettier.cjs")
    flags = ("--no-config", "--no-editorconfig", "--parser")
    yield Case("prettier", "version", (prettier, "--version"))
    yield Case("prettier", "js", (prettier, *flags, "babel", "--single-quote"),
               stdin='const data={name:"hello",values:[1,2,3]}')
    yield Case("prettier", "json", (prettier, *flags, "json"), stdin='{"values":[1,2,3]}')
    yield Case("prettier", "bad-parser", (prettier, *flags, "not-a-parser"), 1, stdin="42")
    flags = (prettier, "--config", "prettier.config.mjs", "--no-editorconfig", "--log-level", "silent")
    yield Case("prettier", "write", (*flags, "--write", "format.mjs"),
               files=("prettier.config.mjs", "format.mjs"), emitted="format.mjs",
               verify=(*flags, "--check", "format.mjs"))

    acorn = str(modules / "acorn/bin/acorn")
    flags = ("--ecma2024", "--module", "--compact")
    yield Case("acorn", "module", (acorn, *flags), stdin="export const sum=(a,b=1)=>a+b;\n")
    yield Case("acorn", "tokens", (acorn, *flags, "--tokenize", "--locations"),
               stdin="let 名前 = '日本語';\n")
    yield Case("acorn", "syntax", (acorn, *flags), 1, stdin="const bad = ;\n")

    marked = str(modules / "marked/bin/marked.js")
    config = ("--config", "marked.json")
    markdown = "# 見出し\n\n- [x] hello **world**\n- [ ] finish\n"
    yield Case("marked", "html", (marked, *config), stdin=markdown, files=("marked.json",))
    yield Case("marked", "tokens", (marked, *config, "--tokens"),
               stdin="text *item*\n", files=("marked.json",))
    yield Case("marked", "file", (marked, *config, "--output", "article.html", "article.md"),
               files=("marked.json", "article.md"))

    eslint = str(modules / "eslint/bin/eslint.js")
    flags = ("--no-config-lookup", "--stdin", "--format", "json", "--rule", "no-undef:error")
    yield Case("eslint", "version", (eslint, "--version"))
    yield Case("eslint", "clean", (eslint, *flags), stdin="export const answer = 6 * 7;\n")
    yield Case("eslint", "missing", (eslint, *flags), 1, stdin="export const answer = missing + 2;\n")
    yield Case("eslint", "fix", (eslint, *flags, "--rule", "prefer-const:error", "--fix-dry-run"),
               stdin="let x = 7; export { x };\n")
    flags = (eslint, "--config", "eslint.config.mjs")
    yield Case("eslint", "write", (*flags, "--fix", "format.mjs"),
               files=("eslint.config.mjs", "format.mjs"), emitted="format.mjs",
               verify=(*flags, "--max-warnings", "0", "format.mjs"))

    webpack = str(modules / "webpack/bin/webpack.js")
    webpack_cli = str(modules / "webpack-cli/bin/cli.js")
    page = ("ui/webpack.cjs", "ui/item.json", "ui/save.js", "ui/hydrate.cjs")
    for framework, extra in (
        ("react", ("Product.jsx", "product.css", "react-server.jsx", "react-client.jsx")),
        ("vue", ("Product.vue", "vue-server.js", "vue-client.js")),
    ):
        yield Case("hydrate", framework,
                   (webpack_cli, "--no-color", "--config", "ui/webpack.cjs", "--env", "app=" + framework),
                   files=page + tuple("ui/" + name for name in extra),
                   steps=(("out/server.cjs",), ("ui/hydrate.cjs",)))
    config = ("--config", "webpack.config.cjs", "--no-color")
    shared = ("webpack.config.cjs", "math.cjs", "item.mjs")
    yield Case("webpack", "build", (webpack, *config),
               files=("entry.mjs", *shared), emitted="out/main.cjs")
    yield Case("webpack", "split", (webpack_cli, *config, "--entry-reset", "--entry", "./split.mjs"),
               files=("split.mjs", *shared), emitted="out/main.cjs")
    yield Case("webpack", "missing", (webpack_cli, *config, "--entry-reset", "--entry", "./broken.mjs"),
               1, files=("webpack.config.cjs", "broken.mjs"))
    yield Case("webpack", "production", (webpack_cli, *config, "--mode", "production"),
               files=("entry.mjs", *shared), emitted="out/main.cjs")

    yield Case("fastify", "inject", ("fastify-inject.cjs",),
               files=("fastify-inject.cjs", "fastify-app.cjs"))
    yield Case("fastify", "schema", ("fastify-schema.mjs",),
               files=("fastify-schema.mjs", "fastify-app.cjs"))
    yield Case("fastify", "tracing", ("fastify-tracing.mjs",),
               files=("fastify-tracing.mjs", "fastify-app.cjs"))
    yield Case("fastify", "wire", ("fastify-wire.mjs",),
               files=("fastify-wire.mjs", "fastify-app.cjs", "wire.cjs", "duplex.cjs"))
    yield Case("fastify", "tcp", ("fastify-server.mjs",),
               files=("fastify-server.mjs", "fastify-app.cjs"), server="fastify")

    babel = str(modules / "@babel/cli/bin/babel.js")
    yield Case("babel", "version", (babel, "--version"))
    yield Case("babel", "unknown", (babel, "--unknown-flag"), 1)
    yield Case("babel", "syntax", ("babel-error.mjs",), files=("babel-error.mjs",))
    yield Case("babel", "compile", (babel, "source.mjs", "--config-file", "./babel.config.json",
               "--no-babelrc", "--source-maps", "--out-file", "out/compiled.cjs"),
               files=("source.mjs", "babel.config.json"), emitted="out/compiled.cjs")

    yield Case("socketio", "load", ("load.cjs", "socket.io"), files=("load.cjs",))
    yield Case("socketio", "client-load", ("load.cjs", "socket.io-client"), files=("load.cjs",))
    yield Case("socketio", "polling-wire", ("socket-memory.cjs",),
               files=("socket-memory.cjs", "duplex.cjs"))
    for transport in ("websocket", "polling", "upgrade", "denied"):
        for endpoint in ("server", "client"):
            channel = endpoint + "-" + transport
            client = "socket-denied.cjs" if transport == "denied" else "socket-client.cjs"
            yield Case("socketio", channel, ("socket-server.cjs",),
                       files=("socket-server.cjs", client), server=channel, client=(client, transport),
                       client_under_test=endpoint == "client", stop_http=True)

    for name, entry in (("interceptors", "axios-api.mjs"), ("data", "axios-data.cjs"),
                        ("form", "axios-form.mjs"), ("form-data", "form-data.cjs")):
        yield Case("axios", name, (entry,), files=(entry,))
    for adapter in ("http", "fetch"):
        yield Case("axios", adapter, ("hono-transfer-server.mjs",),
                   files=("hono-transfer-server.mjs", "hono-transfer.mjs", "axios-live.mjs"),
                   client=("axios-live.mjs", adapter), server="hono-transfer",
                   client_under_test=True, stop_http=True)
    terser = str(modules / "terser/bin/terser")
    yield Case("terser", "version", (terser, "--version"))
    yield Case("terser", "unknown", (terser, "--nonexistent"), 1)
    yield Case("terser", "minify", (terser, "product.cjs", "--compress", "--mangle",
               "--output", "out/min.cjs", "--source-map", "url='min.cjs.map'"),
               files=("product.cjs",), emitted="out/min.cjs")
    yield Case("terser", "syntax", ("terser-error.mjs",), files=("syntax.js", "terser-error.mjs"))
    yield Case("terser", "syntax-cli", (terser, "syntax.js", "-c"), 1, files=("syntax.js",))
    postcss = str(modules / "postcss-cli/index.js")
    css_config = ("--config", ".")
    yield Case("postcss", "stdin", (postcss, *css_config, "--no-map"),
               files=("postcss.config.cjs",), stdin=".text { user-select: none }\n")
    yield Case("postcss", "file", (postcss, "panel.css", *css_config, "--map", "--output", "out/panel.css"),
               files=("panel.css", "postcss.config.cjs"))
    yield Case("postcss", "invalid", (postcss, "invalid.css", *css_config, "--no-map"),
               1, files=("invalid.css", "postcss.config.cjs"))
    yield Case("postcss", "bundle", (webpack_cli, "--no-color", "--config", "webpack-css.config.cjs"),
               files=("style-entry.cjs", "panel.css", "postcss.config.cjs", "webpack-css.config.cjs"),
               emitted="out/style.cjs")
    asar = str(modules / "@electron/asar/bin/asar.mjs")
    yield Case("asar", "version", (asar, "--version"))
    yield Case("asar", "missing", (asar, "pack", "desktop"), 1)
    desktop = ("desktop/main.cjs", "desktop/package.json", "desktop/.marker.txt",
               "desktop/assets/count.txt", "desktop/locales/ja.json")
    archive = "out/app.asar"
    for name, flags in (("archive", ()), ("unpacked", ("--exclude-hidden", "--unpack", "**/*.txt"))):
        yield Case("asar", name, (asar, "pack", *flags, "desktop", archive), files=desktop,
                   steps=((asar, "list", "--is-pack", archive),
                          (asar, "extract-file", archive, "locales/ja.json"),
                          (asar, "extract", archive, "out/unpacked")), emitted="out/unpacked/main.cjs")

    for route in ("request", "package-fetch", "fetch", "global", "redirect", "abort", "pending"):
        yield Case("undici", route, ("undici.cjs", route), files=("undici.cjs",))
    for route in ("package", "runtime"):
        yield Case("undici", route + "-eventsource",
                   ("--experimental-eventsource", "--no-warnings", "event-source.cjs", route),
                   files=("event-source.cjs",))
    for route in ("data", "multipart", "files"):
        extra = ("desktop/locales/ja.json", "desktop/assets/count.txt") if route == "files" else ()
        yield Case("node-fetch", route, ("node-fetch.mjs", route), files=("node-fetch.mjs", *extra))

    for mode in ("markup", "pipe", "readable", "suspense", "reject"):
        yield Case("react", mode, ("react.cjs", mode), files=("react.cjs",))
    yield Case("react", "express-wire", ("react-server.cjs", "wire"),
               files=("react-server.cjs", "wire.cjs", "duplex.cjs"))
    yield Case("react", "express-tcp", ("react-server.cjs",),
               files=("react-server.cjs",), server="react")
    router = ("router/application.mjs", "router/server.mjs")
    yield Case("router", "requests", ("router/requests.mjs",),
               files=("router/application.mjs", "router/requests.mjs"))
    yield Case("router", "session", ("router/session.mjs",), files=("router/session.mjs",))
    yield Case("router", "express-wire", ("router/server.mjs", "wire"),
               files=(*router, "wire.cjs", "duplex.cjs"))
    yield Case("router", "express-tcp", ("router/server.mjs",), files=router, server="router")
    for mode in ("string", "node", "web"):
        yield Case("vue", mode, ("vue.mjs", mode), files=("vue.mjs",))
    for framework in ("vue", "svelte"):
        build, start = framework + "-build.mjs", framework + "-start.mjs"
        yield Case(framework, "compile", (build,), files=(build, start, "Counter." + framework),
                   steps=((start,),))
        yield Case(framework, "error", ("sfc-error.mjs", framework), files=("sfc-error.mjs",))

    generator = str(modules / "@grpc/proto-loader/build/bin/proto-loader-gen-types.js")
    inputs = ("segment.proto", "ledger.proto")
    yield Case("protobuf", "help", (generator, "--help"))
    yield Case("protobuf", "missing-output", (generator, "ledger.proto"), 1, files=inputs)
    yield Case("protobuf", "types", (generator, "--longs=String", "--enums=String", "--oneofs",
               "--grpcLib=@grpc/grpc-js", "--outDir=out", "ledger.proto"), files=(*inputs, "ledger.ts"),
               steps=((tsc, "--pretty", "false", "--target", "ES2020", "--module", "nodenext",
                       "--skipLibCheck", "--noEmit", "--strict", "ledger.ts"),))
    for method in ("sync", "async"):
        yield Case("protobuf", method, ("protobuf.cjs", method), files=(*inputs, "protobuf.cjs"))

    rollup = str(modules / "@rollup/wasm-node/dist/bin/rollup")
    yield Case("rollup", "version", (rollup, "--version"))
    split = (rollup, "--silent", "--format", "es", "--dir", "out", "--sourcemap",
             "--entryFileNames", "[name].mjs", "--chunkFileNames", "[name]-[hash].mjs")
    yield Case("rollup", "split", (*split, "rollup/start.mjs"),
               files=("rollup/start.mjs", "rollup/lazy.mjs", "rollup/helpers.mjs"), emitted="out/start.mjs")
    yield Case("rollup", "config", (rollup, "--silent", "--config", "rollup/config.mjs"),
               files=("rollup/config.mjs", "rollup/single.mjs", "rollup/helpers.mjs"), emitted="out/app.cjs")
    yield Case("rollup", "missing", (*split, "rollup/bad.mjs"), 1,
               files=("rollup/bad.mjs", "rollup/helpers.mjs"))

    # Exercise unmodified CLI files and both conditional export branches
    # via the same mount interface, backed by memory or a temporary tree.
    entry = "vfs-installed.mjs"
    for name, arguments, stdin, status in [
        ("yaml", ("yaml", "--single", "--json"), "rows: [200, 二, false]\n", 0),
        ("yaml-usage", ("yaml", "unknown"), "", 2),
        ("parse", ("acorn", "--ecma2024"), "const x = 12 + 4;\n", 0),
        ("syntax", ("acorn", "--ecma2024"), "let = ;", 1),
        ("mixed", ("mixed", "-v", "value?.api ?? 42"), "", 0),
    ]:
        for group, backend in (("vfs", "memory"), ("vfs-real", "real")):
            yield Case(group, name, ("--experimental-vfs", entry, backend, *arguments),
                       status, stdin=stdin, files=(entry,))

        yield Case("vfs-archive", name, ("--experimental-vfs", "--no-warnings", entry,
                   "archive", *arguments), status, stdin=stdin, files=(entry,))

        if arguments[0] != "mixed":
            for group, source in (("vfs-dir", "app tree"), ("vfs-zip", "app bundle")):
                yield Case(group, name, ("--experimental-vfs", "--no-warnings",
                           "--vfs-load=" + source, "--", *arguments[1:]), status, stdin=stdin)

    # The npm-created .bin symlinks must be followed for the entry file
    # while linked imports keep their own names. With a linked workspace
    # directory the main file can also keep its name.
    for name, flags, command, stdin, status in [
        ("yaml", ("--preserve-symlinks",), ("node_modules/.bin/yaml", "--single", "--json"),
         "rows: [200, 二, false]\n", 0),
        ("parse", ("--preserve-symlinks",), ("node_modules/.bin/acorn", "--ecma2024"),
         "const x = 12 + 4;\n", 0),
        ("syntax", ("--preserve-symlinks-main", "--preserve-symlinks"),
         ("node_modules/acorn/bin/acorn", "--ecma2024"), "let = ;", 1),
        ("yaml-usage", ("--preserve-symlinks-main",), ("node_modules/yaml/bin.mjs", "unknown"), "", 2),
        ("tsc", ("--preserve-symlinks",), ("node_modules/.bin/tsc", "--version"), "", 0),
    ]:
        yield Case("linked", name, (*flags, *command), status, stdin=stdin)

    # Exercise both namespace reflection and static imports of the same
    # installed packages. These applications use no network or services.
    for name, packages in BINDINGS.items():
        entry = "bindings/names.mjs"
        yield Case("bindings", name + "-names", (entry, *packages), files=(entry,))
    for name in ("vue", "grpc"):
        entry = f"bindings/{name}.mjs"
        yield Case("bindings", name + "-named-imports", (entry,), files=(entry,))

    # The map describes the symlinked package tree in this trial's cwd.
    # Keep the logical paths so transitive requests stay in the same map.
    for kind in ("mjs", "cjs"):
        entry = f"mapped/app.{kind}"
        mapping = "mapped/packages.json"
        yield Case("mapped", kind, ("--no-warnings", "--preserve-symlinks",
                                     "--experimental-package-map", mapping, entry),
                   files=(entry, mapping))

    # Run the published parsers on UTF-8 data read through the loader.
    yield Case("sources", "content", ("--no-warnings", "--experimental-import-text", "sources/content.mjs"),
               files=("sources/content.mjs",))
    entry = "sources/entry.mjs?config=base%3A%20template%2Findex.mjs%0Acode%3A%20%27%22月と星%22%27#part"
    yield Case("sources", "entry", ("--no-warnings", "--entry-url",
                                    "--experimental-import-meta-resolve", entry, "extra"),
               files=("sources/entry.mjs", "sources/template/render.mjs"))
    yield Case("sources", "virtual", ("--no-warnings", "--experimental-loader", "./sources/loader.mjs",
                                       "sources/virtual.mjs"),
               files=("sources/loader.mjs", "sources/virtual.mjs"))

    jiti = str(modules / "jiti/lib/jiti-cli.mjs")
    register = ("--no-deprecation", "--import", "jiti/register")
    math = "jiti/math.ts"
    script = "jiti/cli.ts"
    yield Case("jiti", "usage", (jiti,), 1)
    yield Case("jiti", "cli", (jiti, script, "--quantity", "6"), files=(script, math))
    yield Case("jiti", "preload-ts", (*register, script, "value"), files=(script, math))
    yield Case("jiti", "register", (*register, "jiti/register.mjs"), files=("jiti/register.mjs", math))
    for name, entry in [("require", "jiti/require.cjs"), ("import", "jiti/import.mjs")]:
        yield Case("jiti", name, (entry,), files=(entry, math))

    mocha = str(modules / "mocha/bin/mocha.js")
    args = (mocha, "--no-config", "--no-package", "--no-color", "--reporter", "tap")
    yield Case("mocha", "version", (mocha, "--version"))
    both = ("unit/example.cjs", "unit/names.mjs")
    yield Case("mocha", "mixed", (*args, *both), files=both)
    yield Case("mocha", "failure", (*args, "unit/fail.cjs"), 1, files=("unit/fail.cjs",))
    yield Case("mocha", "filtered", (*args, "--fail-zero", "--grep", "absent", "unit/example.cjs"),
               1, files=("unit/example.cjs",))
    workers = ("unit/first.cjs", "unit/second.mjs")
    yield Case("mocha", "parallel", (*args, "--parallel", "--jobs", "2", "--timeout", "8000", *workers),
               files=(*workers, "unit/overlap.cjs"))

    query = (tsc, *TS_FLAGS, "--strict", "--types", "node", "--lib", "ES2022")
    yield Case("kysely", "statements", (*query, "queries.mts"),
               files=("queries.mts",), emitted="out/queries.mjs")
    yield Case("kysely", "type-error", (*query, "bad-query.mts"), 1, files=("bad-query.mts",))

    yoga = ("yoga-app.mjs", "yoga-client.mjs", "yoga-upload.mjs")
    for operation in ("queries", "stream", "upload"):
        yield Case("graphql", operation, ("yoga-client.mjs", "memory", operation), files=yoga)
    yield Case("graphql", "wire", ("yoga-wire.mjs",), files=("yoga-app.mjs", "yoga-upload.mjs", "yoga-wire.mjs", "duplex.cjs"))
    for role in ("server", "client"):
        for operation in ("queries", "upload", "subscription"):
            flags = ("--experimental-eventsource", "--no-warnings") if operation == "subscription" else ()
            yield Case("graphql", role + "-" + operation, ("yoga-server.mjs",), server="graphql",
                       files=(*yoga, "yoga-server.mjs"), client=("yoga-client.mjs", operation),
                       client_flags=flags, client_under_test=role == "client", stop_http=True)


def fixture(name):
    if name == "duplex.cjs":
        return HERE.parent / "http" / name
    return FIXTURES / name


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def emitted_text(path):
    # Keep line endings intact when recording compiler output.
    return path.read_bytes().decode("utf-8", "backslashreplace")


def tree_digest(root):
    entries = sorted((p.relative_to(root).as_posix(), sha256(p))
                     for p in root.rglob("*") if p.is_file())
    return hashlib.sha256("".join(f"{digest}  {name}\n" for name, digest in entries).encode()).hexdigest()


def run(cmd, cwd, timeout, stdin="", *, env=ENV):
    start = time.monotonic()
    try:
        proc = subprocess.run(cmd, cwd=cwd, input=stdin.encode(), capture_output=True,
                              env={**env, "TMPDIR": str(cwd)}, timeout=timeout)
        code, out, err = proc.returncode, proc.stdout, proc.stderr
        status = "CRASH" if code < 0 else "EXIT"
    except subprocess.TimeoutExpired as exc:
        code, out, err, status = None, exc.stdout or b"", exc.stderr or b"", "TIMEOUT"
    except OSError as exc:
        code, out, err, status = None, b"", str(exc).encode(), "NOT_RUN"
    return record(cmd, cwd, status, code, out, err, start)


def record(cmd, cwd, status, code, out, err, start):
    return {"command": list(map(str, cmd)), "cwd": str(cwd), "status": status, "exit": code,
            "stdout": out.decode("utf-8", "backslashreplace"),
            "stderr": err.decode("utf-8", "backslashreplace"),
            "elapsed_ms": round((time.monotonic() - start) * 1000)}


def http_exchange(port, timeout, stop_only=False):
    requests = [
        ("GET", "/scale/6?by=7", b""),
        ("POST", "/messages", '{"text":"分割","tags":["a","b","c"]}'.encode()),
        ("GET", "/missing", b""),
        ("GET", "/stop", b""),
    ]
    results = []
    for method, path, data in (requests[-1:] if stop_only else requests):
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
        try:
            connection.putrequest(method, path)
            connection.putheader("Connection", "close")
            if data:
                connection.putheader("Content-Type", "application/json")
                connection.putheader("Content-Length", str(len(data)))
            connection.endheaders()
            if data:
                # The write boundary is within the first multibyte character.
                connection.send(data[:10])
                connection.send(data[10:])
            response = connection.getresponse()
            results.append({"method": method, "path": path, "sent": data.decode(),
                            "status": response.status, "body": response.read().decode(),
                            "type": response.getheader("Content-Type"),
                            "etag": response.getheader("ETag")})
        finally:
            connection.close()
    return results


def run_server(cmd, cwd, timeout, case, client_runtime):
    start = time.monotonic()
    prefix = b""
    effects = {}
    try:
        proc = subprocess.Popen(cmd, cwd=cwd, env={**ENV, "TMPDIR": str(cwd)},
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE)
    except OSError as exc:
        return record(cmd, cwd, "NOT_RUN", None, b"", str(exc).encode(), start)
    status = "EXIT"
    try:
        while b"\n" not in prefix:
            left = max(0.0, start + timeout - time.monotonic())
            if not select.select([proc.stdout], [], [], left)[0]:
                raise TimeoutError("server readiness")
            chunk = os.read(proc.stdout.fileno(), 4096)
            if not chunk:
                break
            prefix += chunk
        match = LISTEN.match(prefix)
        if match:
            port = int(match[1])
            if not case.client:
                effects["requests"] = http_exchange(port, timeout)
            else:
                client = [client_runtime, *case.client_flags, case.client[0], str(port), *case.client[1:]]
                effects["client"] = run(client, cwd, timeout)
                if effects["client"]["exit"] != 0:
                    proc.terminate()
                elif case.stop_http:
                    effects["requests"] = http_exchange(port, timeout, stop_only=True)
        out, err = proc.communicate(timeout=timeout)
    except (TimeoutError, subprocess.TimeoutExpired, OSError, http.client.HTTPException) as exc:
        status = "TIMEOUT" if isinstance(exc, (TimeoutError, subprocess.TimeoutExpired)) else "FAIL"
        effects["driver_error"] = str(exc)
        proc.kill()
        out, err = proc.communicate()
    if status == "EXIT" and proc.returncode < 0:
        status = "CRASH"
    result = record(cmd, cwd, status, proc.returncode, prefix + out, err, start)
    result.update(effects)
    return result


def prepare_vfs_app(case, modules, cwd):
    # Package the actual installed CLI bytes as the entry point. Both
    # runtimes get the same tree or the same time-independent ZIP bytes.
    package, entry = ("yaml", "bin.mjs") if case.name.startswith("yaml") else ("acorn", "bin/acorn")
    root = modules / package
    files = {"package.json": json.dumps({"main": f"node_modules/{package}/{entry}"}).encode()}
    for path in sorted((root, *root.rglob("*"))):
        if path.is_symlink() or not (path.is_dir() or path.is_file()):
            raise ValueError("unexpected package entry")
        if path.is_file():
            files["node_modules/" + path.relative_to(modules).as_posix()] = path.read_bytes()
    if case.group == "vfs-dir":
        for key, data in files.items():
            dest = cwd / "app tree" / key
            dest.parent.mkdir(exist_ok=True, parents=True)
            dest.write_bytes(data)
    else:
        with zipfile.ZipFile(cwd / "app bundle", "w") as archive:
            for key, data in files.items():
                archive.writestr(zipfile.ZipInfo(key), data, compress_type=zipfile.ZIP_DEFLATED)


def execute(case, runtime, opts):
    timeout = opts.timeout * (5 if case.group in BUILD_GROUPS else 1)
    with tempfile.TemporaryDirectory(prefix="node-mbt-app-") as root:
        cwd = Path(root)
        for filename in case.files:
            (cwd / filename).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(fixture(filename), cwd / filename)
        if case.group in ("vfs-dir", "vfs-zip"):
            prepare_vfs_app(case, opts.modules, cwd)
        elif case.group != "semver":
            (cwd / "node_modules").symlink_to(opts.modules, target_is_directory=True)
        if case.group in ("terser", "postcss", "asar", "vue", "svelte", "protobuf"):
            (cwd / "out").mkdir()
        command = [runtime, *case.args]
        if case.server:
            # Run one endpoint on the pinned Node executable in both trials.
            if case.client_under_test:
                return run_server([opts.node, *case.args], cwd, timeout, case, runtime)
            return run_server(command, cwd, timeout, case, opts.node)
        # Never let a transformed module leak into the next trial via the
        # shared package directory. Both processes get the same option.
        env = {**ENV, "JITI_FS_CACHE": "0"} if case.group == "jiti" else ENV
        result = run(command, cwd, timeout, case.stdin, env=env)
        if case.steps:
            result["steps"] = []
            previous = result
            for args in case.steps:
                if previous["exit"] != 0:
                    break
                previous = run([runtime, *args], cwd, timeout)
                result["steps"].append(previous)
        if case.group in BUILD_GROUPS:
            result["emit"] = {}
            for p in sorted((cwd / "out").rglob("*")):
                if p.is_file() and case.group == "hydrate" and p.stat().st_size > 128 * 1024:
                    # Compare every byte through emit_sha256 without copying vendor bundles into the log.
                    result["emit"][str(p.relative_to(cwd))] = {"bytes": p.stat().st_size}
                elif p.is_file():
                    result["emit"][str(p.relative_to(cwd))] = (
                        {"base64": base64.b64encode(p.read_bytes()).decode("ascii")}
                        if p.suffix == ".asar" else emitted_text(p))
            if case.group == "asar" and (cwd / "ja.json").is_file():
                result["emit"]["ja.json"] = emitted_text(cwd / "ja.json")
            if case.emitted in result["emit"]:
                result["generated"] = run([runtime, case.emitted], cwd, timeout)
        if case.group == "marked" and case.name == "file":
            output = cwd / "article.html"
            result["emit"] = {"article.html": emitted_text(output)} if output.is_file() else {}
        if case.verify:
            output = cwd / case.emitted
            result["emit"] = {case.emitted: emitted_text(output)} if output.is_file() else {}
            if output.is_file() and result["exit"] == 0:
                result["verify"] = run([runtime, *case.verify], cwd, timeout)
                result["generated"] = run([runtime, case.emitted], cwd, timeout)
        if "emit" in result:
            result["emit_sha256"] = {path: sha256(cwd / path) for path in result["emit"]}
        return result


def checked_reference(case, r):
    if r["status"] != "EXIT" or r["exit"] != case.exit_code:
        if case.server and re.search(r"listen (?:EPERM|EACCES)", r["stderr"]):
            return "reference cannot bind a dynamic loopback port"
        return "reference process did not reach its expected exit"
    if case.emitted and (r.get("generated", {}).get("exit") != 0):
        return "tool did not emit runnable JavaScript"
    if case.steps and (len(r["steps"]) != len(case.steps) or any(step["exit"] != 0 for step in r["steps"])):
        return "one or more follow-up commands did not run successfully"
    if case.verify:
        if r["emit"][case.emitted] == emitted_text(fixture(case.emitted)) or r["verify"]["exit"] != 0:
            return "source was not rewritten and rechecked"
    if case.group == "hydrate":
        files = r["emit"]
        for path in ("client.js", "client.css", "server.cjs", "client.js.map", "server.cjs.map"):
            if not files.get("out/" + path):
                return "missing client or server assets"
        page = files["out/index.html"]
        if ("珈琲 &lt;豆&gt; &amp; Tea" not in page or "<button" not in page
                or "grid-template-columns" not in files["out/client.css"]):
            return "SSR escaping or extracted CSS missing"
        rows = json.loads(r["steps"][-1]["stdout"])
        if rows != [["珈琲 <豆> & Tea", amount, True] for amount in ("42", "42", "63")]:
            return "hydration replaced the server DOM or the click did not update the total"
    if case.group == "router":
        if case.name == "session":
            if r["stdout"].splitlines() != [
                '[["珈琲","茶"],"saved",null]', '[["茶"],true,true]', "true false"
            ]:
                return "React Router session or flash persistence failed"
        elif case.name == "requests":
            rows = [json.loads(line) for line in r["stdout"].splitlines()]
            if ([row[:2] for row in rows] != [["GET", 200], ["HEAD", 200], ["GET", 301],
                                             ["POST", 201], ["GET", 422], ["GET", 404]]
                    or rows[1][3] != "" or rows[2][2] != "/scale/6?by=7"
                    or "&lt;分割&gt;" not in rows[3][3] or "status 422" not in rows[4][3]):
                return "React Router loader, action, redirect or error boundary failed"
        else:
            if case.server:
                rows = [[item["status"], item["body"]] for item in r["requests"]]
                if not rows or rows.pop() != [200, "closing"]:
                    return "React Router server shutdown failed"
            else:
                rows = [json.loads(line) for line in r["stdout"].splitlines()]
            if ([row[0] for row in rows] != [200, 201, 404] or "<output>42</output>" not in rows[0][1]
                    or "<h1>分割</h1><output>3</output>" not in rows[1][1]
                    or "<strong>status 404</strong>" not in rows[2][1]):
                return "React Router response through Express was incomplete"
    if case.group == "graphql":
        client = r.get("client", r)
        if client["exit"] != 0:
            return "GraphQL caller failed"
        rows = [json.loads(line) for line in client["stdout"].splitlines()]
        mode = case.name.split("-")[-1]
        initial = {"data": {"greeting": "Hello, 東京", "product": 42}}
        if mode == "queries":
            if (len(rows) != 6 or rows[:3] != [
                    [200, initial], [200, {"data": {"add": 8}}], [200, {"data": {"total": 8, "product": 24}}]]
                    or not all(code == 400 and value.get("errors") for code, value in rows[3:5])
                    or rows[-1] != [404, ""]):
                return "GraphQL query, mutation, validation failure or missing route was not exercised"
        elif mode == "upload":
            if rows != [[200, {"data": {"attachment": "demo.bin:application/octet-stream:4:255:0:1:2"}}]]:
                return "multipart upload did not preserve the file"
        elif mode == "subscription":
            if rows != [[[1, 2, 3], 2]]:
                return "EventSource did not receive and close the subscription"
        else:
            if mode == "wire":
                if len(rows) != 3 or rows[0][0] != 200 or json.loads(rows[0][1]) != initial:
                    return "GraphQL query on a split HTTP stream failed"
                expected = {"data": {"attachment": "demo.bin:application/octet-stream:4:255:0:1:2"}}
                if rows[1][0] != 200 or json.loads(rows[1][1]) != expected:
                    return "GraphQL multipart upload on a split HTTP stream failed"
            if mode == "stream" and (len(rows) != 1 or rows[0][1] != "text/event-stream"):
                return "subscription did not negotiate SSE"
            body = rows[-1][-1]
            values = [json.loads(line[6:])["data"]["count"] for line in body.splitlines()
                      if line.startswith("data: ")]
            if rows[-1][0] != 200 or values != [1, 2, 3] or not body.endswith("event: complete\ndata:\n\n"):
                return "subscription did not emit three events and complete"
    if case.group == "rollup":
        if case.name == "missing":
            if '"absent" is not exported' not in r["stderr"] or r["emit"]:
                return "Rollup did not reject the missing export"
        elif case.emitted:
            script = case.emitted
            if r["generated"]["stdout"] != "集計 42\n" or script + ".map" not in r["emit"]:
                return "Rollup did not generate a runnable bundle and source map"
            if "must-be-removed" in r["emit"][script]:
                return "unused export was not removed from the bundle"
            if case.name == "split" and not any(re.fullmatch(r"out/lazy-[-_a-zA-Z0-9]+\.mjs", f)
                                                for f in r["emit"]):
                return "Rollup did not emit the imported chunk"
    if case.group == "linked" and case.name == "tsc":
        if not re.fullmatch(r"Version [0-9]+\.[0-9]+\.[0-9]+\n", r["stdout"]):
            return "missing TypeScript version"
    if case.group in ("vfs", "vfs-real", "vfs-dir", "vfs-zip", "vfs-archive", "linked"):
        if case.name == "yaml" and json.loads(r["stdout"]) != {"rows": [200, "二", False]}:
            return "the CLI did not parse the input document"
        if case.name == "yaml-usage" and "unknown" not in r["stderr"]:
            return "expected an unknown-command diagnostic"
        if case.name == "parse":
            ast = json.loads(r["stdout"])
            expression = ast["body"][0]["declarations"][0]["init"]
            if (ast["type"] != "Program" or expression["type"] != "BinaryExpression"
                    or [expression["left"]["value"], expression["right"]["value"]] != [12, 4]):
                return "the parser did not produce the expected expression"
        if case.name == "syntax" and "Unexpected token (1:6)" not in r["stderr"]:
            return "expected a syntax error with source coordinates"
        if case.name == "mixed" and json.loads(r["stdout"]) != [True, "LogicalExpression", 23, "+"]:
            return "the virtual package graph or its resolution root changed"
    if case.group == "jiti":
        if case.name == "usage":
            if r["stdout"] or "Usage: jiti <path>" not in r["stderr"]:
                return "missing jiti CLI usage"
        else:
            expected = {"cli": ["計算", 42, "tea", ["--quantity", "6"]],
                        "preload-ts": ["計算", 42, "tea", ["value"]],
                        "register": ["計算", 42, True],
                        "require": ["計算", 18, False], "import": ["計算", 21]}
            if r["stderr"] or json.loads(r["stdout"]) != expected[case.name]:
                return "jiti did not evaluate the expected TypeScript graph"
    if case.group == "mocha":
        fragment = {"mixed": "# tests 3\n# pass 3\n# fail 0\n1..4",
                    "failure": "not ok 1 difference", "filtered": "# tests 0\n",
                    "parallel": "# tests 2\n# pass 2\n# fail 0\n1..2"}.get(case.name)
        if fragment and fragment not in r["stdout"]:
            return "Mocha did not report the expected test counts or failure"
    if case.group == "kysely":
        if case.name == "type-error":
            if "bad-query.mts(3,35): error TS2769" not in r["stdout"] or r["emit"]:
                return "tsc did not reject the unknown column"
        else:
            text = r["generated"]["stdout"]
            if ("rollback true ERR_SQLITE_ERROR" not in text or
                    'rows [{"title":"東京","total":42},{"title":"大阪","total":9}]' not in text):
                return "Kysely statements did not preserve the committed rows after rollback"
    if case.group == "tsc" and case.name == "declarations":
        if not {"out/lib.d.ts", "out/main.d.ts", "out/main.js.map", "out/lib.js.map"} <= set(r["emit"]):
            return "compiler did not emit declarations and source maps"
    if case.group == "tsc" and case.name == "type-error":
        if r["emit"] or "TS2322" not in r["stdout"]:
            return "reference did not reject the assignment without emitting"
    if case.group == "marked" and case.name == "file":
        if "<table>" not in r["emit"].get("article.html", ""):
            return "markdown renderer did not generate the table"
    if case.group == "eslint" and case.name == "missing" and '"ruleId":"no-undef"' not in r["stdout"]:
        return "reference did not report the missing binding"
    if case.group == "eslint" and case.name == "fix" and "const x = 7" not in r["stdout"]:
        return "reference did not emit the corrected source"
    if case.group == "ws" and case.name == "deflate" and r["stdout"] != "permessage-deflate\nreceived 4096\n":
        return "compressed frame was not received"
    if case.group == "undici":
        if case.name.endswith("-eventsource"):
            if r["stdout"].splitlines() != [
                '[["open",1],["note","日本語\\nnext","45","http://127.0.0.1"],'
                '["message","hello","45","http://127.0.0.1"],["error",0],["error",2]]'
            ]:
                return "EventSource did not reconnect after receiving event ID 45"
        elif case.name == "abort":
            if r["stdout"] != "AbortError\n":
                return "delayed request was not aborted"
        else:
            if not r["stdout"].endswith('201 accepted {"ok":true,"label":"日本語"}\n'
                                        'UND_MOCK_ERR_MOCK_NOT_MATCHED\n'):
                return "mocked POST or unmatched route did not complete"
            if case.name == "redirect" and not r["stdout"].startswith("true http://127.0.0.1/echo\n"):
                return "dispatcher did not preserve the POST on redirection"
            if case.name == "pending" and not all(value in r["stdout"] for value in
                                                  ("1 interceptor is pending", "Remaining", "'/echo'")):
                return "unconsumed interceptor table missing"
    if case.group == "node-fetch":
        required = {
            "data": ('{"message":"日本語"} true true', "TypeError", "is not supported"),
            "multipart": ('true true', '["first","次"]', '0001feffe6b7bbe4bb98'),
            "files": ("ja.json 19 application/json 集計", "2 text/plain 6", "集計\nENOENT"),
        }
        if any(item not in r["stdout"] for item in required[case.name]):
            return "incomplete data URL, multipart or file read"
    if case.group == "protobuf":
        if case.name == "help" and "filenames..." not in r["stdout"]:
            return "generator help did not describe inputs"
        if case.name == "missing-output" and "Missing required argument: outDir" not in r["stderr"]:
            return "generator did not reject a missing output directory"
        if case.name == "types":
            required = {"out/ledger.ts", "out/sample/Ledger.ts", "out/sample/Segment.ts",
                        "out/sample/Mode.ts", "out/sample/Total.ts"}
            if not required <= r["emit"].keys() or "LedgerClient" not in r["emit"]["out/sample/Ledger.ts"]:
                return "generator did not emit the service, data and enum definitions"
        if case.name in ("sync", "async"):
            lines = r["stdout"].splitlines()
            if len(lines) != 4 or lines[0] != "/sample.Ledger/Sum false false /sample.Ledger/Track true true":
                return "service metadata was not loaded"
            request, result = map(json.loads, lines[2:])
            if request["inputs"] != [11, -4, 35] or request["payload"]["data"] != [0, 1, 255]:
                return "repeated or bytes fields did not survive encoding"
            if result["value"] != "9007199254740993" or result["source"] != "revision":
                return "int64 or oneof field changed"
    if case.group == "react":
        html = r["stdout"]
        if case.name in ("pipe", "readable", "markup"):
            if not all(text in html for text in ('value="3"', "a &amp; b", "&lt;文&gt;", "末尾")):
                return "React form or escaped content missing"
            if case.name == "readable" and not html.endswith(" true\n"):
                return "cloned React stream did not match"
        if case.name == "suspense" and not ("<span>待機</span>" in html and "<em>完了</em>" in html):
            return "Suspense did not complete both rendering stages"
        if case.name == "reject" and "shell rejected cannot render" not in html:
            return "render failure did not reach the writable"
        if case.name.startswith("express-"):
            if case.server:
                rows = [(response["status"], response["body"]) for response in r["requests"]]
                if len(rows) != 4 or rows[-1] != (200, "closing"):
                    return "React server did not handle shutdown"
                rows.pop()
            else:
                rows = [json.loads(line) for line in html.splitlines()]
            if [row[0] for row in rows] != [200, 201, 404]:
                return "React server returned unexpected status"
            for (_, body), (title, value) in zip(rows, (("積", 42), ("分割", 3), ("ページなし", 404))):
                markup = f"<main><h1>{title}</h1><output>{value}</output></main>"
                if markup not in body:
                    return "React server rendered incorrect input"
    if case.group in ("vue", "svelte"):
        if case.name == "compile":
            html = r["steps"][0]["stdout"]
            if not all(label in html for label in ("集計 &amp; 明細", "42")):
                return "compiled component did not render its props"
            if not r["emit"].get("out/Counter.mjs") or "display" not in r["emit"].get("out/counter.css", ""):
                return "compiled module or stylesheet missing"
        elif case.name == "error":
            label = "Invalid end tag" if case.group == "vue" else "js_parse_error"
            if label not in r["stdout"] or r["emit"]:
                return "component error was not diagnosed"
        elif not all(label in r["stdout"] for label in ("合計 &lt;7&gt;", "#footer", "a &amp; b")):
            return "async Vue state or Teleport target missing"
    if case.group == "webpack":
        if case.name == "missing":
            if "Can't resolve './absent.mjs'" not in r["stdout"] + r["stderr"]:
                return "webpack did not report the missing dependency"
        elif r["generated"]["stdout"] != '["試験",42]\n':
            return "webpack output did not produce the expected value"
        if case.name == "split" and len(r["emit"]) != 2:
            return "webpack did not generate a split chunk"
    if case.group == "fastify" and case.name == "schema":
        if not r["stdout"].startswith("[400,") or "FST_ERR_VALIDATION" not in r["stdout"]:
            return "schema did not reject the malformed request"
    if case.group == "fastify" and case.name == "tracing":
        if not all(phase in r["stdout"] for phase in ('"start"', '"end"', '"asyncStart"', '"asyncEnd"', '"error"')):
            return "Fastify did not publish the expected handler events"
    if case.group == "babel" and case.name == "syntax":
        if r["stdout"] != '["SyntaxError","BABEL_PARSE_ERROR","UnexpectedToken",1,22]\n':
            return "Babel did not report the invalid token at the expected location"
    if case.group == "babel" and case.name == "compile":
        if "out/compiled.cjs.map" not in r["emit"] or r["generated"]["stdout"] != "42 6\n":
            return "Babel source map or compiled result is missing"
    if case.group == "terser" and case.name == "minify":
        if r["generated"]["stdout"] != "42\n" or "out/min.cjs.map" not in r["emit"]:
            return "Terser source map or minified result is missing"
    if case.group == "terser" and case.name == "syntax":
        if json.loads(r["stdout"]) != ["SyntaxError", "Unexpected token: punc (;)", "syntax.js", 1, 15, 15]:
            return "Terser did not identify the invalid token"
    if case.group == "terser" and case.name == "syntax-cli":
        if "Parse error at syntax.js:1,15" not in r["stderr"] or "at js_error" not in r["stderr"]:
            return "Terser CLI did not report the syntax error with a stack trace"
    if case.group == "postcss":
        if case.name == "invalid":
            if "invalid.css:1:1: Unclosed block" not in r["stderr"] or r["emit"]:
                return "PostCSS did not report a missing closing brace"
        else:
            css = r["stdout"] if case.name == "stdin" else r["emit"].get(
                "out/app.css" if case.name == "bundle" else "out/panel.css", "")
            if "-webkit-user-select:" not in css or "-ms-user-select:" not in css:
                return "Autoprefixer did not add the expected CSS prefixes"
            if case.name == "file" and "out/panel.css.map" not in r["emit"]:
                return "PostCSS did not generate a source map"
            if case.name == "bundle" and r["generated"]["stdout"] != "panel__panel\n":
                return "webpack did not preserve the CSS module name"
    if case.group == "asar" and case.name == "missing":
        if "missing required argument 'output'" not in r["stderr"] or r["emit"]:
            return "asar did not report a missing output path"
    if case.group == "asar" and case.steps:
        files = r["emit"]
        listing = r["steps"][0]["stdout"]
        external = case.name == "unpacked"
        if not files.get("out/app.asar") or r["generated"]["stdout"] != "集計 42\n":
            return "asar did not create a runnable archive"
        if files.get("ja.json") != emitted_text(fixture("desktop/locales/ja.json")):
            return "single-file extraction did not preserve the requested JSON"
        if ("unpack : /assets/count.txt" in listing) != external or ("/.marker.txt" in listing) == external:
            return "asar did not honor --unpack or --exclude-hidden"
        if ("out/app.asar.unpacked/assets/count.txt" in files) != external:
            return "unexpected external asset placement"
        expected = {name.removeprefix("desktop/"): emitted_text(fixture(name)) for name in case.files
                    if not (external and name == "desktop/.marker.txt")}
        actual = {name.removeprefix("out/unpacked/"): value for name, value in files.items()
                  if name.startswith("out/unpacked/")}
        if actual != expected:
            return "asar did not extract the expected application tree"
    if case.name == "body-errors":
        codes = (["entity.parse.failed", "charset.unsupported", "entity.too.large"]
                 if case.group == "express" else ["FST_ERR_CTP_INVALID_JSON_BODY",
                 "FST_ERR_CTP_INVALID_MEDIA_TYPE", "FST_ERR_CTP_BODY_TOO_LARGE"])
        rows = [json.loads(line) for line in r["stdout"].splitlines()]
        if rows != [[400, codes[0]], [415, codes[1]], [413, codes[2]], [201, True]]:
            return "unexpected body parser errors or failed recovery"
    if case.group == "hono" and case.name.startswith("transfer"):
        client = r.get("client", r)
        rows = [json.loads(line) for line in client["stdout"].splitlines()]
        expected = [[201, [["first", "日本語"], "file.bin", "application/octet-stream", [255, 0, 1, 2]]],
                    [200, [196608, 1, 2, 3]], [200, "gzip", True]]
        if client["exit"] != 0 or rows != expected:
            return "multipart, streamed upload or gzip response did not round trip"
    if case.group == "axios":
        client = r.get("client", r)
        lines = client["stdout"].splitlines()
        if case.server:
            rows = [json.loads(line) for line in lines]
            expected = [[201, [["first", "日本語"], "file.bin", "application/octet-stream", [255, 0, 1, 2]]],
                        [200, [196608, 1, 2, 3]], [200, True], [404, "ERR_BAD_REQUEST", True]]
            if client["exit"] != 0 or rows != expected:
                return "Axios did not complete the upload, redirect, decompression or HTTP error"
        elif case.name == "interceptors":
            if len(lines) != 2 or "ERR_CANCELED" not in lines[-1] or json.loads(lines[0])[-1][1] != 201:
                return "interceptor chain or cancellation incomplete"
        elif case.name == "data":
            if len(lines) != 3 or json.loads(lines[0]) != [200, True, {"text": "日本語"}] or (
                    json.loads(lines[1]) != [255, 0, 1, 2] or "ERR_BAD_RESPONSE" not in lines[2]):
                return "data URL conversion or byte limit check incomplete"
        elif case.name == "form":
            if len(lines) != 2 or json.loads(lines[1]) != ["POST", "multipart/form-data", True, True]:
                return "postForm did not select multipart form encoding"
        elif case.name == "form-data":
            if len(lines) != 2 or json.loads(lines[0])[1:] != [True, 324, 324]:
                return "form-data byte length mismatch"
    if case.group in ("express", "hono", "fastify", "ws") and case.name in (
            "memory", "wire", "gzip", "fetch", "inject"):
        messages = r["stdout"].splitlines()
        if len(messages) != 3:
            return "incomplete in-memory exchange"
        if case.group in ("hono", "express", "fastify"):
            rows = [json.loads(item) for item in messages]
            if [row[0] for row in rows] != [200, 201, 404]:
                return "unexpected route status"
            if json.loads(rows[0][-1]) != {"result": 42} or json.loads(rows[1][-1]) != {"text": "分割", "length": 3}:
                return "unexpected in-memory body"
    if case.server and not r["stdout"].endswith("\nclosed\n"):
        return "server did not close"
    if case.server in ("express", "hono", "fastify"):
        replies = r.get("requests", [])
        if [item["status"] for item in replies] != [200, 201, 404, 200]:
            return "unexpected HTTP response"
        if json.loads(replies[0]["body"]) != {"result": 42}:
            return "request did not route"
        if json.loads(replies[1]["body"]) != {"text": "分割", "length": 3}:
            return "request body was not parsed"
    if case.server == "ws":
        client = r.get("client", {})
        if client.get("exit") != 0 or client.get("stdout") != "echo:日本語\n[2,1,0,255]\nclose 1000 done\n":
            return "websocket exchange incomplete"
    if case.server == "ws-client":
        client = r.get("client", {})
        if client.get("exit") != 0 or not client.get("stdout", "").endswith("closed 1000 done true\n"):
            return "client framing or close exchange incomplete"
    if case.server in ("ws-reset", "ws-reuse"):
        client = r.get("client", {})
        reset = "true" if case.server == "ws-reset" else "false"
        expected = (f"extension true {reset}\ntext 4096\nbytes 8192\nbytes 8192\n"
                    "text 8\nclosed 1000 done true\n")
        if client.get("exit") != 0 or client.get("stdout") != expected:
            return "compressed fragments, ping, context mode or close exchange incomplete"
    if case.group == "socketio" and case.name == "polling-wire":
        rows = [json.loads(line) for line in r["stdout"].splitlines()]
        expected = [[200, ["websocket"], 25000, 20000], [[200, "ok"], 200],
                    [[200, "ok"], [200, '431["hello 試験"]']], [200, "ok"]]
        if len(rows) != 5 or rows[:4] != expected or rows[4][0] != 400 or "Session ID unknown" not in rows[4][1]:
            return "Socket.IO polling setup, acknowledgement or invalid session check failed"
    if case.group == "socketio" and case.server:
        client = r.get("client", {})
        mode = case.server.split("-")[1]
        if mode == "upgrade":
            mode = [["polling", "websocket"], ["polling", "websocket"]]
        expected = [mode, [True, True], {"size": 4}, ["日本語", 2, 1, 0, 255]]
        if mode == "denied":
            expected = ["role unavailable", {"role": "visitor"}, False]
        payload = json.dumps(expected, ensure_ascii=False, separators=(",", ":")) + "\n"
        if client.get("exit") != 0 or client.get("stdout") != payload:
            return "Socket.IO transport, binary delivery or acknowledgement incomplete"
    if case.stop_http and [(row["status"], row["body"]) for row in r.get("requests", [])] != [(200, "closing")]:
        return "server shutdown request failed"
    return None


def reference_failure(case, result):
    try:
        return checked_reference(case, result)
    except (json.JSONDecodeError, IndexError, KeyError, TypeError) as exc:
        return "unexpected reference output: " + str(exc)


def comparable(r):
    view = {key: r[key] for key in ("status", "exit", "stdout", "stderr", "emit", "emit_sha256", "requests")
            if key in r}
    for name in ("generated", "client", "verify"):
        if name in r:
            view[name] = comparable(r[name])
    if "steps" in r:
        view["steps"] = [comparable(step) for step in r["steps"]]
    return view


def compare(case, reference, candidate):
    problem = reference_failure(case, reference)
    if problem:
        return "NOT_RUN", problem
    if candidate is None:
        return "NOT_RUN", "reference only"
    for step in candidate.get("steps", []):
        if step["status"] != "EXIT" or step["exit"] != 0:
            return step["status"] if step["status"] != "EXIT" else "FAIL", "follow-up command failed"
    for field in ("client", "generated", "verify"):
        if field in candidate:
            if candidate[field]["status"] != "EXIT":
                return candidate[field]["status"], f"{field} did not exit normally"
            if candidate[field]["exit"] != 0:
                return "FAIL", f"{field} exited with an error"
    if candidate["status"] != "EXIT":
        return candidate["status"], "candidate did not exit normally"
    expected, actual = comparable(reference), comparable(candidate)
    if case.server:
        # Preserve the raw transcripts. Only ephemeral ports vary in the protocol.
        for view in (expected, actual):
            view["stdout"] = re.sub(r"^LISTEN [0-9]+\n", "LISTEN <port>\n", view["stdout"])
    if (case.group, case.name) in (("webpack", "missing"), ("postcss", "invalid")):
        for view, source in ((expected, reference), (actual, candidate)):
            for field in ("stdout", "stderr"):
                view[field] = view[field].replace(source["cwd"], "<cwd>")
    changed = sorted(k for k in expected.keys() | actual.keys() if expected.get(k) != actual.get(k))
    if changed:
        unsupported = ("ERR_NOT_IMPLEMENTED", "not implemented in node.mbt", "No such built-in module:")
        if any(marker in candidate["stderr"] + candidate["stdout"] for marker in unsupported):
            return "UNSUPPORTED", ", ".join(changed)
        if reference["exit"] == 0 and candidate["exit"] != 0:
            return "FAIL", ", ".join(changed)
        return "DIFF", ", ".join(changed)
    return "PASS", ""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("groups", nargs="*", metavar="group", help=", ".join(GROUPS))
    parser.add_argument("--node", type=Path, default=os.getenv("NODE26") or shutil.which("node"))
    parser.add_argument("--runtime", type=Path, default=HERE.parents[1] / "dist/node-mbt")
    parser.add_argument("--semver", type=Path, help="Node's deps/npm/node_modules/semver")
    parser.add_argument("--modules", type=Path, default=HERE / "node_modules")
    parser.add_argument("--reference-only", action="store_true")
    parser.add_argument("--as-node", action="store_true",
                        help="run a separate Electron-compatible candidate in Node mode")
    parser.add_argument("--timeout", type=float, default=12)
    parser.add_argument("--out", "--output", type=Path, help="write complete JSON evidence")
    opts = parser.parse_args()
    if opts.as_node:
        ENV["ELECTRON_RUN_AS_NODE"] = "1"
    groups = opts.groups or GROUPS
    if set(groups) - set(GROUPS):
        parser.error("unknown group, choose from " + ", ".join(GROUPS))
    if not opts.node:
        parser.error("specify --node /path/to/v26.15.0/bin/node")
    opts.node, opts.runtime, opts.modules = opts.node.resolve(), opts.runtime.resolve(), opts.modules.resolve()
    if opts.runtime.exists() and opts.runtime.samefile(opts.node) and not opts.reference_only:
        parser.error("reference and candidate must be separate executables")
    actual = subprocess.check_output([opts.node, "--version"], env=ENV, text=True).strip()
    if actual != NODE:
        parser.error(f"expected {NODE}, got {actual}")
    semver = opts.semver or opts.node.parents[1] / "lib/node_modules/npm/node_modules/semver"
    semver = semver.resolve()
    if "semver" in groups and tree_digest(semver) != SEMVER_TREE:
        parser.error("semver content mismatch, specify --semver with the original Node v26.15.0 tree")
    manifest = json.loads((HERE / "package.json").read_text())
    dependencies = {
        "mapped": ("acorn", "postcss", "yaml"),
        "sources": ("acorn", "marked", "postcss", "yaml"),
        "bindings": ("vue", *(package for names in BINDINGS.values() for package in names
                              if package != "react-dom/server")),
        "semver": (), "tsc": ("typescript",), "hono": ("hono", "@hono/node-server"),
        "webpack": ("webpack", "webpack-cli"), "babel": ("@babel/cli", "@babel/core", "@babel/preset-env"),
        "socketio": ("socket.io", "socket.io-client"),
        "axios": ("axios", "form-data", "hono", "@hono/node-server"),
        "postcss": ("postcss", "postcss-cli", "autoprefixer", "webpack", "webpack-cli",
                    "css-loader", "postcss-loader", "mini-css-extract-plugin"),
        "asar": ("@electron/asar",),
        "rollup": ("@rollup/wasm-node",),
        "vfs": ("acorn", "commander", "yaml"),
        "vfs-real": ("acorn", "commander", "yaml"),
        "vfs-archive": ("acorn", "commander", "yaml"),
        "vfs-dir": ("acorn", "yaml"),
        "vfs-zip": ("acorn", "yaml"),
        "linked": ("acorn", "typescript", "yaml"),
        "kysely": ("kysely", "typescript"),
        "graphql": ("graphql", "graphql-yoga"),
        "router": ("react", "react-dom", "express", "react-router", "@react-router/express",
                   "@react-router/node"),
        "hydrate": ("webpack", "webpack-cli", "@babel/core", "@babel/preset-react", "babel-loader",
                    "react", "react-dom", "vue", "vue-loader", "@vue/compiler-sfc", "@vue/server-renderer",
                    "css-loader", "mini-css-extract-plugin", "linkedom"),
        "react": ("react", "react-dom", "express"),
        "protobuf": ("@grpc/proto-loader", "@grpc/grpc-js", "typescript"),
        "vue": ("vue", "@vue/compiler-sfc", "@vue/server-renderer"),
    }
    selected = {package for group in groups for package in dependencies.get(group, (group,))}
    packages = {}
    for name in sorted(selected):
        package = opts.modules / name / "package.json"
        if not package.exists():
            parser.error(f"{name} missing. Run npm ci --ignore-scripts in {HERE}, or supply --modules")
        installed = json.loads(package.read_text())["version"]
        if installed != manifest["dependencies"][name]:
            parser.error(f"{name} version mismatch, found {installed}")
        packages[name] = installed
    if "semver" in groups:
        packages["semver"] = "7.8.6"
    mode = "run-as-node" if opts.as_node else "native"
    report = {"mode": "reference-only" if opts.reference_only else mode,
              "reference": {"version": NODE, "commit": COMMIT, "sha256": sha256(opts.node)},
              "runtime_sha256": sha256(opts.runtime) if opts.runtime.is_file() else None,
              "packages": packages, "package_lock_sha256": sha256(HERE / "package-lock.json"),
              "semver_tree_sha256": SEMVER_TREE, "env": {**ENV, "TMPDIR": "<cwd>"},
              "normalization": "Compare exit, stdout, stderr and effects. Substitute server LISTEN port (OS assigned) and webpack/missing and postcss/invalid diagnostic cwd (fresh temporary directory). HTTP comparison omits Date. "
              "For hydrate outputs above 128 KiB, compare byte length and SHA-256 and omit the bundle text.",
              "tests": []}
    for case in cases(semver, opts.modules):
        if case.group not in groups:
            continue
        reference = execute(case, opts.node, opts)
        candidate = None if opts.reference_only else execute(case, opts.runtime, opts)
        status, reason = compare(case, reference, candidate)
        problem = reference_failure(case, reference)
        entry = {"name": f"{case.group}/{case.name}", "status": status, "reason": reason,
                 "reference_status": "FAIL" if problem else "PASS", "reference_reason": problem,
                 "input": {"stdin": case.stdin, "files": {n: emitted_text(fixture(n)) for n in case.files}},
                 "reference": reference, "candidate": candidate}
        report["tests"].append(entry)
        print(f"{status:11} {entry['name']} {reason}".rstrip(), flush=True)
    report["summary"] = dict(Counter(c["status"] for c in report["tests"]))
    if not opts.reference_only and report["runtime_sha256"] and (
            not opts.runtime.is_file() or sha256(opts.runtime) != report["runtime_sha256"]):
        report["error"] = "runtime changed during this run; repeat with one build"
    if opts.out:
        opts.out.parent.mkdir(parents=True, exist_ok=True)
        opts.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(report["summary"])
    if opts.reference_only:
        return int(any(c["reason"] != "reference only" for c in report["tests"]))
    return int("error" in report or any(c["status"] != "PASS" for c in report["tests"]))


if __name__ == "__main__":
    raise SystemExit(main())
