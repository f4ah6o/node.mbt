'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { setTimeout } = require('node:timers/promises');

module.exports = function overlap(name, peer) {
  it('overlapping workers', async function() {
    const id = Number(process.env.MOCHA_WORKER_ID);
    assert.ok(Number.isInteger(id));
    const temporary = './' + name + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify({ id, pid: process.pid }));
    fs.renameSync(temporary, './' + name);
    while (!fs.existsSync('./' + peer)) await setTimeout(10);
    const other = JSON.parse(fs.readFileSync('./' + peer, 'utf8'));
    fs.unlinkSync('./' + peer);
    assert.notEqual(other.id, id);
    assert.notEqual(other.pid, process.pid);
  });
};
