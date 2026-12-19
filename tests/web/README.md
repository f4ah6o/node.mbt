# Fetch と Performance の差分試験

リポジトリのルートから実行する。実 TCP ではループバックの動的ポートを使用する。Node.js v26.15.0 のソース展開先を指定すると、SHA-256 を照合した上流のテストも原文のまま実行する。

```sh
export NODE26=/path/to/node-v26.15.0/bin/node
python3 tests/web/run.py --out /tmp/node-web.json
python3 tests/web/run.py --official /path/to/node-v26.15.0 --official-loopback \
  --out /tmp/node-web-upstream.json
```

- `--official` は WebSocket、Headers、Fetch のモック、Performance のテストを追加する。`--official-loopback` は実際に待受を行うリソース計測と、子プロセスがリダイレクト失敗後に終了する試験を追加する。
- ログには実行時の標準出力・標準エラーと終了コードを残す。比較時に置換するのは上流の Fetch モックが `node:test` で報告する所要時間だけ。自前の HTTP 試験は OS が選んだポートを除いたパスを比較する。multipart は各リクエストの境界を読み取り、本文との整合性を検証する。
- ループバックの待受が禁止される環境では HTTP 試験を未実行とする。上流 ESM テストの共通ヘルパーがネットワークインターフェース一覧を取得できない場合も、対象 API の成功には含めない。
- WebSocket クライアントと別プロセスの ws サーバーをつなぐ試験は `python3 tests/apps/run.py ws` にある。HTTP アダプターと組み合わせたフォーム、分割送信、圧縮応答の試験は同じランナーの `hono` と `axios` を使う。
- `dispatcher.mjs` は接続先をメモリ上の Dispatcher v2 に限定し、リクエストの複製、307 の再送、分割した UTF-8 本文と gzip 応答、重複する Set-Cookie、中止と送信エラーを検証する。実 TCP の試験とは分けて集計する。
- `performance.nodeTiming` はプロセスの初回起動時刻を Worker と共有する。互換用の `v8Start` は QuickJS の `JS_NewRuntime` 呼び出し直前、`environment` は最初の `JS_NewContext` 完了時、`bootstrapComplete` はランタイムの初期化完了時を実測する。経過時間は単調時計、イベントループの待ち時間とカウンターは各スレッドの libuv から取得する。
- `histogram.mjs` は `node:perf_hooks` で補正記録、分位数、リセット、CBOR の全バイトと再読み込み、同期・非同期の `timerify` を照合する。親と 2 個の Worker が共有するヒストグラムの合計と各値の頻度も比較する。上流候補には、時間と件数の両方で区切るスライド窓、履歴の差分、遅延の計測と MessageChannel 経由の共有を含めている。
