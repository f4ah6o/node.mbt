import { createSSRApp } from 'vue';
import Product from './Product.vue';
import item from './item.json';
createSSRApp(Product, { item }).mount('#app');
