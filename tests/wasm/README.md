# WebAssembly、sql.js、SWC の実行試験

Linux x64 で [Wasmtime 51.0.2 の C API](https://github.com/bytecodealliance/wasmtime/releases/tag/v51.0.2) を静的にリンクします。
[Wasmtime のライセンス](https://github.com/bytecodealliance/wasmtime/blob/v51.0.2/LICENSE) は Apache-2.0 WITH LLVM-exception です。
`scripts/dependencies.py --wasmtime` が取得時にリリースファイルの SHA-256 を照合します。
`NODE26` は Node.js v26.15.0 の実行ファイルです。

```sh
make -j4
out=$(mktemp -d)
python3 -B tests/wasm/run.py --node "$NODE26" --out "$out/wasm.json"
python3 -B tests/wasm/run.py --node "$NODE26" --modules tests/apps/node_modules --out "$out/wasm-sqlite.json"
python3 -B tests/wasm/run.py --node "$NODE26" --modules tests/apps/node_modules --swc --out "$out/wasm-tools.json"
```

アプリを含む場合は事前に [固定した npm 依存](../apps/README.md) を用意します。

- `wat.c` はテスト用のテキストを Wasmtime の変換関数でバイナリ化します。両 CLI に同じ入力を渡し、ソース、生成物、ライブラリと実行ファイルの SHA-256 を記録します。変換用プログラムは実装本体の起動に使いません。
- API 試験でインポートとエクスポート、例外、再入可能なコールバック、SIMD、複数戻り値、外部参照、メモリの共有と成長、GC 後のバッファ、ストリーミング API、Worker の停止と VM のタイムアウトを照合します。
- [shared.cjs](cases/shared.cjs) は親と 2 本の Worker から同じメモリを更新します。Wasm のアトミック加算、JS の `Atomics`、両側からのメモリ拡張、固定長と伸長可能なバッファの違いを確認します。
- `--modules` を指定すると、無改変の sql.js で SQLite データベースを作り、トランザクション、制約違反後のロールバック、Unicode と BLOB、JavaScript の独自関数、整合性チェックを試します。出力ファイルをバイト単位で比較し、両方を独立版と Node.js の両 CLI で開きます。
- `--swc` を追加すると、無改変の `@swc/wasm` で TypeScript と JSX の構文解析、整形、CommonJS 変換、ソースマップ生成、圧縮、構文エラー検出を実行します。圧縮したコードをバイト単位で比較し、両 CLI で実行します。Wasm 本体が大きいため変換コマンドの制限時間は 150 秒です。
- [webpack キャッシュの試験](../serialization/README.md) と [HTTP クライアント試験](../http/) でも、実際のアプリが読み込む Wasm を検証できます。

## 実装範囲

MoonBit がセクションの範囲、エクスポート番号、対応する命令の判定、値型の変換と範囲検証を担います。
Wasmtime は Wasm バイナリを検証・コンパイルします。[C API](https://docs.wasmtime.dev/lang-c.html) で呼び出し、明示した JavaScript のインポートだけを渡します。
WASI のシステム機能、ネイティブの事前コンパイル済みイメージの取り込み、エンジンのファイルキャッシュは有効にしません。
Worker と親スレッドでエンジンを共有します。各スレッドの Wasmtime ストアと JS コンテキストは分け、JS コールバックは所有元のスレッドで実行します。
割り込みの確認にはネイティブスレッドを 1 本使い、Wasm 実行中だけ周期的にエポックを進めます。
Wasm 用のスタック上限は 1 MiB です。Cranelift のレジスター割り当てには single pass を使用します。

QuickJS のバッファ長に合わせ、1 メモリの大きさは符号付き 32 ビット整数の範囲に制限しています。
共有メモリの最大長は 32,767 ページです。
Wasm の `memory.atomic.wait32`、`memory.atomic.wait64`、`memory.atomic.notify` は未対応です。
Wasmtime の待機キューと QuickJS の通知を接続できず、C API から待機を中断できないため、これらの命令を含むモジュールは実行前に拒否します。
`--known-gaps` を指定すると、待機時間 0 の入力と通知命令を両 CLI で検証します。未対応が残る間は `UNSUPPORTED` を記録し、終了コード 1 を返します。
memory64、Wasm GC、例外タグ、JS Promise Integration、組み込み文字列オプション、異なるストアからの複数の非共有メモリ・テーブル・グローバルの同時インポートにも対応していません。
`compileStreaming` と `instantiateStreaming` は Response の全体を受け取った後でコンパイルします。
コンパイルは呼び出し元のスレッドで行います。Wasmtime の割り当ては QuickJS のヒープ制限には含まれません。
