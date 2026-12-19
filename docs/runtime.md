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
| npm | ネットワークを制限したローカルパッケージの install、ci、pack |

```sh
SEMVER="$(dirname "$NODE26")/../lib/node_modules/npm/node_modules/semver/bin/semver.js"
dist/node-mbt "$SEMVER" -r '^1.0.0' 2.0.0 1.4.0 1.0.0
dist/node-mbt "$SEMVER" -r '^3.0.0' 2.0.0
```

最初のコマンドは `1.0.0`、`1.4.0` を各行に表示し、終了コードは 0 です。
次は標準出力が空で、終了コードは 1 です。

## 実行時の制約

- Linux x86-64 が検証対象です。`path.win32` は Windows パスの文字列処理を提供します。
- TCP と UDP の待受けはループバックとポート 0 に制限しています。`net.Server.listen(path)`、既存のソケット記述子の引き取り、UDP マルチキャストには未対応です。
- TLS と暗号処理には OpenSSL を使います。証明書検証を無効化する使い方や、ホスト名の不一致をカスタム検査関数で受け入れる使い方には対応していません。
- `child_process.fork` は JSON メッセージの IPC を提供します。V8 固有の `advanced` 形式や OS ハンドルの受け渡しには未対応です。切断と送信が競合する場合のイベント順と到達数に差があります。
- `.node` アドオンの ABI、V8 のスナップショット、Inspector、`vm.SourceTextModule` に依存するプログラムには制約があります。`--max-old-space-size` は QuickJS の割り当て全体に対する上限です。
- ICU のバージョンによってロケールのデータや結果が異なります。例外のスタックには QuickJS の書式が残る場合があります。
- `vm` で実行するコードも含め、信頼できるアプリだけを実行してください。`tests/isolation` の読取制限は独立性を調べる試験専用です。

比較範囲は [独自試験](../tests/compare.py)、[アプリ試験](../tests/apps/README.md)、[公式試験の登録表](../tests/upstream/selection.json)で確認できます。
公式ファイルを実行できなかったケース、比較結果が異なったケース、ブラウザと V8 の実行結果は区別して報告します。
