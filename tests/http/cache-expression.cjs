'use strict';

// The division follows a private field in a CommonJS wrapper. An exception
// left by speculative regexp parsing used to surface in the next SQLite call.
class CacheLimit {
  #count = 12;
  target() {
    return this.#count / 2;
  }
}
const db = new (require('node:sqlite').DatabaseSync)(':memory:');
db.exec('CREATE TABLE sizes(n INTEGER)');
db.prepare('INSERT INTO sizes VALUES (?)').run(new CacheLimit().target());
console.log(JSON.stringify(db.prepare('SELECT n FROM sizes').get()));
db.close();
console.log('APPLICATION_DONE');
