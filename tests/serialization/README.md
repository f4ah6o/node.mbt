# node:v8 のバイナリ入出力

Linux x64 の独立版をルートで `make -j4` してから実行します。
[アプリ用の固定依存](../apps/README.md) と一時証明書生成用の OpenSSL が必要です。
`NODE26` に Node.js v26.15.0 の実行ファイル、`NODE_SOURCE` に同じ版のソースを指定します。

```sh
out=$(mktemp -d)
python3 -B tests/serialization/run.py --node "$NODE26" --out "$out/interop.json"
python3 -B tests/serialization/run.py --node "$NODE26" --official "$NODE_SOURCE" --out "$out/upstream.json"
python3 -B tests/serialization/webpack_cache.py --node "$NODE26" --hash sha256 --out "$out/sha256.json"
python3 -B tests/serialization/webpack_cache.py --node "$NODE26" --hash default --out "$out/default.json"
```

- `run.py` は公開 API の確認に加え、6 種の入力で両方の書き出し結果と出力ファイルの SHA-256 を比較し、それぞれのファイルを両 CLI で読みます。したがって相互運用の判定は各入力 4 項目です。循環参照、文字列、数値、BigInt、Map、Set、例外、14 種のバイナリビュー、可変長 ArrayBuffer、転送 ID、独自ホストフック、ダミーの X.509 証明書、webpack の BinaryMiddleware を扱います。鍵は結果に保存しません。
- `--official` では [マニフェスト](upstream.json) に固定した公式試験と補助ファイルを照合し、未修正のまま追加実行します。`test-v8-serdes.js` では Node.js 内部の `internal/test/binding` と `js_stream.JSStream` が必要です。補助モジュールがない場合は `HELPER_FAILURE` として記録し、コマンドも終了コード 1 を返します。
- `webpack_cache.py` は実際の webpack CLI で初回ビルド、キャッシュ再利用、1 ファイル編集後の再ビルド、再読込を試します。書き手と読み手を入れ替えた 4 通りで、毎回前の出力ファイルを移動し、3 モジュールの `built` と `cached`、新しいバンドルの SHA-256、生成物の実行結果を照合します。キャッシュファイルにはパスや時刻が含まれるため、個別のハッシュと長さを記録し、実際に再利用できたかで判定します。既定のハッシュには WebAssembly が必要です。

## 互換範囲

[Node.js v26.15.0 の v8 API](https://nodejs.org/download/release/v26.15.0/docs/api/v8.html)
に対応する [V8 の形式](https://github.com/nodejs/node/blob/v26.15.0/deps/v8/src/objects/value-serializer.cc)
を MoonBit で処理します。書き出しはバージョン 15、読み込みはバージョン 13〜15 の主要なタグです。
型付き配列については [Node.js のホストオブジェクトの形式](https://github.com/nodejs/node/blob/v26.15.0/lib/v8.js) も扱います。
`child_process` の advanced IPC には [固有の追加タグ](https://github.com/nodejs/node/blob/v26.15.0/src/node_ipc_serdes.cc) があります。
受け取ったデータを QuickJS のコードやオブジェクトイメージとして読み込む経路はありません。

エンジンによって配列の内部表現や例外のスタックが異なるため、同じ値でも出力バイト列が異なる場合があります。
SAB の復元、Wasm の転送タグ、読み取り専用 ArrayBuffer、V8 GC・インスペクター固有の情報は未対応です。
