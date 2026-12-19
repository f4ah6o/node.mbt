# node.mbt

Linux x86-64 で CommonJS と ECMAScript Modules のアプリを実行する MoonBit 製ランタイムです。
`dist/node-mbt` は QuickJS と libuv を使い、アプリのエントリーファイルを直接読み込みます。
実行先に Node.js や npm をインストールする必要はありません。

## ビルドと起動

Ubuntu 24.04 で MoonBit 1.0.0-rc2、Python 3.12、GNU make、GCC と G++ 13 を使って確認しました。
システムライブラリと初回に取得するアーカイブは[ビルドと検証](docs/build.md)に記載しています。

```sh
make -j4
dist/node-mbt --version
dist/node-mbt -p '(6 as number) * 7'
dist/node-mbt -p "require('node:path').win32.basename('C:/demo/readme.txt')"
dist/node-mbt --input-type=module -e 'import {readFile} from "node:fs/promises"; console.log((await readFile("moon.mod", "utf8")).split("\n")[0])'
```

## 既存アプリの実行

アプリの依存をあらかじめ展開しておくと、公開パッケージの JavaScript を直接指定できます。
たとえば TypeScript のコマンドライン版は次のように実行します。

```sh
(cd tests/apps && npm ci --ignore-scripts --no-audit --no-fund)
dist/node-mbt tests/apps/node_modules/typescript/bin/tsc --version
```

無改造の semver、TypeScript、Express、Hono、Fastify、ws、Socket.IO、webpack、Babel、ESLint、Prettier などを [Node.js v26.15.0 との比較試験](tests/apps/README.md)に使います。
確認した操作は[実装範囲](docs/runtime.md)を参照してください。
型の除去だけで実行できる TypeScript と、Node-API を使う Linux x86-64 のネイティブ拡張にも対応しています。
V8 の C++ API に依存する拡張や、型の除去以外の変換が必要な TypeScript には制約があります。

## 検証

`NODE26` には npm を同梱した Linux x64 版 Node.js v26.15.0 の実行ファイルを指定します。

```sh
export NODE26=/path/to/node-v26.15.0-linux-x64/bin/node
(cd tests/apps && npm ci --ignore-scripts --no-audit --no-fund)
(cd tests/addon/packages && npm ci --ignore-scripts --no-audit --no-fund)
make verify
```

`make verify` は試験結果の JSON を書き出すディレクトリを最初に表示します。
出力に差がある場合は終了コード 1 になります。
[ブラウザ版](docs/browser.md)と [nodecute、emoon、DeepSeek Harness の検証](tests/integration/README.md)には、それぞれの実行環境が必要です。

[依存ライブラリと帰属表示](docs/dependencies.md)
