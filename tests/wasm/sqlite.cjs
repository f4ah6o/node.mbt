'use strict';

// Use the published sql.js entry point, including its own module loading and
// Wasm initialization. Both processes operate on the same public test data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const init = require('sql.js');
const [, , cmd, file] = process.argv;

init().then(SQL => {
  const db = cmd === 'write' ? new SQL.Database() : new SQL.Database(fs.readFileSync(file));
  try {
    if (cmd === 'write') {
      db.run('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL UNIQUE, content BLOB NOT NULL)');
      db.run('BEGIN');
      const insert = db.prepare('INSERT INTO items (id, label, content) VALUES (?, ?, ?)');
      try {
        insert.run([1, '日本語', Uint8Array.of(0, 17, 128, 255)]);
        insert.run([2, 'résumé', Uint8Array.of(0, 255, 12)]);
        insert.run([3, '🍎', Uint8Array.of(4, 5, 6)]);
      } finally {
        insert.free();
      }
      db.run('COMMIT');
      db.run('BEGIN');
      db.run("UPDATE items SET label = 'temporary' WHERE id = 1");
      assert.throws(() => db.run("UPDATE items SET label = 'temporary' WHERE id = 2"), /UNIQUE/);
      db.run('ROLLBACK');
      fs.writeFileSync(file, db.export());
    }
    db.create_function('byte_count', bytes => bytes.byteLength);
    const rows = db.exec('SELECT id,label,hex(content),byte_count(content) FROM items ORDER BY id')[0].values;
    assert.deepEqual(rows, [[1, '日本語', '001180FF', 4], [2, 'résumé', '00FF0C', 3], [3, '🍎', '040506', 3]]);
    const integrity = db.exec('PRAGMA integrity_check')[0].values;
    assert.deepEqual(integrity, [['ok']]);
    console.log(JSON.stringify({ rows, integrity }));
  } finally {
    db.close();
  }
}).catch(error => {
  console.error(error.message);
  console.error(String(error.stack).slice(0, 1600));
  process.exitCode = 1;
});
