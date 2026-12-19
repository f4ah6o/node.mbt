import { useEffect, useState } from 'react';
import './product.css';

export default function Product({ item }) {
  const [amount, setAmount] = useState(2);
  useEffect(() => { document.body.dataset.hydrated = 'yes'; }, []);
  return <article className="card">
    <h1>{item.name}</h1>
    <output>{amount * item.price}</output>
    <button type="button" onClick={() => setAmount(n => n + 1)}>追加</button>
  </article>;
}
