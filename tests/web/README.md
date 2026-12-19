# Web API と Performance の差分試験

リポジトリのルートから実行する。実 TCP ではループバックの動的ポートを使用する。Node.js v26.15.0 のソース展開先を指定すると、SHA-256 を照合した上流のテストも原文のまま実行する。

```sh
export NODE26=/path/to/node-v26.15.0/bin/node
python3 tests/web/run.py --out /tmp/node-web.json
python3 tests/web/run.py --official /path/to/node-v26.15.0 --official-loopback \
  --out /tmp/node-web-upstream.json
```

- `--official` は WebSocket、EventSource、Headers、Fetch のモック、Web Storage、Performance のテストを追加する。`--official-loopback` は実際に待受を行うリソース計測と、子プロセスがリダイレクト失敗後に終了する試験を追加する。
- ログには実行時の標準出力・標準エラーと終了コードを残す。比較時に置換するのは上流の Fetch モックと Web Storage が `node:test` で報告する所要時間だけ。自前の HTTP 試験は OS が選んだポートを除いたパスを比較する。multipart は各リクエストの境界を読み取り、本文との整合性を検証する。
- ループバックの待受が禁止される環境では HTTP 試験を未実行とする。上流 ESM テストの共通ヘルパーがネットワークインターフェース一覧を取得できない場合も、対象 API の成功には含めない。
- WebSocket クライアントと別プロセスの ws サーバーをつなぐ試験は `python3 tests/apps/run.py ws` にある。HTTP アダプターと組み合わせたフォーム、分割送信、圧縮応答の試験は同じランナーの `hono` と `axios` を使う。
- `eventsource.mjs` は `--experimental-eventsource` で起動し、UTF-8 文字の途中での分割、改行、コメント、イベント名、複数行、再接続、最後の ID、受信中の中止、形式エラーを検査する。Worker での無効化と警告イベントも確認する。
- `eventsource-http.mjs` はループバック上で 307、gzip 圧縮したイベント、ID 付き再接続、204、サーバー停止までを確かめる。
- `websocket-dispatcher.mjs` はメモリ上の Duplex で WebSocket の HTTP/1.1 Upgrade、403、分割テキスト、ping と pong、診断チャンネル、ref と unref を照合する。フレームの受信上限は 128 MiB、分割数は 131,072 が上限で、Dispatcher からさらに小さくできる。WebSocket の HTTP/2 接続は対象外。
- `dispatcher.mjs` は接続先をメモリ上の Dispatcher v2 に限定し、リクエストの複製、307 の再送、分割した UTF-8 本文と gzip 応答、重複する Set-Cookie、中止と送信エラーを検証する。実 TCP の試験とは分けて集計する。
- `performance.nodeTiming` はプロセスの初回起動時刻を Worker と共有する。互換用の `v8Start` は QuickJS の `JS_NewRuntime` 呼び出し直前、`environment` は最初の `JS_NewContext` 完了時、`bootstrapComplete` はランタイムの初期化完了時を実測する。経過時間は単調時計、イベントループの待ち時間とカウンターは各スレッドの libuv から取得する。
- `gc-observer.mjs` では、明示的な GC と通知の解除、Worker との分離を調べる。独立版は QuickJS の自動・明示収集でオブジェクトの循環参照を走査した実時間を測り、全体走査を `NODE_PERFORMANCE_GC_MAJOR` として通知する。V8 固有の世代別・増分回収は行わない。
- `histogram.mjs` は `node:perf_hooks` で補正記録、分位数、リセット、CBOR の全バイトと再読み込み、同期・非同期の `timerify` を照合する。親と 2 個の Worker が共有するヒストグラムの合計と各値の頻度も比較する。上流候補には、時間と件数の両方で区切るスライド窓、履歴の差分、遅延の計測と MessageChannel 経由の共有を含めている。
- `storage.mjs` は sessionStorage の UTF-16LE キー順、メソッドと同じ名前のキー、10 MiB 制限、失敗時に古い値が保持されること、Worker 間の分離と QuotaExceededError 複製を試す。
- `fixtures/storage-file.cjs` は別々の一時ディレクトリで両方の CLI を起動し、次の起動で互いの SQLite ファイルを読み込む。両方の書き込み、再読、更新、Worker 共有、上限到達、削除を順に検証する。DB の内容は独立した読み取り専用接続でキー・値のバイト列、保存量、スキーマ版を記録する。ファイル未指定時の警告と `--no-webstorage` も確認する。
