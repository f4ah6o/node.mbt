# ブラウザで CommonJS を使う

`make browser` で `build/node-mbt.browser.js` を作成します。
[ブラウザ用ホスト](../lib/browser.js)は、独立版の `build/runtime.js` と同じ MoonBit 出力と、`path`、`events`、`Buffer`、CommonJS ローダーを使います。
公開関数 `NodeMbt.run` に読み取り専用の仮想ファイルを渡します。

```html
<script src="node-mbt.browser.js"></script>
<pre id="output"></pre>
<script>
const result = NodeMbt.run({
  entry: '/app/main.cjs',
  cwd: '/app',
  args: ['file.txt'],
  files: {
    '/app/main.cjs': "console.log(require('./name')(process.argv[2]))",
    '/app/name.js': "module.exports = s => require('node:path').join(process.cwd(), s)"
  }
});
document.getElementById('output').textContent = result.stdout;
</script>
```

この例の出力は `/app/file.txt` です。
結果には `stdout`、`stderr`、`exit`、読み込んだ仮想ファイルの名前 `reads` が含まれます。
`files` にファイル名の配列を渡す場合は、テキストを同期的に返す `readText(path)` を指定します。

この経路は同期処理と `process.nextTick` を対象にしています。
OS のソケット、子プロセス、実ファイル、ESM の評価、非同期イベントループは利用できません。
ゲストのコードを同じ JavaScript 環境で実行するため、信頼できるファイルだけを渡してください。
動的評価を禁止する CSP が有効なページでは使えません。
ゲストが変更した組み込みオブジェクトやプロトタイプの完全な復旧は保証しません。

## 試験

```sh
make browser
python3 tests/browser/run.py --node "$NODE26" --out /tmp/node-mbt-browser.json
```

テストは独立した一時プロファイルで Chrome または Chromium を起動し、動的ループバックポートから試験ページだけを配信します。
ページ実行前後の Node.js のグローバル変数、戻り値、出力、仮想ファイルの読み取りを確認します。
対象は POSIX と Windows の path、CommonJS、Buffer の共有、イベント、無改造の semver CLI などです。
対照の Node.js v26.15.0 はブラウザの外で実行します。
