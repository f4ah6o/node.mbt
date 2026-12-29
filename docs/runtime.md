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
非同期の stdio 配列では任意の1か所に IPC を割り当てられます。追加の pipe は双方向で、spawnSync の追加出力は output の同じ添字に入ります。
stdio 配列の上限は4,096要素です。プロセスごとの FD 上限も適用されます。
子の net.Socket({ fd }) が取り込めるのは、3以上で exec 時に引き継いだ接続済みの無名 UNIX ソケット対の端点に限ります。
ファイルに転送した標準出力と標準エラーには Writable を使い、パイプには Socket を使います。標準出力の低水準の書き込みは引き続き同期式です。
`--stack-size` と `--stack_size` は主ランタイムの QuickJS スタック上限を KiB 単位で設定します。指定できる値は 64 から 4096 までで、Worker のスタックには別の制限を使用します。
`uid` と `gid` は実 ID と実効 ID の両方に一致する値だけを受け付けます。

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
python3 tests/compare.py --node "$NODE26" --out /tmp/node-mbt-loader.json options hooks typescript resolution
```

`node:module.registerHooks` は同期の解決と読み込みを両形式に適用します。
`--experimental-test-module-mocks` で `node:test` のモジュール差し替えを有効にできます。
`NODE_OPTIONS` から指定できる引数は `process.allowedNodeEnvironmentFlags` にあります。

### CommonJS と ESM の相互運用

同期的な ESM を `require()` すると、通常はモジュール名前空間を返します。
既定のエクスポートがあり、`__esModule` を自分で公開していない場合は、`__esModule: true` を追加した名前空間になります。
名前付きエクスポートの変更は `import()` 側と共有されます。`"module.exports"` を公開した ESM ではその値を直接返します。
トップレベル `await` のあるグラフには `import()` を使ってください。
`--experimental-print-required-tla` を指定すると、`require()` の失敗時に `ERR_REQUIRE_ASYNC_MODULE` の
`topLevelAwaitLocations` から URL、行番号、列番号とソース行を取得できます。
評価前に解析するため、未実行の分岐内の `await`、`for await`、`await using` も含みます。
`--trace-require-module=all` で最初の該当する読み込みを警告し、`no-node-modules` では
呼び出し側が `node_modules` 配下のものを除きます。
スタックの `node:internal/node.mbt/` は組み込みアダプターを指し、行番号はこのリポジトリの
`lib/` 以下に対応します。未捕捉例外の末尾にある互換対象のバージョン表示は
`--no-extra-info-on-fatal-exception` で無効にできます。

CommonJS を ESM からインポートすると、`default` と `"module.exports"` は実行後の `module.exports` を参照します。
ほかの名前は実行前にソースと再エクスポートを解析して決め、評価時の値を保持します。
動的に付けたプロパティは既定のエクスポート経由で読み取れます。
リンク中に作成された CommonJS モジュールは `require.cache` に `loaded: false` で現れます。
先に別の依存先から `require()` された場合も同じレコードで一度だけ実行します。

### テキストと JSON のインポート

`--experimental-import-text` を指定すると、ファイルと `data:` URL を UTF-8 のテキストとして読み込めます。
例えば `import body from './page.html' with { type: 'text' }` で内容が文字列になります。
同じ JSON ファイルに対して `type: 'json'` を指定すれば解析結果を、`type: 'text'` を指定すれば元のテキストを取得できます。
キャッシュは解決後の URL と型の組み合わせで共有し、同じファイルを異なる型で読み込んでも混同しません。
動的な `import()` では、同期フックの解決と読み込みが呼び出し中に行われ、モジュール本体はその後に評価されます。

`data:` URL はモジュール、`fetch`、Web Worker で同じバイト列にデコードします。
クエリはデータに含め、フラグメントを除きます。パーセントエスケープをバイトに戻してから、
必要に応じて Base64 をデコードします。

### フックとパッケージ解決

`module.register()` の読み込みフックで独自の URL スキームを扱えます。
フックの返す `ArrayBuffer` とビューの基になるバッファは、転送可能な場合に呼び出し元へ転送されます。
転送元でも使うバッファは `markAsUntransferable()` で指定します。
共有バッファは `SharedArrayBuffer` のまま渡す場合とビューを渡す場合で転送の可否が変わります。

`--experimental-package-map=map.json` で、ファイルの位置に応じてパッケージ名ごとの
依存先を指定できます。最初のパッケージ解決時にマップを読み込みます。
`url` はマップの実体を基準にした相対 URL または `file:` URL です。
例えば次の設定では、`app/` 内のコードが `require('draw')` や `import 'draw'` を使うと
`lib/draw/` の `package.json` に従って解決します。

```json
{
  "packages": {
    "app": { "url": "./app", "dependencies": { "draw": "renderer" } },
    "renderer": { "url": "./lib/draw" }
  }
}
```

パッケージの範囲が重なるときは読み込み元に最も近いものを選びます。
宣言にないパッケージ名で `node_modules` を検索し直すことはありません。
組み込みモジュールや相対パスの読み込みは通常どおりです。
この機能はファイルシステムのアクセスを制限する機構ではありません。

`node:module` の `register()` と `--loader` は非同期フックを専用 Worker で実行します。
Node.js v26.15.0 と同様に `register()` は非推奨です。新しく同期フックを定義する場合は `registerHooks()` を使えます。
非同期フックが CommonJS のソースを返した場合、そのモジュールの `require.resolve()` は同期フックを経由してから非同期の解決結果を受け取ります。
権限モデルを必要とするローダーの実行は未対応です。

`findPackageJSON(specifier, base)` ではパッケージ名とファイル URL を区別します。
CommonJS の `NODE_PATH` には複数のディレクトリを指定でき、`--no-global-search-paths` で起動時のグローバル検索を無効にできます。
組み込みモジュールの既存の名前付きエクスポートを更新するには `syncBuiltinESMExports()` を呼び出します。新たに加えたプロパティは名前付きエクスポートとして追加されません。

ワークスペース内のシンボリックリンクを解決するときは、起動ファイルと依存先を個別に指定できます。
`--preserve-symlinks` は依存先、`--preserve-symlinks-main` は起動ファイルのリンク名を保持します。
環境変数 `NODE_PRESERVE_SYMLINKS` と `NODE_PRESERVE_SYMLINKS_MAIN` はそれぞれ値 `1` で有効になります。
同じファイルでも保持したパスが異なると、別々に読み込まれます。npm の `.bin` から起動する場合、起動ファイルを実体のパスに戻さないと相対参照が失敗することがあります。

```sh
python3 tests/apps/run.py --node "$NODE26" --runtime dist/node-mbt linked
```

### 仮想ファイル上のアプリケーション

通常版では `--experimental-vfs` で `node:vfs` を有効にします。メモリー上のファイルはマウント先から `fs`、CommonJS、ESM で読み込めます。
同期、コールバック、Promise の各 API は [ファイル比較試験](../tests/fs/) で個別に確認できます。

```sh
dist/node-mbt --experimental-vfs --input-type=module -e '
  import { create } from "node:vfs"
  import { pathToFileURL } from "node:url"
  const volume = create()
  volume.writeFileSync("/main.mjs", "export const value = 6 * 7")
  const root = volume.mount()
  try { console.log((await import(pathToFileURL(root + "/main.mjs"))).value) }
  finally { volume.unmount() }
'
python3 tests/apps/run.py --node "$NODE26" --runtime dist/node-mbt jiti vfs vfs-real
python3 tests/fs/run.py --node "$NODE26" --runtime dist/node-mbt vfs-remount vfs-mounted-esm
```

パッケージと `node_modules` の上位探索はマウントのルートで終わります。CommonJS では別途グローバル検索も有効です。
マウント解除後はその層の既存のモジュールを検索対象から外します。取得済みの名前空間やモジュール間の参照のため、QuickJS の旧モジュール定義はコンテキストの破棄まで保持します。

`create(provider)` では `VirtualProvider` の独自実装や `MemoryProvider` のサブクラスもマウントできます。
プロバイダーにはマウント内のパスが渡ります。たとえば `fs.readFileSync(root + '/data', 'utf8')` は
`readFileSync('/data', 'utf8')` を呼びます。モジュール読み込みでは CommonJS が UTF-8 を指定し、
ESM は符号化を指定せずにバイト列を読み取ります。パスやパッケージの検索結果はキャッシュされることがあります。
解除時にそのマウントの CommonJS パスキャッシュも破棄します。

```sh
python3 tests/fs/run.py --node "$NODE26" --runtime dist/node-mbt vfs-custom-provider vfs-custom-fd vfs-custom-resolve
```

`RealFSProvider` は実ディレクトリをルートとするボリュームです。書き込みは実ファイルにも反映されます。
ファイルを開いた後に名前が変わった場合も、元の記述子を使い続けます。
メモリー上の変更を分離するときは、`ComposableProvider` の上層を `MemoryProvider` にして、下層に `RealFSProvider` を指定します。

```sh
python3 tests/fs/run.py --node "$NODE26" --runtime dist/node-mbt vfs-real-fd vfs-real-overlay vfs-real-tree
```

実ディレクトリを使う場合、ルート外へのシンボリックリンクをたどる操作は拒否します。
リンク先を検査するタイミングと実際の操作の間に変更が入る可能性があります。信頼できるディレクトリで使ってください。
仮想ファイルシステムはアプリを隔離する仕組みではありません。仮想ファイルからのネイティブ拡張の実行は未対応です。

#### ディレクトリや ZIP をそのまま起動する

`--vfs-load` は `package.json` の `main` または `index.js` を含むディレクトリや ZIP を起動します。
アプリのオプションは `--` の後に指定します。`process.argv[1]` は指定したソースの絶対パスです。
`__filename` や `import.meta.url` はマウント内のファイルを指します。

```sh
dist/node-mbt --experimental-vfs --vfs-load=./app -- --verbose
dist/node-mbt --experimental-vfs --vfs-load=./app.zip -- --verbose
python3 tests/apps/run.py --node "$NODE26" --runtime dist/node-mbt vfs-dir vfs-zip
```

ソースはコマンドラインで一度だけ指定できます。`NODE_OPTIONS` では `--experimental-vfs` を有効にできますが、`--vfs-load` を指定すると起動に失敗します。
`--require` と `--import` で事前に登録したプロバイダーを新しい順に調べ、その後に組み込みのプロバイダーを試します。
ZIP は拡張子に依存せず、読み取り専用で開きます。Worker は継承したソースを再マウントし、自身の起動ファイルを読み込みます。

### ファイルのストリームイテレーター

`--experimental-stream-iter` で `FileHandle` の `pull()`、`pullSync()`、`writer()` が使えます。
読み取りは反復開始時、書き込みは writer の作成時にハンドルをロックします。
非同期の書き込みが個別に失敗しても、後続の書き込みとロックは維持されます。
`start` を指定した場合、キューに入れた書き込みの範囲は途中でキャンセルしても詰めません。
`end()` や `fail()` で writer を解放します。

仮想ファイルのハンドルには OS のファイル記述子がありません。Node.js v26.15.0 と同様、
イテレーターは作成できますが、実際に読み書きすると `EBADF` になり、同期書き込みは
`false` を返します。仮想ファイルには `readFile()` や `writeFile()` などの通常のメソッドを使えます。

### 環境ファイル

`--env-file=ファイル` は起動時に環境変数を読み込みます。複数のファイルに同じキーがあれば後の値を採用します。親から渡された値は空文字列でも維持します。
`--env-file-if-exists` では、ファイルが見つからないときに標準エラーに通知して処理を続けます。
起動時に読み込んだ `NODE_OPTIONS` は通常の許可リストに従います。設定ファイルは信頼できるものを使用してください。
node.mbt ではスクリプト名より前のオプションだけを起動設定として読みます。Node.js v26.15.0 がスクリプト引数内の同名の指定も探索する場合には差があります。
`process.loadEnvFile(path)` は実行中に未設定の変数を追加します。パス省略時はカレントディレクトリの `.env` を読み、起動オプションは再処理しません。
文字列の解析だけを行う場合は `node:util` の `parseEnv` が使えます。

## ネイティブ拡張

`require()` と `process.dlopen()` は Node-API の C ABI を使う拡張を読み込みます。
`--no-addons` で読み込みを止められます。
拡張にはプロセスと同じ権限があるため、信頼できるものだけを使用してください。
[比較試験](../tests/addon/run.py)では bufferutil、utf-8-validate、Snappy の公開エントリーポイントから実際に `.node` が選ばれたことも確認します。
V8 と Node.js の C++ ABI、`RTLD_GLOBAL` と `RTLD_DEEPBIND` を要する拡張には未対応です。
Node-API の外部 Latin-1 文字列と外部 UTF-16 文字列は、呼び出し元が提供した変更不可の領域を参照し、`copied=false` を返します。
空文字列の領域は作成中に解放します。空でない文字列のファイナライザーは所有するスレッドのキューから実行し、終了時に残る参照も解放します。
ビルド後に `make test-external-strings` で外部領域の参照と解放を直接検査できます。

### オプトイン互換モード（`--node-mbt-compat=dsh`）

既定では無効で、明示的に `--node-mbt-compat=dsh` を指定した場合のみ有効になります。
通常のモジュール解決後に `node-addon-require-builtin@0.1.10` の公開エントリー（`lib/index.js`）に厳密一致した読み込みだけを純粋な互換実装に切り替え、ネイティブ `.node` を読み込まずに DeepSeek Harness（DSH）起動・HMR 向けの限定的な内部モジュールを提供します。

- 診断トレース: `--node-mbt-compat-trace=<file>` で互換選択・`requireBuiltin` 呼び出し・`dlopen` イベントを JSONL で記録できます。
- 起動用 5 モジュール: `internal/modules/cjs/loader`、`internal/modules/esm/loader`、`internal/modules/helpers`、`internal/modules/esm/utils`、`internal/modules/esm/resolve`
- HMR 用 3 モジュール: `internal/bootstrap/realm`（`internalBinding('modules')` のみに限定）、`internal/modules/package_json_reader`、`internal/modules/esm/module_map`（実 `ResolveCache`）
- 既定モード、`--no-addons` によるネイティブ拡張の拒否、および公開 Node-API 経路の挙動は変更しません。

## プロセスと警告

[プロセス](../lib/process.js) の終了時は、通常終了と明示的な `process.exit()` のどちらでも `exit` リスナーが設定した最終的な `exitCode` を使います。
明示的な終了では `process.reallyExit` を呼びます。未捕捉例外をアプリが処理したときはイベントループを継続し、中断した次の tick とマイクロタスクをコールバックの境界で再開します。

[警告](../lib/warnings.js) は次の tick で `warning` イベントとして届きます。
`--no-warnings` は既定の出力を止め、アプリが登録したリスナーには通知します。
`--disable-warning` では警告名かコードを指定できます。`--redirect-warnings=ファイル名` または `NODE_REDIRECT_WARNINGS` はファイルへの追記を指定し、開けないときは標準エラーへ出力します。
`--no-deprecation` は非推奨の警告を抑止します。`--throw-deprecation` は非推奨の警告を次の tick で例外として送出します。

通常ビルドでは、メインスレッドで `process.env.TZ` に IANA のタイムゾーン名を設定すると、既存の Date の現地時刻、新たに作る Intl.DateTimeFormat、Temporal.Now の既定のゾーンが切り替わります。
既存のフォーマッターは作成時のゾーンを使い続けます。タイムゾーンの別名、過去の時差や夏時間の規則はシステムの ICU のデータにも依存します。
この処理はランタイム内の設定を更新します。ネイティブ拡張が直接参照する libc の環境は変更しません。

```sh
python3 tests/compare.py --node "$NODE26" --out /tmp/node-mbt-options.json options rejections
python3 tests/upstream/run.py --node "$NODE26" --group process --out /tmp/node-mbt-process.json
```

## タイマーと非同期コンテキスト

[タイマー](../lib/timers.js) の予約、期限順の取り出し、イベントループを維持する参照数は [MoonBit のスケジューラー](../src/runtime/scheduler.mbt) で管理します。
`setTimeout()` と `setInterval()` は Timeout、`setImmediate()` は Immediate を返します。Timeout には `refresh()` と数値への変換があり、両方の種類で `ref()`、`unref()`、`hasRef()`、`[Symbol.dispose]()` が使えます。
遅延時間の NaN と負数に対する警告は、通常のタイマーと Promise 版で共有し、それぞれ最初の1回だけ発行します。32ビット符号付き整数の上限を超えた場合は毎回警告します。

`node:timers/promises` のタイマーと scheduler.wait は AbortSignal と ref 指定に対応します。中断時は AbortError の cause に中断理由が入ります。
非同期コンテキストは既定で有効です。`--no-async-context-frame` では AsyncLocalStorage の従来形式でタイマーに値を関連付けます。CLI、NODE_OPTIONS、Worker の execArgv で切り替えられます。

```sh
python3 tests/compare.py --node "$NODE26" --out /tmp/node-mbt-async.json async
python3 tests/upstream/run.py --node "$NODE26" --group timers --out /tmp/node-mbt-timers.json
```

## 同期 I/O の追跡

`--trace-sync-io` を指定すると、起動時のスクリプトと直後の nextTick・Promise の処理を終えてから、同期 API の利用を標準エラーに表示します。
`--no-trace-sync-io` で無効にできます。環境変数 NODE_OPTIONS と Worker の execArgv でも指定できます。
ファイル操作、プロセスの同期起動、暗号処理の同期ジョブ、圧縮処理で利用します。内部のフレームとソース位置には実行エンジンによる違いがあります。
非同期の読み書きを調べるには `--trace-event-categories=node.fs.async` を使います。一括のファイル操作では、個々のシステムコールではなくジョブ単位で開始と終了を記録します。

## 暗号処理と非同期ジョブ

通常版の `node:crypto` は OpenSSL のプロバイダーを使います。`getHashes()` に出る別名や `getFips()` の値は有効なプロバイダーに依存します。
`pbkdf2` と `hkdf` は引数の部分ビューを含めて呼び出し時に入力を確保し、libuv のワーカープールで処理します。コールバックは呼び出し元のイベントループで実行します。
`pbkdf2Sync` は Buffer、`hkdfSync` は ArrayBuffer を返します。非同期版の成功コールバックの第2引数も同じ型です。
HKDF の info は最大 1,024 バイトで、出力長はダイジェストの長さの 255 倍までです。QuickJS の ArrayBuffer 上限を超える長さはネイティブ整数に変換する前に拒否します。

[Cipheriv と Decipheriv](../lib/crypto_stream.js) は、OpenSSL の EVP コンテキストをインスタンスごとに持ちます。
`getCiphers()` と `getCipherInfo()` は使用中のプロバイダーから方式、別名、モード、鍵長などを取得します。
`update()` と `final()` のほか、Transform ストリームとしても利用できます。復号中の出力は、認証が成功するまで信頼できません。
認証付き暗号では `final()` の正常終了を確認してから平文を利用してください。CCM の復号は空のメッセージでも `update()` の呼び出しが必要です。
CryptoKey の利用時には、生成・インポート時に指定した AES の方式と encrypt または decrypt の用途を確認します。

乱数の生成にも OpenSSL を使います。`randomFill` はビューの内部のオフセット、長さ、要素幅を使い、処理結果は所有元のループで反映します。長さゼロのコールバックは同期的に実行します。
`randomInt` では、読み出し中のバッファと非同期の補充先を分けています。Web Crypto の `getRandomValues` は共有・サイズ変更可能なバッファを受け付けず、1回の呼び出しで 65,536 バイトまで処理します。
ハッシュをストリームとして読み終えたあとも、公開メソッドの `digest()` から1回だけ結果を取得できます。HMAC で同じ処理をすると空の結果を返します。

`scrypt` と `scryptSync` は OpenSSL の実装に処理を渡します。オプションの別名と競合、必要なメモリーの上限を渡す前に検証します。
`createPrivateKey` は PEM と DER を読み込みます。暗号化された鍵の処理に渡されたパスフレーズだけを使い、端末から入力を求めません。
公開鍵を得るときは公開情報のみを別ハンドルに保持します。

[Web Crypto](../lib/webcrypto.js) では、ダイジェスト、PBKDF2 と HKDF、HMAC、AES、対応する鍵の生成・複製・入出力を実装しています。
AES-GCM と AES-OCB は認証が成功したあとで復号結果を渡します。鍵の利用権限は、JavaScript から変更できる metadata とは別に保存します。
非対称鍵は生成、getPublicKey による公開鍵の取得と SPKI・PKCS8 の出力に対応しています。すべての署名・暗号化・鍵共有の処理をサポートしているわけではありません。
プロバイダーが SHAKE だけに対応する環境での cSHAKE は、関数名とカスタマイズ文字列がいずれも空の場合に限ります。
非抽出の CryptoKey から KeyObject への変換は引き続き拒否します。

```sh
python3 tests/compare.py --node "$NODE26" --out /tmp/node-mbt-crypto.json crypto
```

## SQLite と保存先

`node:sqlite` は SQLite の C API を呼び出します。
[MoonBit](../src/sqlite/statement.mbt) で SQL パラメーターの対応、反復の失効、テンプレート用のキャッシュの順番を管理します。
[比較試験](../tests/sqlite/cases.py) には手動のトランザクション、セッションの変更同期、バックアップとファイルの再オープンが含まれます。

```sh
dist/node-mbt -e "const {Database}=require('node:sqlite'); const db=new Database(':memory:'); console.log(db.prepare('select ? as n').get(42).n); db.close()"
python3 tests/compare.py --node "$NODE26" --out /tmp/node-mbt-sqlite.json sqlite
```

`--no-experimental-sqlite` で公開モジュール `node:sqlite` を無効にできます。
`db.setAuthorizer()` で登録した関数は、同じ接続を閉じて開き直した後も有効です。
解除するには `db.setAuthorizer(null)` を呼びます。
接続が閉じていても `Object.keys(db.limits)` で制限名を列挙できます。
値の取得と変更には開いた接続が必要です。

読み取り専用の仮想テーブルは `db.createModule(name, {columns, rows})` で登録します。
`columns` の各要素には列名 `name` と型 `type` を指定します。
`hidden: true` の列は宣言順に `rows` の引数となり、指定のない引数は `null` です。
`rows` は表示列の値を並べた行を反復できるオブジェクトを返します。
`directOnly: true` にするとビューなどからの間接利用が制限されます。
SQL の `LIMIT` などで処理が途中終了したときは反復子の `return()` を呼びます。
GC による解放中には JavaScript を呼び出しません。

`sessionStorage` は各実行環境のメモリ上にあります。
`localStorage` を使う場合は `--localstorage-file` に専用の保存先を指定します。
`--no-webstorage` で両方を無効にできます。

## VM コンテキスト

`node:vm` の通常のコンテキストは渡されたオブジェクトを保持します。
`var` 宣言と組み込みのプロパティは内側にもあり、外側のオブジェクトとは
削除や列挙の結果が異なる場合があります。内側からの読み取りには外側の
継承プロパティも使えます。`in` と所有プロパティの検査では、外側の
プロトタイプは検索しません。`let` と `const` はコンテキスト内の束縛です。
スクリプトの終了後に呼ぶ関数やタイマーにも、同じオブジェクトの変更を反映します。
`vm.constants.DONT_CONTEXTIFY` はこの仲介を使わない独立したグローバルを返します。

コンテキストの作成時に `microtaskMode: 'afterEvaluate'` を指定すると、
内側の Promise の処理は評価が正常に終わったときに実行され、`timeout` の対象になります。
ハンドラーや then メソッドが別のコンテキストに属する場合はそちらで処理されます。
外側から解決した Promise の続きを進めるには、再度
`vm.runInContext('', context)` などで評価する必要があります。
外から渡した `queueMicrotask` はメインループに登録します。

`compileFunction` は `parsingContext` と `contextExtensions` を参照し、
関数作成後のオブジェクトの変更も反映します。引数名は識別子に限ります。
`Script.createCachedData()` と `produceCachedData` は QuickJS のコンパイル結果を
Buffer で返します。同一コンテキストで最近コンパイルした小さなプログラムや
ランタイム自身が保持している一致するプログラムは再利用します。それ以外は
ソースから再コンパイルしてバイト列を照合します。受け取ったバイト列から
実行可能なコードを読み戻すことはありません。V8 のキャッシュ形式や
異なるソースへのキャッシュの流用、キャッシュの保持期間には互換性がありません。

`vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER` を指定した `Script` と
`compileFunction` は、呼び出し元のコンテキストで Promise を作り、
同じスレッドのメインローダーでモジュールを共有します。
コールバックを指定しない動的 import には
`ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING` を返します。
`--experimental-vm-modules` を有効にすると、`Script`、`compileFunction`、
`SourceTextModule` で呼び出し元ごとの動的 import コールバックを使えます。

同じフラグで `vm.SourceTextModule` と `vm.SyntheticModule` を公開します。
同一コンテキスト内のモジュールを `link()` で再帰的に接続するか、
`moduleRequests` 順に `linkRequests()` で依存先を渡し、ルートで
`instantiate()` を呼び出してください。`evaluate()` が返す Promise は
トップレベルの await を含むグラフの評価を待ちます。合成モジュールは作成時に
リンク済みで、`setExport()` の変更は再エクスポート先にも反映されます。
VM モジュールの識別子はアプリケーションのモジュールキャッシュとは独立しています。
JavaScript の VM モジュールにはソース段階のオブジェクトがないため、
これらを `import source` の依存先にすると `ERR_SOURCE_PHASE_NOT_DEFINED` になります。
WebAssembly のソース段階の読み込みや `breakOnSigint` には対応していません。

WebAssembly を含むビルドでは、`codeGeneration.wasm: false` により
新たなモジュールのコンパイルを禁止します。バイト列の検証と既にコンパイルした
モジュールのインスタンス化は許可されます。利用可能な命令はメイン側の実装と同じです。

`filename`、`lineOffset` と `columnOffset` を実行位置に反映します。
`displayErrors` によるソース表示は、例外発生時に独自の `stack` getter を
呼び出さずに処理します。内部フレーム、構文解析時の文言や列位置、
V8 固有の機能には差があります。VM をアクセス制限の目的に使わないでください。

## 実行時の制約

- SQLite の防御モードは常時有効です。外部拡張の読み込みを無効にしてビルドしているため、`enableLoadExtension(false)` は使用できますが、`allowExtension: true`、拡張の有効化と読み込み、`enableDefensive(false)` は未対応です。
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

- 外部文字列をキーにしたとき、V8 は内部化に伴い元の領域を早期に解放する場合があります。QuickJS の解放時期は参照の寿命に依存します。
- **`Function.prototype.toString`**: 組み込み関数（`Object`・`Array`・`Math.sin` 等）、通常関数、bound 関数は Node.js v26.15.0 と一致します。bound 関数の `name` プロパティは `"bound <name>"` のままですが、`toString()` は Node.js と同じく無名の native 関数として表示します。
- **診断ビルド（`make diag` / `NM_DUMP_LEAKS=1`）**: 終了時に `node-mbt: uv_loop_close returned <rc> (<reason>)`（成功時は `0 (OK)`）および QuickJS リーク時の構造化タグ `nm-leak: gc_type=... ref=... id=... origin=... detached=... val_tag=... mod_id=... idx=...` と `nm-leak: summary total=... truncated=...` を `stderr` へ出力します（ヒープアドレスや秘匿情報は含みません）。通常版（`dist/node-mbt`）では無効です。

## PR #5 の `main` (`b9b8969d`) からの差分検証記録

- **`lib/http.js` (`onEnd`)**: `!state.responses.length` 条件の削除により、`server.httpAllowHalfOpen === false`（既定）ではクライアント FIN 受信時に遅延レスポンス待ちでも `socket.end()` を呼ぶ挙動へ揃えています。Node.js（v22.23.5 実測）でも `httpAllowHalfOpen=false` の遅延応答は空応答、`httpAllowHalfOpen=true` の場合のみ `200 OK` / `DELAYED_OK` が返ることを確認済みです（`tests/integration/http_readline_parity.test.mjs`）。
- **`lib/readline.js` (`persistHistory`)**: 既存履歴ファイルに対する強制 `file.chmod(0o600)` を削除しました。新規作成時の `fs.open(..., 'a+', 0o600)` は維持しつつ、既存ファイル（例: `0o644`）への追記では元権限を保持します（Node.js 実測と一致、`tests/integration/http_readline_parity.test.mjs`）。
- **`native/host.c` (`dispose`)**: `uv_loop_close(&e->loop)` の戻り値を破棄せず、非ゼロ時は通常版でも `stderr` に `node-mbt: uv_loop_close returned <rc> (<reason>)` を明示出力します（失敗を隠しません）。`NM_DUMP_LEAKS=1` 時のみ `0 (OK)` も記録します。
- **`scripts/quickjs.py`**:
  1. `Function.prototype.toString()` の native 書式を単一行 `() { [native code] }` へ調整。
  2. モジュール再リンク時に `var_refs[mi->var_idx]` を上書きする前に旧 `JSVarRef` を解放しリークを解消（`tests/integration/quickjs_link_retry_probe.c` で 7 ケース検証）。
  3. `DUMP_LEAKS` と `nm-leak:` / `nm-relink:` 出力は `NM_DUMP_LEAKS=1`（`make diag`）限定にし、QuickJS 本体の終了時 assertion は一切抑制・削除しません。
- **`Makefile` / `scripts/moon_build_artifact.py`**: 単独チェックアウトと親 `moon.work` ワークスペースの両方で、`moon build --target-dir <checkout>/_build --output-json` が返す実 artifact パスを検証して取り込みます。親 `_build` や旧診断ビルドの混入を防ぎます。

