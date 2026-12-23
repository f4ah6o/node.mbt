# path と nodecute、emoon、DeepSeek Harness の検証

Linux x64 でリポジトリ直下から実行する。独立版、生成した JavaScript、
nodecute で作った Node.js、emoon の各結果は別に数える。Node.js の対照は
v26.15.0 に固定し、すべてのテストで同じ対照を使う。

## 独立版と生成モジュール

ビルド済みの `dist/node-mbt` を使う。以下の `NODE26` を対照の絶対パスに置き換える。

```sh
export NODE26=/path/to/node-v26.15.0-linux-x64/bin/node
export PYTHONDONTWRITEBYTECODE=1
work=$(mktemp -d)
moon test --target js src/path --target-dir "$work/moon"
python3 tests/path/run.py --node "$NODE26" --output "$work/standalone.json"
python3 tests/integration/path_module.py "$work/path.cjs"
python3 tests/path/run.py --node "$NODE26" --library "$work/path.cjs" --output "$work/generated.json"
```

単体の CJS ファイルは独立版と同じ `src/path` と `lib/path.js` を使う。
独立版のテストでは `require('node:path')` などの組み込み名の同一性も調べる。
`--library` では組み込み名への登録に関する 1 件を対象にしない。
`--official /path/to/node-v26.15.0` を独立版のコマンドに追加すると、
展開済みの配布ソースにある `test/parallel/test-path*.js` を変更せずに実行する。
`status` は小さな比較、`official_counts` は公式ファイルの内訳、
`overall_status` は両方を考慮した結果を示す。

この実装では既定の `path` に POSIX 版を割り当てる。`path.win32` は Linux で
文字列処理を比較し、Windows 実機でのファイルアクセスは未検証。
`matchesGlob` の括弧のネストには深さ 32、
ブレース展開と globstar の親ディレクトリ分岐にはそれぞれ 4096 の上限を設けた。
名前付き文字クラスには JS エンジンの Unicode 分類を使う。
比較対象には Node.js 同梱の [minimatch 10.2.6](https://github.com/nodejs/node/tree/d818f1a89471e73fe9d139b743784b7a9d24224c/deps/minimatch)
（[Blue Oak Model License 1.0.0](https://github.com/nodejs/node/blob/d818f1a89471e73fe9d139b743784b7a9d24224c/deps/minimatch/LICENSE.md)）
の挙動も含めた。パターン照合の実装は `src/path/glob.mbt` にある。

## nodecute と emoon

試験に使ったツールは Python 3.12、MoonBit v1.0.0-rc2、moon 0.1.20261207、
GCC 13、GNU make と binutils、CMake 3.28、Ninja 1.11、git、curl、tar、xz。
Node.js のビルド要件に加え、emoon のリンクには X11、EGL、GLESv2、
xkbcommon、Pango、GLib、fontconfig、FreeType、OpenSSL、zstd の開発用ファイルが必要。
MoonBit の依存は Mooncakes から解決できる環境か、取得済みのキャッシュを使う。
V8 は 2 回別々にビルドするため、作業用ディスクと時間に余裕を持つ。

```sh
python3 tests/integration/fetch.py "$work/sources" --dsh
python3 tests/integration/nodecute.py --work "$work" --node "$NODE26" --jobs 5
```

`sources.json` にアーカイブ URL と SHA-256 を固定している。ローカルの検証済み
アーカイブを `--archives DIR` で指定してもよい。
DSH の実アプリを使わない場合は `fetch.py` の `--dsh` を省略できる。
`nodecute.py` は既定で次の処理を順番に実行する。
個別に実行する場合は `--step` を必要な回数だけ指定する。

| 処理 | 実行内容 |
| --- | --- |
| `prepare` | nodecute の実 CLI で `cute-emoon` と `replace = ["path"]` 付きプロファイルを作り、同じ機能設定を照合する。生成 JS の比較も実行する |
| `configure` | 置換なしを `baseline/`、置換ありを `replacement/` に新規展開する。既存ディレクトリを上書きしない |
| `compile` | それぞれのツリーで `make -j5 V=0` を実行する。ジョブ数は `--jobs` で変えられる |
| `js2c` | 生成した C++ 内の path ソースを復元し、変更対象外の組み込みコードと設定のハッシュを保存する |
| `stage` | emoon のマニフェストを作り、thin archive を通常の静的ライブラリに展開する |
| `embed` | 実際の libnode で C++ のスモークプログラムと emoon 本体をリンクする |
| `test` | 3 本の実行ファイルの組み込みソース、呼び出し、公式テスト、IPC、emoon の実エントリーポイントを確認する |
| `loader` | 依存のない CJS と ESM、最小の `app.exit` と例外で、エントリー実行前の失敗を切り分ける |
| `contexts` | ネイティブ IPC テストのビルド、Preload と Renderer の structuredClone 試験を実施する |

途中から片側のテストを再実行する場合の例を示す。

```sh
python3 tests/integration/nodecute.py --work "$work" --node "$NODE26" \
  --variant replacement --step test --step loader --step contexts --output "$work/retest"
python3 tests/integration/loopback.py --work "$work" --node "$NODE26" \
  --out "$work/local" --headless
```

- `config.gypi` の差分は `node_js2c_override_file` だけを許す。
  `configure` と `make` の PATH を共通にして自動検出の差を避ける。
  再構成する場合は新しい作業ディレクトリを使う。
- emoon は gpui 0.10.9 では `set_visible` が不足するため、固定した 0.10.10
  を `moon.work` に含める。上流の Linux ビルドスクリプトで実行ファイルの
  出力先にだけワークスペース名を加える。マニフェスト生成には
  `scripts/build_libnode.mbtx` の本体をそのまま使い、emoon の依存と同じ
  `moonbitlang/x@0.5.9` でビルドする。
- `probe.cjs` は `process.binding('natives').path` の SHA-256 と V8 の実際の
  `path.resolve` 呼び出しスタックを別々に確認する。置換版では生成した MoonBit の
  `resolve` フレームが必要。スタックを採取した後は直ちに元の `process.cwd` を戻す。
  emoon の `native/libnode_shim/src/emoon_node_shim.cpp` には
  `libnode:24.22.3` という表示が固定されている。実行時のバージョン確認には
  同じバイナリの Node モードで取得した `process.version` と `process.versions.v8` を使う。
- `ELECTRON_RUN_AS_NODE=1` と通常の `--app-dir` は別の経路。
  `emoon-app/` は後者で内蔵の electron モジュール、相対 ESM、createRequire、
  POSIX と Win32 のパス処理を試す。GUI を使うテストはここには含めない。
- `--step loader` の `*.loader.json` に最小のソースと実行マーカーの有無を記録する。
  `--app-dir` では、emoon の `cmd/emoon/main_loader_dir.mbt` がファイル URL を
  動的に import する。v26.15.0 の `lib/internal/modules/esm/utils.js` にある
  `importModuleDynamicallyForEmbedder` は組み込みモジュールのみを扱うため、
  この経路はファイルの実行前に `ERR_UNKNOWN_BUILTIN_MODULE` で止まる。
  終了コードが同じ 1 でも、マーカーがなければ `app.exit(7)` や例外の成功と数えない。
  `app-bundled` は引数なしの組み込みアプリをウィンドウ無効で起動し、
  `normal_entry.mjs` の後半が要求するログを調べる補助試験。対話起動は未実行。
- VM 試験は、同じ emoon の既存テストをまず公式 Node.js で実行する。
  `fetch_post` は仮想プロトコルのハンドラーに GET と POST を送り、
  Renderer と Main 間のヘッダーと本文の受け渡しを調べる。
  比較時点の `main_loader_ipc` と `main_loader_authority` では組み込み
  ローダーが electron ファクトリの `node:child_process` を拒否する。
  `preload_document` と `web_request` は期待するソース文字列が見つからない。
  対照で失敗した試験も両ビルドで実行し、結果に残す。
  `vm` は各ファイルの合否、`vm_comparison` は対照と比較した結果を示す。
  対照の失敗は `REFERENCE_FAIL` とし、双方が成功したときに標準出力と標準エラーを照合する。
  `svg_parser` では処理時間の実測値 `largeElapsedMs` だけを照合から除外した。
  10,000 件の要素と 3,000 ms 未満の条件は上流テストが判定し、実測値は出力に残る。
- 上流の `test_hosted_node_ipc.sh` は v24.22.3 専用。v26.15.0 のヘッダーで
  同じ `window_callback.cpp` を個別にビルドすると `Context::GetIsolate` と
  `WindowCalls::snapshot` の呼び出しで失敗し、`main_reply.mjs` は未実行となる。
  `prepare` で実行する上流の `scripts/test_owner_reply.sh` は、FFI で受け取った
  返信の保持をスタブで調べる単体試験。V8 の実行結果には含めない。
  `structured_clone.mjs` は v24 固定の配置を参照するためスキップされる。
  `clone-native` はこのファイルの C++ 部分をそのまま v26 でコンパイルし、
  実際の静的ライブラリで走らせた結果。上流テストの合否とは別に記録する。
- 上流の `verify_nodecute_libnode.mjs` は 127.0.0.1 の動的ポート、Worker、
  サブプロセス、IPC を使う。IPC の Gate 2 は模擬ホストとのプロトコル試験。
  `loopback.py --headless` では上流の `run_suite.mjs`、`main_exit.mjs`、
  `node_mode_reentry.mjs` も実行する。さらに上流の `ws_loopback.mjs` を
  対照、nodecute、C++ スモーク、emoon の各ランタイムで実行する。
  この試験はローカルの WebSocket で日本語を往復し、正常な切断まで確認する。
  ソケット作成や子プロセスの制限で
  `EPERM` となる場合は、ループバックと子プロセスを許可した端末で実行する。

## 独立 CLI からの emoon 単体試験

`prepare` が終われば、V8 のビルドを待たずに上流の同じ VM テストを実行できる。
各試験で `PATH` に置く `node` は実行中のランタイムへの一時リンクだけである。
QuickJS の結果は `standalone-vm.json` に集計し、V8 版と分けて扱う。

```sh
python3 tests/integration/standalone.py --work "$work" --node "$NODE26" \
  --runtime dist/node-mbt --output "$work/standalone-vm"
```

## V8 版の実パッケージ比較

上の `embed` 完了後に、[独立版と同じテスト](../apps/README.md)から
semver、Commander、YAML、TypeScript、Prettier、Acorn、Marked、ESLint、
webpack、Babel、Terser、PostCSS、Electron ASAR を実行する。任意の追加ステップで、
各構成の CLI、C++ スモーク、emoon 本体の計 6 本を V8 として測る。
後者 2 本は `ELECTRON_RUN_AS_NODE=1` を使う。
用意済みの依存があれば `npm ci` は省略し、`--modules DIR` で指定できる。

```sh
(cd tests/apps && npm ci --ignore-scripts --no-audit --no-fund)
python3 tests/integration/nodecute.py --work "$work" --node "$NODE26" --step apps
```

`--app-group` は複数指定できる。追加分は別の出力先を使い、基本の 13 グループの
記録を残す。下の 2 本目にはループバック接続が必要である。

```sh
python3 tests/integration/nodecute.py --work "$work" --node "$NODE26" --step apps \
  --output "$work/apps-extra" --app-group vue --app-group svelte --app-group protobuf \
  --app-group rollup --app-group mocha --app-group kysely
python3 tests/integration/nodecute.py --work "$work" --node "$NODE26" --step apps \
  --output "$work/apps-network" --app-group express --app-group ws --app-group hono \
  --app-group fastify --app-group socketio --app-group axios --app-group undici \
  --app-group node-fetch --app-group react --app-group graphql
python3 tests/integration/nodecute.py --work "$work" --node "$NODE26" --step apps \
  --output "$work/apps-ui" --app-group hydrate
```

- `hydrate` は React の JSX と Vue の単一ファイルコンポーネントを webpack でビルドし、
  サーバーが生成した HTML を LinkeDOM で読み込む。クライアント側の初期化後にボタンの
  要素が保たれることと、クリックで値が 42 から 63 に変わることを調べる。
  実ブラウザでの試験とは別に数える。
- `cute-emoon` は `--without-sqlite` を使う。Kysely の TypeScript コンパイルと、
  生成物が `node:sqlite` を読み込む段階の結果を区別する。
- Mocha の `--parallel` は workerpool が子プロセスを起動する。
  emoon の `native/libnode_shim/src/emoon_node_shim.cpp` は
  `node::Start` の前に `ELECTRON_RUN_AS_NODE` を環境から削除するため、
  そのまま起動した子は通常のアプリ起動経路に入る。
- protobuf のヘルプと引数エラーは実行ファイル名で変わる。通常の判定を残したまま、
  同じバイナリを一時的に `node` という名前で使う追加診断を実行できる。

```sh
python3 tests/apps/program_name.py --node "$NODE26" --as-node \
  --runtime "$work/replacement-runtime/moon/native/release/build/f4ah6o/emoon/cmd/emoon/emoon.exe" \
  --out "$work/replacement-emoon-renamed.json"
```

## 無改造の DSH CLI と Desktop ホスト

`prepare` で展開済みの emoon と、`fetch.py --dsh` で取得した DSH と pnpm を使う。
DSH の依存を取得できる環境で次を実行する。読み取り専用の pnpm ストアから
復元する場合は、メタデータもある環境で `--offline-store DIR` を追加する。

```sh
python3 tests/integration/dsh.py --work "$work" --node "$NODE26" \
  --build --standalone dist/node-mbt --output "$work/dsh-standalone"
python3 tests/integration/dsh.py --work "$work" --node "$NODE26" \
  --variant baseline --variant replacement --lifecycle --output "$work/dsh-pair"
```

`--build` は空の作業先で 1 回だけ指定する。DSH の lockfile を確認し、
上流の `build:lib:host` と同じ TS エントリー、コンパイラ、Desktop バンドル処理を実行する。
ビルド後の `apps/cli/lib/bin.js` を各ランタイムへ直接渡し、ヘルプ、版、
引数不足、6 種の既定プロファイルの YAML 出力、ダミーの追加設定の反映を照合する。
各回に空の `DSH_HOME` と `DSH_AGENTS_HOME` を作る。出力中のランダムな
一時ディレクトリ名だけを同じ記号に置き換え、作成ファイルの相対パスと SHA-256 も比較する。

`--lifecycle` は追加の実行試験。ローカルのテスト用プラグインだけを含む
プロファイルを起動し、ロード完了と終了処理をファイルで確認する。
単独で再実行するにはビルド後に `--standalone dist/node-mbt --lifecycle` を使う。
この経路は DSH が Node.js の内部モジュールをネイティブアドオンで読むため、
QuickJS 版で未対応の `.node` に到達する。設定出力の成否とは分けて記録する。
`dsh-addon.json` にアドオンのビルド形式、動的依存、DSH が要求する内部モジュールの
ソース行を保存する。バイナリ中のシンボル名だけでは実行時に使われたかは判定できない。
`*.dsh-exports.json` は各実行ファイルが直接公開する Node-API 名と、
アドオンの動的な未定義シンボルの一致数を記録する。共有ライブラリは集計対象外。
上流の本体は `cmd/emoon/moon.pkg` で `-rdynamic` が指定されており、
CMake のスモークプログラムとは公開されるシンボルが異なる。

Desktop ホストの試験は対照、nodecute、emoon で
`apps/desktop-host/lib/index.js` の実プロセスを起動し、
認証前の `starting` から `shutdown-complete` と正常終了までの IPC を調べる。
実行中のユーザーサービス、ログイン、モデル呼び出し、デスクトップには接続しない。

さらにポートの待ち受けが可能な環境では、同じ実プロセスの `ready` までを検証する。

```sh
python3 tests/integration/loopback.py --work "$work" --node "$NODE26" \
  --out "$work/local" --dsh-ready-only
```

一時プロファイルには DSH 自身の WebServer と Connection だけを登録する。
子プロセスとの IPC にだけ一時的な値を渡し、`ready` で返る URL が
`127.0.0.1` かつ動的ポートであることを確認する。画面とルートを追加しないため、
未登録パスの応答は空の 404 を期待する。最後に `shutdown-complete` と終了コードを確認する。
`--headless --dsh-ready` で従来のループバック試験と併せて実行できる。
DSH のビルドと `embed` の両方が必要で、検証するアプリの主要な JS は SHA-256 で固定した。

独立 CLI のみを対照と比べる場合は次を実行する。`prepare` と DSH のビルド後に使え、
V8 の再ビルドは不要。最初に実際の Node 親プロセスから `stdio` の第 4 要素に
`'ipc'` を指定して子を起動し、
子の `process.send` が届くことを確かめる。続いて同じ `ws_loopback.mjs` で
WebSocket の往復を検証する。次に Desktop ホストの起動中の終了と
`ready` までを試す。これらの結果は V8 版と分けて保存する。

```sh
python3 tests/integration/loopback.py --work "$work" --node "$NODE26" \
  --out "$work/standalone-ipc" --standalone-only dist/node-mbt --dsh-ready
```

QuickJS + libuv 版（`libnode` 依存なし）で無改造 DSH の `--lifecycle` および Desktop ホストの `ready` までを検証する場合は、候補バイナリ専用の `--standalone-arg` でオプトイン互換モードを渡す（対照の Node.js v26.15.0 には渡さない）。既定モード（`--standalone-arg` なし）の結果と互換モードの結果は出力先を分けて記録する。各証跡には実際の `argv` と実行ファイルの SHA-256 が記録される。

```sh
python3 tests/integration/dsh.py --work "$work" --node "$NODE26" \
  --output "$work/dsh-compat" --standalone dist/node-mbt \
  --standalone-arg=--node-mbt-compat=dsh \
  --standalone-arg=--node-mbt-compat-trace="$work/dsh-compat/compat-trace.jsonl" \
  --lifecycle
python3 tests/integration/loopback.py --work "$work" --node "$NODE26" \
  --out "$work/loopback-compat" --standalone-only dist/node-mbt \
  --standalone-arg=--node-mbt-compat=dsh \
  --standalone-arg=--node-mbt-compat-trace="$work/loopback-compat/compat-trace.jsonl" \
  --dsh-ready
python3 tests/loader/dsh_compat.py --runtime dist/node-mbt --node "$NODE26" \
  --dsh "$work/dsh"
```

コマンドごとの引数、終了コード、標準出力、標準エラーは
`--output`（省略時は `$work/results`）に保存する。障害を含む検証は
終了コード 1 を返す。比較先の初期化で失敗した場合も元の試験結果を保持する。
両構成の結果をまとめるときは、以下のように出力先を指定する。
別途実施したループバックの結果は元の実行結果と併記する。
`comparison.changes` は個別判定、テスト入力、対象外の組み込みコード、
設定の SHA-256 の相違を列挙する。両側で同じ障害があれば相違には含まれない。
`unchanged_status_fields` にはコマンドと個別ケースの判定が両方入るので、
試験の件数は各プログラムの内訳を参照する。

```sh
python3 tests/integration/status.py --results "$work/results" \
  --local "$work/local" --dsh "$work/dsh-pair" \
  --extra-apps "$work/apps-extra" --extra-apps "$work/apps-network" \
  --extra-apps "$work/apps-ui" > "$work/pair.json"
```

未実施の追加グループは `--extra-apps` を省略できる。指定した場合は同じ実行ファイルを
使ったかどうかも、path 試験時のバイナリと各アプリ試験時のバイナリの SHA-256 で照合する。

## R3 ラウンドトリップ検証・診断分離・統合証跡（`integration-evidence.json` v1）

```sh
export NODE26=/path/to/node-v26.15.0-linux-x64/bin/node
"$NODE26" --test tests/integration/dsh_host_roundtrip.test.mjs tests/integration/integration_evidence.test.mjs
"$NODE26" tests/integration/exit_teardown.mjs "$PWD/dist/node-mbt"
"$NODE26" tests/integration/exit_teardown.mjs "$PWD/dist/node-mbt" --node-mbt-compat=dsh
```

- `tests/integration/dsh_host_roundtrip_lib.mjs` は `nm-leak:` 構造化リーク行、`node-mbt: uv_loop_close returned <rc>`（`0` とエラーの両方を未観測と区別）、`signal === null` の明示要求、`workError === null`、アサーション診断共存の拒否、非負安全整数による要求件数検証に加え、`schemaVersion: 2` のラウンドトリップ証跡を検査します。同一セッションの 2 ターン目、再起動後の履歴順序と再送ゼロ、復元後の追加入力、ストリーミング中断（中断された部分応答、`turn/end` の `aborted`/`user`、最終トークン不在）、中断後の同一セッション再利用、最終再起動後の全履歴と再送ゼロを、会話・タイトル・合計の要求件数と `mockBeforeRestart`・`mockBeforeFinalRestart`・`mockSummary` の整合まで確認します。旧 v1 形式の要約は合格しません。
- `tests/integration/integration_evidence.mjs` は 4 担当共通契約 R3（`schemaVersion: 1`、`checks[].id`: `node.host.roundtrip` / `node.host.cleanExit` / `node.verify`）の JSON を生成し、成功・失敗・診断ビルド失敗・ハッシュ不一致の 4 経路で採用可否（`adoptionAllowed`）を判定します。
- 採用判定を通らない成果物は `classification: "diagnostic-only"` として扱い、`node-mbt-binary` として公開しません。
