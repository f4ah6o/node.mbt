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
  [transfer-options.cjs](cases/transfer-options.cjs) は転送リストの読み取り順、例外の優先順位、
  失敗後にバッファが残ることを検証します。[worker-transfer-options.cjs](cases/worker-transfer-options.cjs)
  では Worker の起動時に添字と長さを使って転送対象を決めることを確かめます。
  [transfer-ports.cjs](cases/transfer-ports.cjs) は中断シグナルとストリームを一緒に転送し、
  明示したポートが `MessageEvent.ports` の先頭に並ぶこと、変換ストリームの両側が
  個別のプロパティと同じ参照になること、ロック取得と失敗時の解放を検証します。
  [transfer-lifetime.cjs](cases/transfer-lifetime.cjs) は再転送、読み取りの取り消し、
  書き込みの中止、非同期の `flush`、強制終了時に両方のポートが閉じることを確認します。
  `public-port.cjs` は Worker 本体とデータ用ポートの参照状態を別々に検査し、
  子が通信ポートを閉じた後も標準出力を最後まで受け取れるかを検証します。
  [broadcast-names.cjs](cases/broadcast-names.cjs) は BroadcastChannel の公開名と配送先の違いを調べます。
  `.name` は文字列全体を保持します。配送時は最初の NUL より前の部分を使い、
  対になっていないサロゲートを U+FFFD として扱います。
  [port-close-order.cjs](cases/port-close-order.cjs) と [port-close-drain.cjs](cases/port-close-drain.cjs) は
  `MessagePort.close()` 呼び出し直後の転送拒否、受信キューの同期読み取り、両端の参照状態、
  受信中に閉じた場合のマイクロタスクと `close` イベントの順序を検証します。
  [port-resources.cjs](cases/port-resources.cjs) と [broadcast-resources.cjs](cases/broadcast-resources.cjs) は
  転送前後とブロードキャスト受信時に `async_hooks` や `process` から見えるポートを照合します。
  [realm-close.cjs](cases/realm-close.cjs) は VM 間で 2 回移動したポートの通知、参照順、移動先への配送を、
  [realm-close-gc.cjs](cases/realm-close-gc.cjs) は閉鎖後の非同期リソースの破棄とラッパーの回収を確かめます。
  [vm-import-policy.cjs](cases/vm-import-policy.cjs) はスクリプトと遅延呼び出しでの動的 import の拒否、
  例外の型とコード、変換順、未許可のモジュールが評価されないことを検査します。
  [vm-import-main.cjs](cases/vm-import-main.cjs) は Worker のメインコンテキストで相対パス、
  JSON 属性、組み込みモジュール、モジュールの同一性と警告を比較します。警告の PID だけを正規化します。
  [vm-context-state.cjs](cases/vm-context-state.cjs) は VM 内外での読み書き、変数宣言、削除、
  コールバック実行後の状態を、[vm-context-options.cjs](cases/vm-context-options.cjs) は引数検証と
  getter の呼び出し順を調べます。[vm-context-stack.cjs](cases/vm-context-stack.cjs) は
  例外位置、表示切り替え、遅延呼び出しのフレームを比較します。
  [vm-context-import.cjs](cases/vm-context-import.cjs) は Worker 上の異なる VM での Promise、
  モジュールの同一性と警告を、[vm-context-wasm.cjs](cases/vm-context-wasm.cjs) は
  コンパイル禁止時の既存モジュールの再利用と例外の所属を確認します。
  [vm-module-entry.mjs](cases/vm-module-entry.mjs) と [vm-module-disabled.cjs](cases/vm-module-disabled.cjs)
  は VM モジュールの有効化と Worker への継承を調べます。
  [vm-module-graph.cjs](cases/vm-module-graph.cjs) と [vm-module-phase.cjs](cases/vm-module-phase.cjs)
  は循環依存・再エクスポート・要求の同一性を、[vm-module-loader.cjs](cases/vm-module-loader.cjs)
  はコンテキストや関数ごとの動的 import を比較します。
  [vm-module-gc.cjs](cases/vm-module-gc.cjs) と [vm-module-lifecycle.cjs](cases/vm-module-lifecycle.cjs)
  は GC 後の名前空間、キャッシュ、例外、タイムアウトを検証します。
  [navigator.cjs](cases/navigator.cjs) と [navigator-internal.cjs](cases/navigator-internal.cjs)
  はメインスレッドと Worker での言語・プラットフォーム・ロックの同一性、getter の型検証、
  `--expose-internals` を指定した場合の初期化とプラットフォーム名の変換を検証します。
  [navigator-flags.cjs](cases/navigator-flags.cjs) はグローバルのオン・オフを制御するフラグについて、
  `NODE_OPTIONS` と Worker の `execArgv` による継承と上書きを確認します。
  [web-worker-flags.cjs](cases/web-worker-flags.cjs) は `--experimental-web-worker` の有効化と
  無効化、`process.execArgv` を変更した後も起動時の設定を引き継ぐことを検証します。
  [web-worker-entry.cjs](cases/web-worker-entry.cjs) は classic と module の読み込み、グローバルの型、
  `importScripts()` の解決順、Blob のメディア型とオブジェクト URL の破棄を確認します。
  [web-worker-conditions.cjs](cases/web-worker-conditions.cjs) は一時ディレクトリにパッケージを作成し、
  専用 Worker の import とそこから起動した通常のスレッドの require が選ぶエントリを比較します。
  [web-worker-message.cjs](cases/web-worker-message.cjs) はポートとバッファを往復させ、
  転送リストの評価順、受信側の同一参照、メッセージの順序と転送済みバッファの長さを確かめます。
  [web-worker-lifecycle.cjs](cases/web-worker-lifecycle.cjs) はメッセージ処理中に `terminate()` を呼ぶ場合と
  読み込み失敗時を扱い、終了後もメッセージを検証して転送元を無効にすることを確認します。
  [port-inspection.cjs](cases/port-inspection.cjs) は転送・閉鎖時に `util.inspect.custom` から
  見える参照状態とユーザー属性を、[port-referencing.cjs](cases/port-referencing.cjs) は
  受信開始・停止と `ref()`・`unref()` の呼び出し順、配送中のポート一覧を検証します。
  [port-handlers.cjs](cases/port-handlers.cjs) は `onmessage` の差し替えと同じ関数の別登録、
  `emit()` と `dispatchEvent()` で渡す値を検証します。[port-listeners.cjs](cases/port-listeners.cjs) は
  リスナーの解除、参照状態、引数エラー、登録上限を超えたときの警告を確認します。
  [eventtarget-limits.cjs](cases/eventtarget-limits.cjs) では、作成時のリスナー上限と警告の再発条件を比較します。
  `events.getMaxListeners(port)` は既定値を、`port.getMaxListeners()` はポート固有の上限を返します。
  [eventtarget-dispatch.cjs](cases/eventtarget-dispatch.cjs) は共通の `EventTarget` メソッドとポート固有の
  メソッドを組み合わせ、配信中の追加と解除、`passive`、中断時の処理を検証します。
  [signal-order.cjs](cases/signal-order.cjs) は `AbortSignal.any()` の中断理由と通知順序、
  ポートの参照が外れる時点を比較します。[signal-gc.cjs](cases/signal-gc.cjs) では
  `--expose-gc` と `WeakRef` を使い、使用中のシグナルの保持、参照がなくなった対象の回収、
  中断元を共有するシグナルの重複排除と、中断後に弱参照が削除されることを検証します。
  [util-aborted.cjs](cases/util-aborted.cjs) と [util-aborted-gc.cjs](cases/util-aborted-gc.cjs)
  は `util.aborted()` の検証順、先行リスナーが通知を止めた場合の解決、弱参照の回収、
  呼び出し側が関数を保持している場合の通知と登録解除を比較します。
  [signal-transfer.cjs](cases/signal-transfer.cjs) は転送中に getter が中断したシグナルの状態、
  中断理由が自分や別のシグナルを参照する場合の複製、転送失敗時のバッファを検証します。
  [event-classes.cjs](cases/event-classes.cjs) は、ポートに渡す `Event` と `CustomEvent` の
  初期化と取り消し、通常起動時の内部モジュールへのアクセス制限を確認します。
  [event-internals.cjs](cases/event-internals.cjs) は `--expose-internals` で起動し、
  ポートと共通の `NodeEventTarget` が Web 形式のリスナーを呼ぶ直前にイベントを作ることを検証します。
  [events-once.cjs](cases/events-once.cjs) は `events.once()` の解決順とエラー時の解除順、
  Web リスナーが伝播を止めた場合の通知とポートの中断を比較します。
  [events-iterator.cjs](cases/events-iterator.cjs) は `events.on()` の一時停止と再開、
  閉鎖後のデータの読み出し、待機中のエラー、ポートの終了と非同期の登録解除を検証します。
  [worker-environment-data.cjs](cases/worker-environment-data.cjs) も同じオプションで起動し、
  Worker 側での内部モジュールの可視性と、合成した環境データの引き継ぎ、変更の独立性を検証します。
  [title-argv.cjs](cases/title-argv.cjs) と [title-transfer.cjs](cases/title-transfer.cjs) は
  テストプロセスの表題、起動引数の保持、Worker の参照とローカル代入を確認します。
  [stack-options.cjs](cases/stack-options.cjs) は環境から受け継ぐスタック上限と不正な明示指定を、
  [trace-exit.cjs](cases/trace-exit.cjs) は明示終了と自然終了の警告、終了コード、Worker の
  標準エラーを検証します。フレーム数が 0 の警告全文を照合し、PID だけを正規化します。
  [cli-options.cjs](cases/cli-options.cjs) は親から引き継いだ起動オプションと Worker の明示指定、
  `internal/options` の起動時の値、変更後の復元、GC の利用可否を照合します。
  [module-detection.cjs](cases/module-detection.cjs) は `--no-experimental-detect-module` のときの
  文字列評価、ファイルのエントリ、`require()` と `import()` の違いを確認します。
  [exit-hooks.cjs](cases/exit-hooks.cjs) は `exit` 内で終了コードを変更する場合を比較します。
  未処理例外、Promise の拒否、例外ハンドラー自身の失敗について、親の `exit` までに届いた
  ユーザーのメッセージ、エラーと最終コードを照合します。
  [error-properties.cjs](cases/error-properties.cjs) は未処理例外の親への伝達について、
  独自の例外クラス、属性と共有参照、`AggregateError`、`cause` の循環、
  `stack` の取得が失敗したときに例外自体が置き換わらないことを検証します。
  [error-clone.cjs](cases/error-clone.cjs) は同じ値を `structuredClone()`、ポート、Worker で複製し、
  データ属性と getter の評価順、共有参照、循環する `cause`、`AggregateError` の扱いを比較します。
  [thrown-values.cjs](cases/thrown-values.cjs) は Worker が投げた疎配列、Map、Set、ビュー、
  独自の表示を持つ値と、`cause` が他の属性とは別に複製されることを確認します。
  [thrown-routes.cjs](cases/thrown-routes.cjs) は `DOMException` や `QuotaExceededError` を含む同じ値を
  メッセージとして送った場合と未処理例外として親が受け取る場合の型、属性、参照関係を検証します。
  [error-inspection.cjs](cases/error-inspection.cjs) は例外の `stack` を読めない場合の親への通知、
  派生クラス名、オブジェクトを含むスタックと `cause` の共通フレームの表示を検証します。
  [stdio-pressure.cjs](cases/stdio-pressure.cjs) は親子間で最初の読み取りを合図し、
  標準入出力と標準エラー出力のバッファがいっぱいのときの戻り値、`drain` とコールバックの順を比較します。
  [stdio-writev.cjs](cases/stdio-writev.cjs) は入れ子の `cork()`、複数の文字コードとビューを含む書き込み、
  不正な入力での例外、`end()` の後の完了通知と受信バイト列を確認します。
  [stdio-exit.cjs](cases/stdio-exit.cjs) は明示的な終了、未処理例外、`exit` リスナー内の書き込み、
  公開ポートを閉じた後の出力が親に届くことを確かめます。
  [stdio-cancel.cjs](cases/stdio-cancel.cjs) は読み手または書き手の破棄と Worker の強制終了で、
  まだ読まれていない入力に完了通知が出ないことを確認します。
  [domexception.cjs](cases/domexception.cjs) は `DOMException` のオプション、定数、サブクラス、
  複製対象の属性、復元後の名前・メッセージ・スタックを検証します。
  [directed-options.cjs](cases/directed-options.cjs) は `postMessageToThread()` の待ち時間の検証、
  待ち時間がゼロでも届くメッセージ、宛先が存在しないときの転送元バッファの状態を比較します。
  [messageevent-init.cjs](cases/messageevent-init.cjs) は `MessageEvent` の文字列変換、
  `ports` のイテレータの読み取り順、不正な値を例外文にするときの副作用を検査します。
  [locks-context.cjs](cases/locks-context.cjs) では、同一スレッドで待機したロックのコールバックが
  直前の保有者のコンテキストで動き、終了通知と結果の受け取りが要求者のコンテキストで動くことを確かめます。
  [locks-options.cjs](cases/locks-options.cjs) と [locks-signal.cjs](cases/locks-signal.cjs) は
  オプションの変換順と、コールバックの開始前・待機中・開始後の中止を比較します。
  [locks-thenables.cjs](cases/locks-thenables.cjs) は、値が `then` メソッドを持つ場合と
  Promise の場合について、ロックの解放時期と結果の受け渡しを比較します。
  `filehandle.cjs` は同じファイルを親、子、親の順に書き込み、Worker 終了後にも親が操作できることを確認します。
  `resizable.cjs` と `shared-growth.cjs` では、伸長可能なバッファの複製・転送後に
  固定長ビューと長さに追従するビューの違い、Worker 間の拡張と `Atomics` の読み書きを検証します。
- `execargv.cjs` は評価文字列、CommonJS ファイル、ES モジュール、データ URL の読み分けと
  `--input-type` の制約を比較します。`environment-options.cjs` と `process-options.cjs` は
  親の起動時設定、後から変更した `NODE_OPTIONS`、Worker 固有の `execArgv` の優先関係を確かめます。
  [worker-options.cjs](cases/worker-options.cjs) は起動オプションの読み取り順、スレッド名、
  環境変数の型変換を照合します。[worker-diagnostics.cjs](cases/worker-diagnostics.cjs) は
  `worker_threads` の診断通知と `process` の `worker` イベントのタイミング、
  作成元の非同期コンテキスト、`SHARE_ENV` のシンボルと環境変数の共有を確認します。
  [worker-exit-options.cjs](cases/worker-exit-options.cjs) は終了済みの Worker で診断用引数の
  検証と `ERR_WORKER_NOT_RUNNING` による拒否の順番を比較します。実行中の Worker に対する
  V8 形式のスナップショットとプロファイル採取は未実装です。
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

- `--experimental-vm-modules` による任意の import コールバックは未対応です。
- `--experimental-web-worker` の専用 Worker はローカルのファイルとデータ URL、
  メモリ上の Blob から起動できます。`node:module` の非同期フック登録用 `register()` は未対応です。
- `moveMessagePortToContext()` で移動元のラッパーだけが残ったとき、独立版では参照状態を表示し、
  明示的な `close()` を受け付けます。このラッパーだけではイベントループを維持せず、
  到達できなくなると回収します。対照では明示的に閉じるまで保持される場合があります。

- 初回の `onmessage = null` や `removeAllListeners('message')` の後、対照では実行可能なリスナーが
  なくてもポートの参照が残る場合があります。独立版では、これらの操作だけで終了を妨げないようにします。
- QuickJS は単一のヒープを使います。`maxOldGenerationSizeMb` は起動時を含む QuickJS の割り当て上限です。
  `maxYoungGenerationSizeMb` は次の GC までに許す増分の上限です。
  ネイティブの全割り当てやプロセス全体の常駐メモリに対する制限は提供しません。
  `getHeapStatistics()` は `node:v8` と共通の 5 項目を返します。
  `codeRangeSizeMb` の正の指定、`getHeapSnapshot()`、`startCpuProfile()`、`startHeapProfile()` は未対応です。
- 伸長可能な `SharedArrayBuffer` は作成時に最大長までアドレス空間を確保します。
  各バッファの長さは符号付き 32 ビット整数の範囲に制限されます。
- 公式の `test-worker-execargv.js` では警告の発生箇所と終了コードが一致しても、呼び出し元の
  内部スタックに各ランタイムのモジュール名や行番号が入ります。これらは出力差として残します。
- [locks-release.cjs](cases/locks-release.cjs) では同期例外の後や Worker の強制終了後も保有ロックを回収します。
  対照では同期例外の直後に保有記録が残り、強制終了後の待ち要求は観測時間内に解決しませんでした。
