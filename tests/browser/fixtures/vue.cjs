'use strict';
const {createApp, h, nextTick, ref} = require('@vue/runtime-dom');
const host = document.body.appendChild(document.createElement('section'));
const price = Number(process.argv[2]);
const app = createApp({
  setup() {
    const count = ref(2);
    return () => h('button', {onClick: () => count.value++}, '合計 ' + price * count.value);
  },
});
module.exports = (async () => {
  app.mount(host);
  const button = host.querySelector('button');
  const before = button.textContent;
  button.dispatchEvent(new window.Event('click', {bubbles:true}));
  await nextTick();
  const after = button.textContent;
  const same = host.querySelector('button') === button;
  app.unmount();
  console.log(JSON.stringify([before, after, same, host.childNodes.length]));
  host.remove();
})();
