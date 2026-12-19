# Buffer と文字コードの比較

ルートで `make -j4` を実行し、`NODE26` に Linux x64 版 Node.js v26.15.0 を指定します。
同版のソースを展開した `NODE_SOURCE` を指定すると、Node.js 公式試験も実行します。

```sh
out=$(mktemp -d)
python3 -B tests/buffer/run.py --node "$NODE26" --official "$NODE_SOURCE" --out "$out/buffer.json"
```

両方の CLI で同じ入力を実行し、終了コード、標準出力、標準エラー、所要時間を記録します。
旧式の `Buffer()` が出す DEP0005 のプロセス ID と `node:test` の実行時間は比較時だけ除きます。
公式試験は [マニフェスト](upstream.json) に記録したソースとヘルパーの SHA-256 を照合します。
未実行、失敗、タイムアウト、クラッシュ、出力差が残る場合は終了コード 1 です。

[binary.cjs](binary.cjs) ではオフセット、共有範囲、重なるコピーを比較します。
[alignment.cjs](alignment.cjs) では、`allocUnsafe` と `allocUnsafeSlow` に 1〜65,536 バイトの
境界を指定し、確保した領域の長さ、プールの共有、ビューの範囲、連続する 1,024 個の領域に
書いた値の保持を確認します。実際のアドレスは JavaScript に公開されないため、同じプール内の
相対位置を比較します。独立版はネイティブの確保位置からオフセットを計算します。
ネイティブ側のアドレスを取得できないブラウザー向けビルドでは、8 バイトを超える境界は未対応です。
独立版は QuickJS の制約により、確保時の余白も含めて 1 つの `ArrayBuffer` の上限を
2,147,483,647 バイトに設定しています。
[legacy.cjs](legacy.cjs) では日本語、中国語、韓国語の 7 種の符号化について、
すべての分割位置、末尾の不完全な入力、例外後の再利用を試します。
単一バイト系 29 種は 0 から 255 までの復元値と厳格モードでの拒否位置を比較します。
対象は [WHATWG Encoding Standard](https://encoding.spec.whatwg.org/) のラベルとインデックスです。
複数バイトの変換にはシステムの ICU を使用するため、収録文字や未割り当て領域には版による差があり得ます。

共有メモリ、ファイル、Web Streams をスレッド間で転送する試験は
[Worker の試験](../worker/README.md)に含めています。
伸長可能な `SharedArrayBuffer` は複製先でも同じデータと現在の長さを参照します。
