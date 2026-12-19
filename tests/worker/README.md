# Worker とスレッド間通信の比較

Linux x64 向けにルートで `make -j4` を実行します。
`NODE26` は Node.js v26.15.0 の実行ファイル、`NODE_SOURCE` は同版のソースを展開したディレクトリです。
アプリ試験には [固定した npm 依存](../apps/README.md)を使います。

```sh
out=$(mktemp -d)
python3 -B tests/worker/run.py --node "$NODE26" --out "$out/cases.json"
python3 -B tests/worker/official.py --node "$NODE26" --official "$NODE_SOURCE" --out "$out/official.json"
python3 -B tests/worker/apps.py --node "$NODE26" --out "$out/apps.json"
python3 -B tests/worker/limits.py --out "$out/limits.json"
```

最初の 3 本は両方の実行ファイルに同じ JavaScript を渡し、終了状態と標準出力、標準エラーを記録します。
差が残る場合は試験コマンドが終了コード 1 を返します。各コマンドは独立して実行できます。
公式試験では [マニフェスト](upstream.json) にあるファイルの SHA-256 を照合し、
未改変のテストとヘルパーを一時ディレクトリに複製します。
`node:test` の実行時間と警告行のプロセス ID は毎回変わるため比較時に除き、記録には原文を残します。

- `cases/` は転送元の無効化、失敗時の巻き戻し、共有メモリ、非同期待機、中断、ロック、CPU 時間を検証します。
  `worker-buffer.cjs` は起動時のデータと 24 回の往復で、共有領域、同じ領域を見る複数のビュー、
  転送元の無効化、終了コードを確かめます。
  `public-port.cjs` は Worker 本体とデータ用ポートの参照状態を別々に検査し、
  子が通信ポートを閉じた後も標準出力を最後まで受け取れるかを検証します。
  `filehandle.cjs` は同じファイルを親、子、親の順に書き込み、Worker 終了後にも親が操作できることを確認します。
  `resizable.cjs` と `shared-growth.cjs` では、伸長可能なバッファの複製・転送後に
  固定長ビューと長さに追従するビューの違い、Worker 間の拡張と `Atomics` の読み書きを検証します。
- `execargv.cjs` は評価文字列、CommonJS ファイル、ES モジュール、データ URL の読み分けと
  `--input-type` の制約を比較します。`environment-options.cjs` と `process-options.cjs` は
  親の起動時設定、後から変更した `NODE_OPTIONS`、Worker 固有の `execArgv` の優先関係を確かめます。
- 公式試験には 1 万回のポート転送、メッセージを連続送信しながらタイマーが進むこと、
  Web API の配信順、TypeScript の評価、例外時の終了処理を含めています。
- `apps.py` は Jest Worker、workerpool、Pino と thread-stream、ESLint、Prettier を実行します。
  workerpool は 2 スレッドで 6 件のバイナリを移動し、各処理の進捗通知、転送元の無効化、
  失敗したジョブの後の再利用と両スレッドの終了を検査します。
  CLI の生成物やログの内容を比較します。ESLint の警告に付くプロセス ID は比較時のみ正規化します。
- `limits.py` は独立版専用です。起動、初期データの読み込み、実行中のメモリ不足とスタック上限を調べます。
  加えて `budget.c` をビルド時の QuickJS ソースとコンパイルし、GC 後の次回起動しきい値を測ります。
  `limits.cjs` は V8 とメモリ管理方法が違うため、Node.js 用の差分試験には含めていません。

## 既知の差

- QuickJS は単一のヒープを使います。`maxOldGenerationSizeMb` は起動時を含む QuickJS の割り当て上限です。
  `maxYoungGenerationSizeMb` は次の GC までに許す増分の上限です。
  ネイティブの全割り当てやプロセス全体の常駐メモリに対する制限は提供しません。
  `getHeapStatistics()` は `node:v8` と共通の 5 項目を返します。
  `codeRangeSizeMb` の正の指定、`getHeapSnapshot()`、`startCpuProfile()`、`startHeapProfile()` は未対応です。
- 伸長可能な `SharedArrayBuffer` は作成時に最大長までアドレス空間を確保します。
  各バッファの長さは符号付き 32 ビット整数の範囲に制限されます。
- 公式の `test-worker-execargv.js` では警告の発生箇所と終了コードが一致しても、呼び出し元の
  内部スタックに各ランタイムのモジュール名や行番号が入ります。これらは出力差として残します。
- [broadcast.cjs](cases/broadcast.cjs) では NUL 以降も含めた名前で宛先を区別します。
  Node.js v26.15.0 では NUL より前の名前が同じチャネルにもメッセージが届きました。
- [locks.cjs](cases/locks.cjs) では待ち要求の `AsyncLocalStorage` を維持します。
  対照では直前の保有者のコンテキストで待ち要求のコールバックが実行されました。
- [locks-release.cjs](cases/locks-release.cjs) では同期例外の後や Worker の強制終了後も保有ロックを回収します。
  対照では同期例外の直後に保有記録が残り、強制終了後の待ち要求は観測時間内に解決しませんでした。
