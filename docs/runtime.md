# 実装範囲と動作例

## エントリーポイント

[Native の main](../src/native/main.mbt) が QuickJS コンテキストと libuv ループを所有します。
各 I/O の完了通知をキューに積み、所有スレッドで 1 件ずつコールバックを実行します。
次の通知に進む前に `process.nextTick` とエンジンの Promise ジョブを処理します。
参照されたハンドルがなくなると `beforeExit` を呼び、追加の仕事がなければ `exit` を呼びます。
Worker ごとに別のコンテキストとループを使用します。

[共通ローダーの解決規則](../src/runtime/resolve.mbt)は MoonBit から JS にコンパイルします。
JavaScript から渡された関数やオブジェクトは [アダプター](../lib/) と [ネイティブ側](../native/) で参照として保持します。
ESM のリンクと評価には [QuickJS のモジュール API](../native/modules.c) を使います。
`process.version` は互換対象の `v26.15.0` です。
実装の識別には `--version` と `process.versions.node_mbt`、エンジンの識別には `process.versions.quickjs` を使ってください。

## 無改造のパッケージ

以下は実際のエントリーファイルを起動して比較する操作です。
試験ごとの入力、終了コード、出力、ファイルの差は各テストの JSON に記録します。

| 対象 | 確認する操作 |
| --- | --- |
| Node.js 同梱の semver | 範囲指定、並べ替え、該当なし、無効な値、ヘルプ |
| commander、yaml、TypeScript | CLI の引数、YAML の変換、型検査、成功時の出力ファイル、診断 |
| Express、Hono、Fastify | ルート選択、本文、404、切断、終了。Hono では fetch と HTTP アダプターを分けて比較 |
| ws、Socket.IO | WebSocket のフレーム、メッセージ、クライアントとサーバーの相互接続 |
| Babel、webpack、ESLint、Prettier | 変換、バンドルと圧縮、失敗時の診断、ファイルの修正 |
| Terser、PostCSS、@electron/asar | JavaScript の圧縮、CSS の変換、アーカイブの作成、一覧、展開と実行 |
| React、Vue、Svelte | サーバー描画、コンポーネントのコンパイルと実行、エラーの検出 |
| Undici、node-fetch、grpc-js | HTTP/1.1、HTTP/2、単一要求と双方向の RPC、相互 TLS 通信 |
| sql.js | WebAssembly によるデータベースの作成、更新、バイナリの相互読み出し |
| npm | ネットワークを制限したローカルパッケージの install、ci、pack |

```sh
SEMVER="$(dirname "$NODE26")/../lib/node_modules/npm/node_modules/semver/bin/semver.js"
dist/node-mbt "$SEMVER" -r '^1.0.0' 2.0.0 1.4.0 1.0.0
dist/node-mbt "$SEMVER" -r '^3.0.0' 2.0.0
```

最初のコマンドは `1.0.0`、`1.4.0` を各行に表示し、終了コードは 0 です。
次は標準出力が空で、終了コードは 1 です。

## 対話実行と子プロセス

`dist/node-mbt -i` は JavaScript の式を実行して次の入力を待ちます。
`.exit` で終了します。
対話試験はパイプを開いたままプロンプトを一つずつ待ち、複数行の関数定義、モジュールの読込、直前の値、`await` を確認します。
開始時のバナーはそれぞれの実行環境名を検査し、その後の応答を比較します。

`child_process.fork` は標準で同じ独立実行ファイルを起動します。
`serialization: 'advanced'` では循環参照、Map、Set、BigInt、Buffer などを含むメッセージを送受信できます。
実際の子プロセス間で JSON とバイナリの両形式を検証できます。

```sh
bash tests/scripts_smoke.sh --process
bash tests/scripts_smoke.sh --interop
```

2 行目の試験では比較用の Node.js が親となり、独立版の子へデータや接続済みソケットを渡します。
この結果は独立版どうしの通信と分けて集計します。

## モジュール読み込みと TypeScript

拡張子 `.mts` は ESM、`.cts` は CommonJS として読み込みます。
`.ts` は [パッケージの種類と拡張子](../src/runtime/typescript.mbt)から実行形式を決めます。
型の除去には独立実行ファイルに含めた Amaro を使います。
型検査が必要なときは別途 `tsc` を実行してください。
`enum` など型を消すだけでは実行できない構文にはエラーを返します。

```sh
dist/node-mbt --input-type=module-typescript -e 'const n: number = 42; console.log(await Promise.resolve(n))'
python3 tests/compare.py --node "$NODE26" --out /tmp/node-mbt-loader.json options hooks typescript
```

`node:module.registerHooks` は同期の解決と読み込みを両形式に適用します。
`--experimental-test-module-mocks` で `node:test` のモジュール差し替えを有効にできます。
`NODE_OPTIONS` から指定できる引数は `process.allowedNodeEnvironmentFlags` にあります。

## ネイティブ拡張

`require()` と `process.dlopen()` は Node-API の C ABI を使う拡張を読み込みます。
`--no-addons` で読み込みを止められます。
拡張にはプロセスと同じ権限があるため、信頼できるものだけを使用してください。
[比較試験](../tests/addon/run.py)では bufferutil、utf-8-validate、Snappy の公開エントリーポイントから実際に `.node` が選ばれたことも確認します。
V8 と Node.js の C++ ABI、`RTLD_GLOBAL` と `RTLD_DEEPBIND` を要する拡張には未対応です。
外部文字列は QuickJS が内部形式にコピーし、呼び出し元に `copied=true` を返します。

### オプトイン互換モード（`--node-mbt-compat=dsh`）

既定では無効で、明示的に `--node-mbt-compat=dsh` を指定した場合のみ有効になります。
通常のモジュール解決後に `node-addon-require-builtin@0.1.10` の公開エントリー（`lib/index.js`）に厳密一致した読み込みだけを純粋な互換実装に切り替え、ネイティブ `.node` を読み込まずに DeepSeek Harness（DSH）起動・HMR 向けの限定的な内部モジュールを提供します。

- 診断トレース: `--node-mbt-compat-trace=<file>` で互換選択・`requireBuiltin` 呼び出し・`dlopen` イベントを JSONL で記録できます。
- 起動用 5 モジュール: `internal/modules/cjs/loader`、`internal/modules/esm/loader`、`internal/modules/helpers`、`internal/modules/esm/utils`、`internal/modules/esm/resolve`
- HMR 用 3 モジュール: `internal/bootstrap/realm`（`internalBinding('modules')` のみに限定）、`internal/modules/package_json_reader`、`internal/modules/esm/module_map`（実 `ResolveCache`）
- 既定モード、`--no-addons` によるネイティブ拡張の拒否、および公開 Node-API 経路の挙動は変更しません。

## SQLite と保存先

`node:sqlite` は SQLite の C API を呼び出します。
[MoonBit](../src/sqlite/statement.mbt) で SQL パラメーターの対応、反復の失効、テンプレート用のキャッシュの順番を管理します。
[比較試験](../tests/sqlite/cases.py) には手動のトランザクション、セッションの変更同期、バックアップとファイルの再オープンが含まれます。

```sh
dist/node-mbt -e "const {Database}=require('node:sqlite'); const db=new Database(':memory:'); console.log(db.prepare('select ? as n').get(42).n); db.close()"
python3 tests/compare.py --node "$NODE26" --out /tmp/node-mbt-sqlite.json sqlite
```

`sessionStorage` は各実行環境のメモリ上にあります。
`localStorage` を使う場合は `--localstorage-file` に専用の保存先を指定します。
`--no-webstorage` で両方を無効にできます。

## 実行時の制約

- SQLite の防御モードは常時有効です。`Database.loadExtension`、`enableLoadExtension`、`enableDefensive(false)` と仮想テーブルの登録は未対応です。
- WebAssembly のエンジンは Wasmtime です。WASI、64 ビットアドレス、共有メモリの `memory.atomic.wait` と `memory.atomic.notify` には未対応です。
- Linux x86-64 が検証対象です。`path.win32` は Windows パスの文字列処理を提供します。
- TCP と UDP の待受けはループバックとポート 0 に制限しています。`net.Server.listen(path)`、既存のソケット記述子の引き取り、UDP マルチキャストには未対応です。
- TLS と暗号処理には OpenSSL を使います。証明書検証を無効化する使い方や、ホスト名の不一致をカスタム検査関数で受け入れる使い方には対応していません。
- IPC で渡せるのは未読のデータを JS に取り込んでいない TCP ソケットです。TLS セッション、UDP、待受けソケットの直接転送には対応していません。送信の完了を待たずに切断すると、未送信のメッセージは失われる場合があります。
- `cluster` は親が受け付けた TCP 接続を子に順番に渡します。OS に接続分配を任せる `SCHED_NONE` には対応していません。
- 対話実行時の端末編集、履歴、実行中の JavaScript を Ctrl+C で中断する操作には制約があります。
- `.node` アドオンの ABI、V8 のスナップショット、Inspector、`vm.SourceTextModule` に依存するプログラムには制約があります。`--max-old-space-size` は QuickJS の割り当て全体に対する上限です。
- ICU のバージョンによってロケールのデータや結果が異なります。例外のスタックには QuickJS の書式が残る場合があります。
- `vm` で実行するコードも含め、信頼できるアプリだけを実行してください。`tests/isolation` の読取制限は独立性を調べる試験専用です。

比較範囲は [独自試験](../tests/compare.py)、[アプリ試験](../tests/apps/README.md)、[公式試験の登録表](../tests/upstream/selection.json)で確認できます。
公式ファイルを実行できなかったケース、比較結果が異なったケース、ブラウザと V8 の実行結果は区別して報告します。

## 既知の実装差と診断契約（R3）

- **外部 Latin1 文字列（`TestLatin1External`）**: QuickJS の `JSString` は文字配列を構造体末尾にインライン保持するため、`native/addon_values.h` の `node_api_create_external_string_latin1` / `utf16` は Node-API 仕様どおりコピーして `*copied = true` を返し、`finalize` を即時実行します。V8 のゼロコピー外部文字列を前提とする上流 `test/js-native-api/test_string/test.js`（`TestLatin1External`）は未達（FAIL）として別集計します。
- **`Function.prototype.toString`**: 組み込み関数（`Object`・`Array`・`Math.sin` 等）および通常関数は Node.js v26.15.0 と一致しますが、bound 関数は QuickJS 由来で `"function bound <name>() { [native code] }"` を返します（Node v26 は `"function () { [native code] }"`）。
- **診断ビルド（`make diag` / `NM_DUMP_LEAKS=1`）**: 終了時に `node-mbt: uv_loop_close returned <rc> (<reason>)`（成功時は `0 (OK)`）および QuickJS リーク時の構造化タグ `nm-leak: gc_type=... ref=... id=... origin=... detached=... val_tag=... mod_id=... idx=...` と `nm-leak: summary total=... truncated=...` を `stderr` へ出力します（ヒープアドレスや秘匿情報は含みません）。通常版（`dist/node-mbt`）では無効です。
