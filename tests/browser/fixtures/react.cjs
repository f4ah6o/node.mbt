'use strict';
const {createElement: h, useState} = require('react');
const {createRoot} = require('react-dom/client');
const {flushSync} = require('react-dom');
function Basket({price}) {
  const [quantity, change] = useState(2);
  return h('button', {onClick: () => change(q => q + 1)}, '合計 ' + price * quantity);
}
const host = document.body.appendChild(document.createElement('section'));
const root = createRoot(host);
flushSync(() => root.render(h(Basket, {price:Number(process.argv[2])})));
const button = host.querySelector('button');
const before = button.textContent;
flushSync(() => button.dispatchEvent(new window.Event('click', {bubbles:true})));
const after = button.textContent;
const same = host.querySelector('button') === button;
root.unmount();
console.log(JSON.stringify([before, after, same, host.childNodes.length]));
host.remove();
