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
[search.cjs](search.cjs) では、検索終端、負の位置、UTF-16 の奇数位置、空の検索値を
文字列、整数、バイト列で比較します。[deprecation.cjs](deprecation.cjs) は、依存パッケージ内の
呼び出しとアプリ側のコールバック、起動オプションの警告に対する効果を子プロセスで確認します。
[encoding-options.cjs](encoding-options.cjs) は、文字コード名の変換とオプションの取得順、
切り離した領域の扱い、無効なレシーバーでの例外、内部状態の表示を比較します。
[blob-ranges.cjs](blob-ranges.cjs) では、入れ子の Blob の切り出し、File の複製とメッセージ送信、
読み取りバッファを指定した場合の境界と空データの終了通知、UTF-8 の分割、Promise の完了順を検査します。
[alignment.cjs](alignment.cjs) では、`allocUnsafe` と `allocUnsafeSlow` に 1〜65,536 バイトの
境界を指定し、確保した領域の長さ、プールの共有、ビューの範囲、連続する 1,024 個の領域に
書いた値の保持を確認します。実際のアドレスは JavaScript に公開されないため、同じプール内の
相対位置を比較します。独立版はネイティブの確保位置からオフセットを計算します。
ネイティブ側のアドレスを取得できないブラウザー向けビルドでは、8 バイトを超える境界は未対応です。
[lengths.cjs](lengths.cjs) では、文字列長の上限、型付き配列と DataView のオフセットや
長さが範囲外のときの例外、利用者の型変換処理を呼ぶ順序や回数を比較します。
[large-store.cjs](large-store.cjs) は、Linux x64 で 2 GiB と 4 GiB を超える固定長の
`ArrayBuffer` を順に確保し、先頭と末尾付近の少数のページだけに書き込みます。
全体を覆う `DataView`、大きなオフセットを持つ短いビュー、切り出しと転送を検査します。
仮想アドレス空間に 4 GiB 以上の余裕が必要です。
独立版では、単一の型付き配列と `Buffer` のバイト数、共有および伸縮可能な格納領域は
引き続き最大 2,147,483,647 バイトです。大きな固定長領域の QuickJS バイトコードへの
直列化にも対応していません。

[legacy.cjs](legacy.cjs) では日本語、中国語、韓国語の 7 種の符号化について、
すべての分割位置、末尾の不完全な入力、例外後の再利用を試します。
単一バイト系 29 種は 0 から 255 までの復元値と厳格モードでの拒否位置を比較します。
対象は [WHATWG Encoding Standard](https://encoding.spec.whatwg.org/) のラベルとインデックスです。
複数バイトの変換にはシステムの ICU を使用するため、収録文字や未割り当て領域には版による差があり得ます。

共有メモリ、ファイル、Web Streams をスレッド間で転送する試験は
[Worker の試験](../worker/README.md)に含めています。
伸長可能な `SharedArrayBuffer` は複製先でも同じデータと現在の長さを参照します。
