import { createMemorySessionStorage } from 'react-router';
const store = createMemorySessionStorage({
  cookie: { name: 'cart', path: '/', httpOnly: true, sameSite: 'lax', secrets: ['local-test-only'] },
});
const created = await store.getSession();
created.set('items', ['珈琲', '茶']);
created.flash('notice', 'saved');
const cookie = await store.commitSession(created);
const saved = await store.getSession(cookie.split(';')[0]);
console.log(JSON.stringify([saved.get('items'), saved.get('notice'), saved.get('notice')]));
saved.set('items', saved.get('items').slice(1));
const update = await store.commitSession(saved);
const current = await store.getSession(update.split(';')[0]);
console.log(JSON.stringify([current.get('items'), update.includes('HttpOnly'), update.includes('SameSite=Lax')]));
const destroyed = await store.destroySession(current);
const previous = await store.getSession(cookie.split(';')[0]);
console.log(destroyed.includes('Expires='), previous.has('items'));
