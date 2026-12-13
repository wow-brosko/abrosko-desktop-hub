'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseCatalog, bindToEnrollment, routeGeneration, readCatalog, CATALOG_FILE } = require('./route-catalog.cjs');

const R = (key, over = {}) => ({ key, label: `Label ${key}`, chatId: 111, userId: 222, threadId: `thread-${key}`, enabled: true, ...over });
const cat = (routes, revision = 1) => ({ schemaVersion: 1, revision, routes });
const code = (c) => (e) => e.code === c;

test('accepts several distinct threads for one chat/user and normalizes order', () => {
  const c = parseCatalog(cat([R('b'), R('a')]));
  assert.deepEqual(c.routes.map((r) => r.key), ['a', 'b']);
  assert.match(c.hash, /^[0-9a-f]{64}$/);
});

test('rejects malformed shapes, unsafe keys, labels, ids and bounds', () => {
  const bad = [
    null, [], { ...cat([R('a')]), extra: 1 }, cat([R('a')], 0), cat([R('a')], 1.5), { ...cat([R('a')]), schemaVersion: 2 },
    cat([]), cat(Array.from({ length: 33 }, (_, i) => R(`k${i}`))),
    cat([R('A')]), cat([R('1a')]), cat([R('a'.repeat(33))]), cat([R('a b')]), cat([R('a'), R('a', { threadId: 'x' })]),
    cat([R('a', { label: '' })]), cat([R('a', { label: 'x'.repeat(65) })]), cat([R('a', { label: 'bad\nlabel' })]),
    cat([R('a', { chatId: -5 })]), cat([R('a', { userId: 0 })]), cat([R('a', { threadId: ' ' })]),
    cat([R('a', { enabled: 'yes' })]), cat([{ ...R('a'), extra: true }]),
    cat([R('a', { threadId: 5 })])
  ];
  for (const b of bad) assert.throws(() => parseCatalog(b), code('catalog_invalid'), JSON.stringify(b));
  assert.equal(parseCatalog(cat([R('a', { label: 'x'.repeat(64) })])).routes[0].label.length, 64);
  assert.equal(parseCatalog(cat(Array.from({ length: 32 }, (_, i) => R(`k${i}`)))).routes.length, 32);
});

test('refuses ambiguous bindings: shared thread, or one chat with two users', () => {
  assert.throws(() => parseCatalog(cat([R('a', { threadId: 't' }), R('b', { threadId: 't' })])), code('catalog_ambiguous'));
  assert.throws(() => parseCatalog(cat([R('a'), R('b', { userId: 999 })])), code('catalog_ambiguous'));
});

test('catalog can only use chat/user pairs of the immutable enrollment', () => {
  const enrolled = [{ chatId: 111, userId: 222, threadId: 'enrolled-thread' }, { chatId: 333, userId: 444, threadId: 'other-chat-thread' }];
  bindToEnrollment(parseCatalog(cat([R('a'), R('b')])), enrolled);
  assert.throws(() => bindToEnrollment(parseCatalog(cat([R('a', { chatId: 555, userId: 666 })])), enrolled), code('catalog_unauthorized'));
  assert.throws(() => bindToEnrollment(parseCatalog(cat([R('a', { userId: 444 })])), enrolled), code('catalog_ambiguous'));
  assert.throws(() => bindToEnrollment(parseCatalog(cat([R('a', { threadId: 'other-chat-thread' })])), enrolled), code('catalog_ambiguous'));
});

test('generation changes with every binding component', () => {
  const base = { botKey: '1', account: 'h', route: R('a') };
  const g = routeGeneration(base);
  assert.equal(g, routeGeneration({ ...base }));
  for (const alt of [{ botKey: '2' }, { account: 'x' }, { route: R('a', { threadId: 'z' }) }, { route: R('a', { chatId: 9 }) }, { route: R('b') }, { route: R('a', { userId: 9 }) }]) {
    assert.notEqual(routeGeneration({ ...base, ...alt }), g);
  }
  assert.equal(routeGeneration({ ...base, route: R('a', { label: 'renamed', enabled: false }) }), g); // label/enabled do not rebind
});

test('readCatalog: absent is null; bad JSON and oversize throw', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-catalog-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(readCatalog(dir), null);
  fs.writeFileSync(path.join(dir, CATALOG_FILE), '{nope');
  assert.throws(() => readCatalog(dir), code('catalog_invalid'));
  fs.writeFileSync(path.join(dir, CATALOG_FILE), ' '.repeat(70000));
  assert.throws(() => readCatalog(dir), code('catalog_invalid'));
  fs.writeFileSync(path.join(dir, CATALOG_FILE), JSON.stringify(cat([R('a')])));
  assert.equal(readCatalog(dir).routes[0].key, 'a');
});
