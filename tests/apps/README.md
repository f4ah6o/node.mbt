# 実パッケージの差分試験

比較対象は Node.js v26.15.0（[上流コミット](https://github.com/nodejs/node/tree/d818f1a89471e73fe9d139b743784b7a9d24224c)）。Python 3.10 以降を使う。リポジトリのルートで独立版をビルドしてから実行する。

```sh
export NODE26=/path/to/node-v26.15.0/bin/node
python3 tests/apps/run.py --out /tmp/semver.json semver
(cd tests/apps && npm ci --ignore-scripts --no-audit --no-fund)
python3 tests/apps/run.py --out /tmp/real-apps.json
```

- 最初の試験は Node.js 同梱の semver 7.8.6 を直接実行する。配布版に npm がない場合は、同じ版のソースを展開して `--semver /path/to/node-v26.15.0/deps/npm/node_modules/semver` を付ける。パッケージ全体を相対パス順に並べた SHA-256 一覧のハッシュを照合してから起動する。
- 他の依存はこのディレクトリの `package-lock.json` で固定している。既存の隔離インストールを使う場合は `--modules /path/to/node_modules` を指定できる。実行時に npm は不要。
- グループは `semver commander yaml tsc express ws hono prettier acorn marked eslint webpack fastify babel socketio axios terser postcss asar undici node-fetch react vue svelte protobuf rollup mocha jiti vfs vfs-real vfs-dir vfs-zip linked bindings mapped sources kysely graphql hydrate router` から複数指定できる。無指定では全グループを実行する。対照側だけを試す場合は `--reference-only` を付ける。比較未実施の結果は PASS に含めない。
- Electron 互換の別実行ファイルを Node モードで比較する場合は `--runtime /path/to/emoon --as-node` を指定する。両方の子に `ELECTRON_RUN_AS_NODE=1` を渡し、結果の `mode` を `run-as-node` として独立版と区別する。
- `fixtures` は両ランタイムに共通の利用例と入力。semver、yaml、tsc、Prettier、Acorn、Marked、ESLint の CLI は配布されたエントリーポイントを使う。tsc は生成した JavaScript も各ランタイムで実行し、型エラー時に出力ファイルが生成されなかったことも比較する。Marked は明示した設定で HTML を出力し、ESLint は違反検出と `--fix-dry-run` による修正結果も試す。
- `express/memory` は HTTP メッセージ、`ws/memory` はフレーム、`hono/fetch` は fetch ハンドラーをメモリ上で試す。`wire` は Duplex 上で HTTP の生バイト列をサーバーに渡す。Hono の `wire` と `tcp` はともに `@hono/node-server` を読み込む。`express/gzip` は圧縮した JSON の POST、`ws/deflate` は圧縮拡張を合意した接続での受信を、それぞれ Duplex 上で試す。
- TypeScript は宣言ファイルとソースマップの出力も比較する。ESLint と Prettier はそれぞれ `--fix` と `--write` で一時ファイルを修正した後、再チェックと実行を行う。
- webpack と webpack-cli は静的結合、動的 import による分割、依存ファイルの欠落、`--mode production` での最小化を試す。生成ファイル全体と SHA-256、ビルド成功時の実行結果を比較する。依存欠落時の診断文では実行ごとに変わる一時ディレクトリのみ置換する。
- Express と Fastify の `body-errors` は Duplex 経由で不正な JSON、未対応の文字セットやメディア型、サイズ超過、正常な投稿を順に送る。400・415・413 の診断と 201 への復帰を比較する。
- Hono の `transfer` は複数の値とバイナリファイルを含む multipart、192 KiB の分割アップロード、分割した gzip 応答をメモリ上で試す。メモリ上では明示的に gunzip し、実 TCP の `transfer-server` と `transfer-client` では Fetch の自動展開を試す。比較対象の Node.js をそれぞれクライアント側・サーバー側に固定し、反対側を比較する。
- Fastify は `inject`、`wire`、実 TCP の各経路で GET・POST・404 を比較し、`schema` で必須フィールドがない本文を送って 400 を確認する。`tracing` では正常な応答と 500 の診断イベントを比較する。
- Babel は CLI に設定ファイルと preset-env を渡してクラスのプライベートフィールドとオプショナルチェーンを変換し、生成したコードとソースマップを比較してからコードを実行する。未知オプションと構文エラーの診断も比較する。
- Terser は CLI で JavaScript を圧縮し、変数名の短縮、ソースマップ、生成後の実行結果を比較する。構文エラーは API が返す位置と、CLI の標準エラーに含まれるスタック全体の両方を比較する。
- PostCSS は CLI の標準入力、ファイル出力とソースマップ、構文エラーを比較する。構文エラー中の一時ディレクトリのみ比較時に置換する。`postcss/bundle` は webpack から PostCSS と Autoprefixer を使い、CSS Modules のクラス名を JavaScript に渡す。抽出した CSS とバンドル全体の SHA-256、バンドルの実行結果を比較する。
- `graphql` は GraphQL Yoga と GraphQL.js を使う。変数を含む問い合わせ、更新後の再読み取り、不正なフィールドや型の拒否、404、ファイルの取り込みと購読を試す。メモリ内の Fetch、Duplex を通る HTTP、別プロセスからの実 TCP を区別する。実 TCP ではサーバーとクライアントを交互に比較対象の Node.js に固定する。購読には `--experimental-eventsource` で EventSource を使い、3 個の通知と完了、接続の終了を確認する。
- `rollup` は `@rollup/wasm-node` の CLI を使い、遅延 import を含む ES モジュールの分割、プラグインを登録した設定からの CommonJS 出力、ソースマップ、未使用の export の除去を確認する。生成物は両ランタイムで実行し、不足する export の診断も比較する。Linux では任意依存の `fsevents` は導入されない。
- `mocha` は CLI の TAP レポーターで CommonJS と ESM、非同期テスト、スキップ、失敗、対象ゼロを検査する。`--parallel` では 2 個のワーカーが一時ディレクトリに自分の ID と PID を記録し、相手の値と異なることを確認する。子プロセス間通信が使える環境を要する。
- `rollup/missing` と `mocha/failure` は終了コード 1 とエラー内容に加え、実装由来のスタックフレームもそのまま比較する。スタック表示だけの差も DIFF に含む。
- `kysely` は TypeScript でテーブルを定義し、Kysely のクエリ構築専用モードで生成した SQL とパラメーターを `node:sqlite` で実行する。主キー違反後のロールバック、結合と集計、未知のカラムに対する型エラーを確かめる。Kysely の SQLite ドライバーを介した接続はこの試験に含まない。
- `protobuf` は `@grpc/proto-loader` の実 CLI に複数ファイルの定義を渡す。出力された TS ファイル群を照合し、利用側のコードを `tsc --strict --noEmit` で検査する。同期・非同期で読み込み、バイト列、繰り返しフィールド、64 ビット整数、oneof を直列化して復元する。RPC 接続はこのグループに含めない。
- この CLI のヘルプと出力先を省いた場合の使用法では、yargs が実行ファイル名で表示を切り替える。`dist/node-mbt` の先頭行は `node-mbt`、リファレンスは `proto-loader-gen-types.js` となる。通常の実行ではこの 2 件を DIFF として記録する。`python3 tests/apps/program_name.py --out /tmp/protobuf-program-name.json` は同じ独立バイナリを一時ディレクトリに `node` という名前で複製し、ハッシュを照合してから同じ 5 件を別に実行する。結果を通算しない。
- `react` は React DOM の HTML 生成、Node の Writable と Web の ReadableStream、Suspense の待機表示と完了、描画失敗の通知を比較する。Express と組み合わせた `express-wire` はメモリ上の Duplex を使う。`express-tcp` はループバックで GET、分割した JSON の POST、404、停止を別プロセスから確認する。
- `hydrate` は webpack-cli でサーバー用とクライアント用のコードを同時にビルドする。React は JSX を Babel で、Vue は単一ファイルのコンポーネントを vue-loader で変換する。JS、CSS、ソースマップ、サーバー実行後の HTML を全バイトの SHA-256 で比較し、128 KiB を超えるファイルにはサイズも記録する。LinkeDOM で HTML を読み込み、クライアント用コードを実行して、元のボタンが保持されることとクリック後の表示の更新を確認する。実ブラウザでの描画とレイアウトは対象外。
- `router` は React Router のサーバーエントリーとルート定義を使う。パラメーター付きの GET、HEAD、転送、POST、エラー境界、署名付き Cookie とメモリ内のセッションを比較する。`express-wire` と `express-tcp` は同じ Express アダプターを経由し、分割した日本語の入力とストリームで返る HTML、404 を確認する。TCP では終了も確認する。
- `vfs` は `--experimental-vfs` を指定し、インストール済みの Acorn、Commander、YAML の各ファイルをそのままメモリー上に複製する。CLI の標準入力、構文エラー、ESM と CommonJS が同じボリューム内から解決することを検証する。
- `vfs-real` では同じパッケージを試験ごとの一時ディレクトリに複製し、`RealFSProvider` をマウントして同じ入力を実行する。
- `vfs-archive` はメモリー上の仮想ファイルに ZIP を作り、`ZipFile` で開いて別のボリュームにマウントする。未改造の YAML・Acorn の CLI と、Commander を併用する ESM・CJS の混在アプリを、仮想ファイル記述子を通して実行する。
- `vfs-dir` と `vfs-zip` はインストール済みの Acorn と YAML の CLI をアプリの `main` に指定し、`--vfs-load` で起動する。一時ディレクトリと拡張子のない ZIP を使い、引数、標準入力、終了コード、標準出力、標準エラーを比較する。
- `linked` は npm が作る `node_modules/.bin` とリンクされたパッケージディレクトリから YAML、Acorn、TypeScript の CLI を起動する。`--preserve-symlinks` と `--preserve-symlinks-main` を個別に試す。
- `jiti` は配布 CLI、CommonJS、ESM、`--import jiti/register` を使い、列挙型と型専用の import を含む TypeScript の依存を実行する。CLI 引数、再読込時の同一性、使用方法の表示も比較する。各試行で変換キャッシュを共有しない。
- `vue` は非同期の初期化と Teleport を含む同じ画面を文字列、Node ストリーム、Web ストリームで描画する。Vue と Svelte の `compile` は各コンパイラに単一ファイルのコンポーネントを渡し、出力された ES モジュールと CSS の全体を比較し、生成物を別プロセスで読み込んで HTML を確認する。`error` はそれぞれの構文エラー位置と診断を比較する。
- `undici` は `MockAgent.disableNetConnect()` で実通信を禁止し、パッケージの `request` と `fetch`、グローバルの `fetch` を明示的な Dispatcher とプロセス全体の Dispatcher の両方で試す。307 による POST の再送、中止、未登録パスの拒否、未消化リクエストの表も比較する。
- `undici/package-eventsource` と `undici/runtime-eventsource` は同じ MockAgent にパッケージ版と組み込み版の EventSource をそれぞれ接続する。複数行の通知、イベント ID を添えた再接続、204 による終了を確認する。
- `node-fetch` は ESM パッケージを直接読み込み、データ URL の複製と再読拒否、バイナリファイルを含む multipart の往復、ファイル由来の Blob の読み込み・切り出しと ENOENT を検証する。ランダムな境界は本文とヘッダーの一致を確認する。この 2 グループは待受を行わない。
- `@electron/asar` は配布 CLI で小さなアプリを梱包し、一覧表示、単一ファイルの取り出し、全展開、取り出した JavaScript の実行まで試す。アーカイブの全バイトを Base64 と SHA-256 で記録する。通常の梱包と `--unpack`・`--exclude-hidden` を併用した場合の両方で、展開内容を元ファイルと比較する。Electron 本体や GUI の試験はここには含まない。
- Axios は ESM のインターセプター、キャンセル、CommonJS からの data URL、応答サイズ上限、フォームのエンコードを比較する。`form-data` では既知の boundary を指定して全バイトを比較する。実 TCP では Hono サーバーを比較対象の Node.js に固定し、`http` と `fetch` の各アダプターで multipart、分割アップロード、リダイレクト、gzip、404 エラーを試す。
- Socket.IO は `polling-wire` で Duplex を経由してセッション作成、イベントの送受信、確認応答、終了、不明なセッションへの 400 を比較する。実 TCP では WebSocket と HTTP ロングポーリングを個別に選び、2 接続のルーム参加、バイナリと UTF-8 の配信、確認応答を試す。`upgrade` は標準設定で両接続が polling から WebSocket へ移ることを、`denied` はダミーの権限による接続拒否と通知内容を確認する。`server-*` のクライアントと `client-*` のサーバーは比較対象の Node.js で固定する。
- `tcp` と `client-tcp` はループバックの動的ポートを使う。別プロセスのクライアントが送受信し、終了まで確認する。HTTP はステータス、本文、Content-Type、ETag を比較する。`ws/tcp` は Node のクライアントを使い、`ws/client-tcp` は Node + ws のサーバーを使って各ランタイムの WebSocket 送受信を比較する。`ws/client-deflate-*` は Node + ws を相手に圧縮メッセージの断片、途中の ping への応答、連続するバイナリ受信、非圧縮への切り替えを試し、圧縮辞書の再利用とリセットの両方を確認する。待受ポートは OS が割り当てるため比較時のみ置換し、原文は JSON に残す。ポートの利用が禁止された環境では未実行になる。
- レポートに実行コマンド、標準入出力、標準エラー、終了コード、生成物、応答を保存する。テストごとの一時ディレクトリは終了後に削除される。全件の比較成功時のみ終了コードが 0 になる。

- `sources` はテキストのインポート、`fetch`、非同期の読み込みフックを通して UTF-8 の素材を読み込む。YAML、Marked、PostCSS、Acorn で文書やコードを処理し、結果と同一ファイルの再利用を比較する。
- `mapped` はパッケージマップ経由で Acorn、PostCSS、YAML を別名で読み込む。CommonJS と ESM の条件別エントリー、PostCSS からの依存解決、宣言外パッケージへのアクセスエラーを比較する。
- `bindings` では実際の npm パッケージを ESM から読み込み、公開名、`require()` との同一性、Vue のテンプレート変換とサーバー側レンダリング、gRPC のメタデータとメッセージの往復を比較する。外部サーバーへの接続は不要。

## npm 本体のオフライン試験

通常の試験とは別に、Linux x64、Landlock ABI 4 以降と対応する Linux ヘッダー、C コンパイラーを使う。Node.js v26.15.0 の公式ソースアーカイブ `node-v26.15.0.tar.xz`（SHA-256 `b41e7fba2d7ecb25d3a6155bb6a4308023ac1df783e05ae078d3e24340235f4b`）を `.deps/` から読み、照合後に同梱の `deps/npm` だけを一時展開する。展開済みのソースを使う場合は `--npm-root /path/to/node-v26.15.0/deps/npm` を指定する。配布用バイナリに付属する npm とはファイル構成が異なる。原本の全ファイルを相対パス順に並べた SHA-256 一覧を照合してから `bin/npm-cli.js` を変更せず両ランタイムに渡す。

```sh
python3 -B tests/apps/npm_offline.py --out /tmp/node-mbt-npm.json
```

使い捨てのディレクトリ内に既知のプロジェクトと空のユーザー設定・グローバル設定を作り、キャッシュと prefix も明示する。PATH を空にし、ユーザーの環境変数を引き継がず、更新通知、監査、ライフサイクルスクリプトを無効にする。Landlock で TCP の接続と待受を禁止する。読み取り対象は実行ファイル、公式 npm、共有ライブラリ、起動やプロセス情報に必要な最小限のシステムファイル、一時作業先に限る。作業先の外に置いたダミーファイルが読み取り拒否されたことを毎回確認する。保護が設定できない場合は試験を未実行とする。

対象は `pkg` の読み書き・削除と不正引数、`ls` の正常系と依存の欠落、`pack --dry-run` と一時領域への `pack`、ローカルの `file:` 依存だけを含む `install` と `ci`。生成したロックファイル、リンク先、インストール後の JavaScript の実行結果も照合する。アーカイブは圧縮前後の SHA-256 と収録ファイルの内容を照合し、圧縮後だけ異なる場合も差分として残す。`install`・`ci`・`ls` の JSON に現れる一時作業先（`<cwd>`）のみ比較時に置換する。`tarball` は別のローカル依存を `pack` して `install` と `ci` を順に行い、ロックの SHA-512、展開ファイル、実行結果、`ls` の版を確認する。`multi-install` は推移的依存（`pkg-a` → `pkg-shared` および ESM `exports` を持つ `pkg-b` → `pkg-shared`）をまとめて導入し、CJS/ESM 混在実行と `ls --all --json` の構造的依存エッジ（`pkg-a`・`pkg-b` 双方配下の `pkg-shared@2.1.0`）を比較する。`reinstall` はローカル tarball の導入・実行（`v1`）後に `node_modules` を削除して `ci` で再導入し、直後の新鮮なプロセス実行（`v1`）・展開版 `1.0.0`・ロック整合性（`sample-lib-1.0.0.tgz`）・`ls` を検証したうえで、依存パッケージを `1.1.0` へ更新・再 `pack`・`install` した後の再実行（`v2`）とロック整合性（`sample-lib-1.1.0.tgz`）を確認する。`uninstall` は `prepare` 直後に `pkg-a`・`pkg-b` の両方が導入されていることを確認したうえで `pkg-b` を削除し、`package.json`・`package-lock.json`（root dependencies と `packages`）・`ls`・`node_modules`・壊れたシンボリックリンクの有無・`pkg-a` の実行・`pkg-b` の `MODULE_NOT_FOUND` を個別に確認する。全中間フェーズの結果は `reference_failure`・`normalized`・`compare`・JSON レポートに通し、負例ユニットテスト（`tests/apps/test_npm_offline.py`）で欠落や偽陽性を常時検証する。レジストリからの取得や公開は試験しない。
