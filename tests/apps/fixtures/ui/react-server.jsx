import { renderToString } from 'react-dom/server';
import Product from './Product.jsx';
import item from './item.json';
import save from './save.js';
save(renderToString(<Product item={item} />));
