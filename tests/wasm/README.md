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
- `--modules` を指定すると、無改変の sql.js で SQLite データベースを作り、トランザクション、制約違反後のロールバック、Unicode と BLOB、JavaScript の独自関数、整合性チェックを試します。出力ファイルをバイト単位で比較し、両方を独立版と Node.js の両 CLI で開きます。
- `--swc` を追加すると、無改変の `@swc/wasm` で TypeScript と JSX の構文解析、整形、CommonJS 変換、ソースマップ生成、圧縮、構文エラー検出を実行します。圧縮したコードをバイト単位で比較し、両 CLI で実行します。Wasm 本体が大きいため変換コマンドの制限時間は 150 秒です。
- [webpack キャッシュの試験](../serialization/README.md) と [HTTP クライアント試験](../http/) でも、実際のアプリが読み込む Wasm を検証できます。

## 実装範囲

MoonBit がセクションの範囲、エクスポート番号、値型の変換と範囲検証を担います。
Wasmtime は Wasm バイナリを検証・コンパイルします。[C API](https://docs.wasmtime.dev/lang-c.html) で呼び出し、明示した JavaScript のインポートだけを渡します。
WASI のシステム機能、ネイティブの事前コンパイル済みイメージの取り込み、エンジンのファイルキャッシュは有効にしません。
割り込みの確認にはエンジンごとにネイティブスレッドを 1 本使い、Wasm 実行中だけ周期的にエポックを進めます。
JS コールバックは JS を所有するスレッドで実行します。

QuickJS のバッファ長に合わせ、1 メモリの大きさは符号付き 32 ビット整数の範囲に制限しています。
共有メモリ、memory64、Wasm GC、例外タグ、JS Promise Integration、組み込み文字列オプション、異なるストアからの複数のメモリ・テーブル・グローバルの同時インポートには対応していません。
`compileStreaming` と `instantiateStreaming` は Response の全体を受け取った後でコンパイルします。
コンパイルは呼び出し元のスレッドで行います。Wasmtime の割り当ては QuickJS のヒープ制限には含まれません。
