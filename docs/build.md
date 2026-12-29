# Linux x86-64 でのビルドと検証

## 必要なツール

Ubuntu 24.04 で使った MoonBit は `moon 0.1.20261207`、`moonc v1.0.0-rc2+ca74ebe6d` です。
`moon` と同じインストール先に `include/moonbit.h`、`lib/core`、Native ランタイムが必要です。
`make` が見つけた `moon` がシンボリックリンクの場合は、実際のツールチェーンのルートを `MOON_HOME` に指定してください。

| 用途 | Ubuntu のパッケージまたはコマンド |
| --- | --- |
| 取得とビルド | `build-essential`（C++20 対応コンパイラーを含む）、`binutils`、`python3` 3.12、`perl`、`curl`、`ca-certificates` |
| TLS、HTTP/2、圧縮、国際化 | `libnghttp2-dev`、`libbrotli-dev`、`libzstd-dev`、`libicu-dev` |
| 回帰試験 | `openssl`、`strace`、Google Chrome または Chromium、npm 同梱の Node.js v26.15.0 |

`make deps` が HTTPS で取得するファイルは次の 4 個です。
オフラインで再ビルドする場合は、空のチェックアウトの `.deps/` に同名で置いてください。
ダウンロード元と照合する SHA-256 は [scripts/dependencies.py](../scripts/dependencies.py) に固定しています。

- `quickjs-0.2.4.zip` から QuickJS の C ソースを取り出します。
- TLS 有効時は `openssl-3.5.10.tar.gz` から OpenSSL を静的ビルドします。
- `wasmtime-v51.0.2-x86_64-linux-c-api.tar.xz` から Wasmtime のヘッダーと静的ライブラリを取り出します。
  アーカイブと `libwasmtime.a` の SHA-256 をそれぞれ照合します。
- `node-v26.15.0.tar.xz` から Chromium zlib、SQLite、libuv 1.52.1 の C ソースとヘッダーを選んでビルドします。
  CommonJS 字句解析用の merve もこのアーカイブから取り出し、C++20 でビルドします。
  Node-API の公開ヘッダーと Amaro の SWC バインディングも同じアーカイブから取得します。
  比較試験では npm と公式のテストファイルを一時ディレクトリに取り出します。

## 独立版の作成

プロジェクトのルートで実行します。

```sh
moon version --all
make -j4 all browser
env -i PATH=/nonexistent LANG=C.UTF-8 TZ=UTC dist/node-mbt -p '2 ** 10'
ldd dist/node-mbt
```

式の出力は `1024` です。
実行時に必要なのは `dist/node-mbt`、動的ローダーと共有ライブラリ、実行するアプリとその依存です。
証明書の検証やタイムゾーンの取得には OS のデータも使います。

## 比較試験

対照は [Node.js v26.15.0](https://github.com/nodejs/node/tree/d818f1a89471e73fe9d139b743784b7a9d24224c) です。
標準の Linux x64 配布物にある `bin/node` と `lib/node_modules/npm/node_modules/semver` を使います。
試験専用の `tests/apps` 以下で `npm ci` を実行すると、そのディレクトリの `node_modules` が作り直されます。

```sh
export NODE26=/path/to/node-v26.15.0-linux-x64/bin/node
"$NODE26" --version
(cd tests/apps && npm ci --ignore-scripts --no-audit --no-fund)
(cd tests/addon/packages && npm ci --ignore-scripts --no-audit --no-fund)
make test-js
make test
make test-upstream
```

| コマンド | 対象 |
| --- | --- |
| `make test-js` | MoonBit の JS ターゲットの単体試験 |
| `make test-core` | 独立版の起動、モジュール、非同期処理、子プロセス、CLI |
| `make test-apps` | 固定した実パッケージと HTTPS、WSS |
| `make test` | 各 API、実通信、依存監査、最小環境、ブラウザを含む統合試験 |
| `make test-upstream` | `tests/upstream/selection.json` に登録した公式ファイル全体 |

`make test` は `tests/apps/node_modules` がある場合に追加パッケージを、ブラウザ版をビルドした場合に Chrome を検証します。
常に同じ範囲を測るには、上記の手順で両方を準備してください。
ネイティブ拡張の比較では、ローカルにビルドした C の試験用モジュールと、Linux x86-64 向けの公開バイナリを使います。
[拡張のテスト](../tests/addon/run.py)は、パッケージの版、ファイルのハッシュ、動的依存を検査し、拡張から返された値と終了時のファイルを比較します。
公式試験は独自の試験と別に集計します。
Node-API の公式試験は `addon-upstream.json` で確認できます。
一部のテストが失敗しても `make test-upstream` を個別に実行できます。

起動したサーバーはループバックの動的ポートを使います。
TLS は試験ごとの一時証明書で検証します。
子プロセスのパイプ、ローカルソケット、`strace` の利用にはホスト側の実行権限が必要です。
`tests/isolation` は Linux Landlock で読めるファイルを制限し、`tests/apps/npm_guard.c` は Landlock ABI 4 以降で TCP 接続も制限します。

## 出力の読み方

`bash tests/scripts_smoke.sh` の最初の行に結果のディレクトリが表示されます。
各 JSON に起動引数、終了コード、標準出力と標準エラー、比較対象の副作用を残します。
エラーを起こす入力では、対照と同じエラーや終了コードが得られた場合に PASS とします。

`audit/` と `semver-audit/` には、リンクマップ、オブジェクト一覧、動的依存、シンボル表、`execve` などの記録が入ります。
`trace.status` が `UNAVAILABLE` のときは実行時のプロセス監査を確認できていません。
`isolation.json` は最小読取環境の結果です。
アプリ試験に同じ semver 入力があるため、通常の独立版の件数に重ねて加算しません。

## 一括検証

依存パッケージの準備後は `make verify` でビルド、MoonBit の単体試験、通常の統合試験と公式試験を順に実行します。
既知の差や未実行項目がある場合も後続の試験を実行し、最後に非ゼロで終了します。
表示されたディレクトリの `verification.json` に各コマンドの終了コード、出力ファイル、実行ファイルのハッシュと集計が入ります。
ブラウザと最小環境の結果は独立版の件数に含めません。

## 診断ビルドの分離と単一通常版検証（R3）

- 通常ビルドは `make -j4 all`（出力: `dist/node-mbt`、`NM_DUMP_LEAKS=0`）に固定し、診断ビルドは `make -j4 diag`（出力: `dist/node-mbt-diag`、`NM_DUMP_LEAKS=1`）へ分離しています。`Makefile` は `build/flags.stamp` でフラグ切替を自動検知し、通常版と診断版でオブジェクトを再利用しません。`make dist/node-mbt NM_DUMP_LEAKS=1` は明示エラーで拒否されます。
- `python3 scripts/verify.py --prebuilt`（または `NM_VERIFY_SKIP_BUILD=1`）で、事前にビルドした単一の通常版 `dist/node-mbt` を再ビルドせずに `make verify` へ通し、前後の SHA-256 とバイト数の一致を `verification.json` へ記録できます。
- CI（`.github/workflows/verify-dsh-host.yml`）では `build-normal` → `verify-dsh-host` / `verify-full-suite` → `evaluate-adoption` の 4 ジョブ構成で単一通常版の SHA-256 を全段照合し、`integration-evidence.json`（`schemaVersion: 1`）を生成します。採用用 `node-mbt-binary` は全必須検査（`node.host.roundtrip`・`node.host.cleanExit`・`node.verify`）が PASS かつハッシュ一致の場合のみ公開します。
