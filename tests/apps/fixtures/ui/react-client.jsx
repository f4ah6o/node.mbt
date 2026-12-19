import { hydrateRoot } from 'react-dom/client';
import Product from './Product.jsx';
import item from './item.json';
hydrateRoot(document.getElementById('app'), <Product item={item} />);
