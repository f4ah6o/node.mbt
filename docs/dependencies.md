# 依存ライブラリと帰属表示

## 実行ファイルに含まれるコード

| コンポーネント | 入手先と使い方 | 帰属表示 |
| --- | --- | --- |
| MoonBit ランタイムと標準ライブラリ | インストールした MoonBit ツールチェーンから Native および JS にコンパイル | [LICENSE](notices/moonbit-core.txt)、[NOTICE](notices/moonbit-core-notice.txt) |
| justjavac/quickjs 0.2.4 | [Mooncakes 配布物](https://mooncakes.io/docs/justjavac/quickjs@0.2.4) の QuickJS 2026-06-04 | [パッケージ](notices/justjavac-quickjs.txt)、[QuickJS](notices/quickjs.txt)、[ソース別の表示](notices/quickjs-sources.txt) |
| nodecute | [31bfd4a](https://github.com/f4ah6o/nodecute/tree/31bfd4ae1d1eb532ad4ada7bce733aae856c8c45/modules) の MoonBit モジュールを移植 | [path](../src/path/NOTICE)、[punycode と querystring](../src/utilities/NOTICE) |
| Wasmtime 51.0.2 | [Linux x64 C API](https://github.com/bytecodealliance/wasmtime/releases/tag/v51.0.2) の WebAssembly 実行エンジン | [Apache 2.0 with LLVM Exceptions](notices/wasmtime.txt) |
| Amaro 1.3.0 | [SWC バインディング](https://github.com/nodejs/node/tree/v26.15.0/deps/amaro) の Wasm と JS を型除去に使用 | [Amaro](notices/amaro.txt)、[SWC](notices/amaro-swc.txt) |
| libuv 1.52.1 | [Node.js v26.15.0 ソース](https://github.com/nodejs/node/tree/v26.15.0/deps/uv) 内の独立 C ライブラリ | [libuv](notices/libuv.txt)、[追加表示](notices/libuv-extra.txt) |
| OpenSSL 3.5.10 | [公式ソース](https://www.openssl.org/source/openssl-3.5.10.tar.gz)、TLS 有効時のみ静的リンク | [OpenSSL](notices/openssl.txt) |
| merve 1.2.2 | [Node.js v26.15.0 ソース](https://github.com/nodejs/node/tree/v26.15.0/deps/merve) 内の独立した CommonJS 字句解析器 | [MIT](https://github.com/nodejs/node/blob/v26.15.0/deps/merve/LICENSE-MIT)、ビルド時に `dist/merve-LICENSE.txt` に保存 |
| Node-API | [v26.15.0 の公開ヘッダー](https://github.com/nodejs/node/tree/v26.15.0/src) の型と関数宣言 | [Node.js](notices/node.txt) |
| SQLite 3.54.1 | [Node.js v26.15.0 ソース](https://github.com/nodejs/node/tree/v26.15.0/deps/sqlite) 内の sqlite3.c と sqlite3.h | [原著者の表示](notices/sqlite.txt) |
| Chromium zlib 1.4 | [Node.js v26.15.0 ソース](https://github.com/nodejs/node/tree/v26.15.0/deps/zlib) 内の汎用 C 圧縮ライブラリ | [zlib](notices/zlib.txt)、[Chromium の変更](notices/zlib-chromium.txt)、[Node.js](notices/node.txt) |

入手元と SHA-256 を [scripts/dependencies.py](../scripts/dependencies.py) に固定しています。
関数、モジュール名前空間、循環参照や共有バイト列の寿命を保つため、QuickJS の C API を直接使用しています。
`scripts/quickjs*.py` はビルド時に生成するコピーへ変更を加えます。
主な変更点はモジュールの参照元、トップレベル await、ジョブの非同期コンテキスト、Worker のメモリ上限、明示的なリソース管理、例外スタックです。

[scripts/build_merve.py](../scripts/build_merve.py) で merve のソース、ヘッダー 2 個、ライセンスの SHA-256 を個別に照合します。
すべてのプロファイルで C++20 を使い、simdutf を必要としない構成でコンパイルします。
実行ファイルを配布する際は `dist/merve-LICENSE.txt` も添付してください。

Chromium zlib の入力は [scripts/build_zlib.py](../scripts/build_zlib.py) の 8 個の C ファイルとヘッダーに限定しています。
`build/compat-zlib/manifest.json` に個別の入力ハッシュ、コンパイルフラグ、定義シンボルと静的アーカイブのハッシュを保存します。
定義シンボルはすべて `z_` で始まり、他のライブラリが参照するシステム zlib との衝突を避けます。
SQLite の 2 ファイルは [scripts/build_sqlite.py](../scripts/build_sqlite.py) で個別に照合し、拡張ライブラリを読み込む機能を除いてコンパイルします。
`scripts/audit.py` は `host.a` から取り出した `sqlite3.o` と入力、ビルド時の記録、リンクマップを照合します。
Wasmtime の静的ライブラリ、リンクマップとモジュール生成用のシンボルも同時に検査します。
[Amaro の抽出](../scripts/build_amaro.py)では型の除去に使う `lib/wasm.js` とライセンス 2 件を個別に照合し、実行ファイル内のバイト列を検査します。
[Node-API の抽出](../scripts/build_addon.py)は 4 個の C ヘッダーに限定しています。
ABI の実装は [native/addon.c](../native/addon.c) と [lib/addon.js](../lib/addon.js) にあります。
監査の `node_api.exported` は実際に公開したシンボル、`unavailable` は取得したヘッダーに宣言があっても提供していないシンボルです。
Node.js 本体、libnode、V8、npm CLI と試験用パッケージは独立実行ファイルに含みません。

## OS 側で用意するもの

libuv と OpenSSL は [scripts/build_native_deps.py](../scripts/build_native_deps.py) で版とソースの SHA-256 を照合し、同じヘッダーと静的ライブラリを使用します。libuv の従来の暗黙の io_uring と暗号プロバイダーのディストリビューション差を排除します。TLS 無効時には OpenSSL をリンクしません。
nghttp2、Brotli、Zstandard、ICU、標準 C、C++ ランタイムなどは OS が提供する共有ライブラリを使用します。
リンクの指定は [src/native/moon.pkg](../src/native/moon.pkg) にあります。
実際のバージョンと依存先はビルド環境によって変わります。
`ldd dist/node-mbt` と `readelf -d dist/node-mbt` で確認できます。

## 比較用のコード

`tests/apps/package-lock.json` に固定された npm 依存、Node.js の配布物、nodecute と emoon の検証用ソースはそれぞれのライセンスに従います。
試験用の鍵と証明書は試験の一時ディレクトリで生成します。
リポジトリやビルドしたランタイムに同梱しません。
