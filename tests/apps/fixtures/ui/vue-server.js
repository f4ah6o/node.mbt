import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';
import Product from './Product.vue';
import item from './item.json';
import save from './save.js';
renderToString(createSSRApp(Product, { item })).then(save).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
