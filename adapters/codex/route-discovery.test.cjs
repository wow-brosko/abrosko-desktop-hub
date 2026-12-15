'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { discoverRoutes } = require('./route-discovery.cjs');

const U = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const rollout = n => `rollout-2025-01-02T03-04-05-${U(n)}.jsonl`;
const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'route-discovery-'));
const put = (base, rel, body = 'SECRET-CONTENT') => {
  const p = path.join(base, ...rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
};
const routes = (...ns) => ns.map(n => ({ routeId: `r${n}`, uuid: U(n) }));
const states = r => Object.fromEntries(r.routes.map(x => [x.routeId, x.state]));

test('classifies active, archived, missing, ambiguous without leaking paths or content', () => {
  const dir = mk();
  try {
    put(dir, ['sessions', '2025', '01', '02', rollout(1)]);
    put(dir, ['archived_sessions', rollout(2)]);
    put(dir, ['sessions', '2025', '01', '02', rollout(4)]);
    put(dir, ['archived_sessions', rollout(4)]);
    put(dir, ['sessions', '2025', '01', '03', rollout(5)]);
    put(dir, ['sessions', '2025', '01', '02', rollout(5)]);
    put(dir, ['sessions', '2025', '01', '02', `notrollout-${U(3)}.jsonl`]);
    put(dir, ['sessions', rollout(3)]); // not nested: ignored
    const r = discoverRoutes({ profileDir: dir, routes: routes(1, 2, 3, 4, 5) });
    assert.deepEqual(states(r), { r1: 'active_file_present', r2: 'archived_file_present', r3: 'missing', r4: 'ambiguous', r5: 'ambiguous' });
    assert.equal(r.scan.complete, true);
    assert.equal(r.aggregates.ambiguous, 2);
    assert.equal(r.aggregates.total, 5);
    const s = JSON.stringify(r);
    assert.equal(s.includes(dir), false);
    assert.equal(s.includes('SECRET'), false);
    assert.equal(s.includes('rollout'), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('missing folders are missing, not unknown_scan', () => {
  const dir = mk();
  try {
    const r = discoverRoutes({ profileDir: dir, routes: routes(1) });
    assert.equal(r.routes[0].state, 'missing');
    assert.equal(r.scan.sessions.status, 'absent');
    assert.equal(r.scan.complete, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a missing profile cannot establish that a session file is missing', () => {
  const dir = mk();
  try {
    const r = discoverRoutes({ profileDir: path.join(dir, 'absent-profile'), routes: routes(1) });
    assert.equal(r.routes[0].state, 'unknown_scan');
    assert.equal(r.scan.sessions.reason, 'profile_absent');
  } finally { fs.rmdirSync(dir); }
});

test('quota exceeded yields unknown_scan, even when a file was seen', () => {
  const dir = mk();
  try {
    for (let i = 10; i < 20; i++) put(dir, ['archived_sessions', rollout(i)]);
    const r = discoverRoutes({ profileDir: dir, routes: routes(10, 99), limits: { maxEntries: 3 } });
    assert.deepEqual(states(r), { r10: 'unknown_scan', r99: 'unknown_scan' });
    assert.equal(r.scan.archivedSessions.reason, 'quota_exceeded');
    assert.equal(r.scan.complete, false);
    const d = discoverRoutes({ profileDir: dir, routes: routes(10), limits: { maxDirectories: 1 } });
    assert.equal(d.routes[0].state, 'archived_file_present'); // flat archive: one directory
    put(dir, ['sessions', '2025', '01', '02', rollout(50)]);
    const d2 = discoverRoutes({ profileDir: dir, routes: routes(50), limits: { maxDirectories: 2 } });
    assert.equal(d2.routes[0].state, 'unknown_scan');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('symlink traversal is rejected as unknown_scan', t => {
  const dir = mk(), outside = mk();
  try {
    put(outside, [rollout(1)]);
    try { fs.symlinkSync(outside, path.join(dir, 'archived_sessions'), 'junction'); } catch { t.skip('cannot create link'); return; }
    const r = discoverRoutes({ profileDir: dir, routes: routes(1) });
    assert.equal(r.routes[0].state, 'unknown_scan');
    assert.equal(r.scan.archivedSessions.reason, 'reparse_rejected');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('symlink entry inside a scanned directory is rejected', t => {
  const dir = mk(), outside = mk();
  try {
    put(outside, ['x.txt']);
    fs.mkdirSync(path.join(dir, 'sessions', '2025'), { recursive: true });
    try { fs.symlinkSync(outside, path.join(dir, 'sessions', '2025', '01'), 'junction'); } catch { t.skip('cannot create link'); return; }
    const r = discoverRoutes({ profileDir: dir, routes: routes(1) });
    assert.equal(r.routes[0].state, 'unknown_scan');
    assert.equal(r.scan.sessions.status, 'failed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('invalid input: bad uuid is unknown_scan; bad profileDir throws; file never opened', () => {
  const dir = mk();
  try {
    put(dir, ['archived_sessions', rollout(1)]);
    const r = discoverRoutes({ profileDir: dir, routes: [{ routeId: 'x', uuid: 'nope' }] });
    assert.equal(r.routes[0].state, 'unknown_scan');
    assert.throws(() => discoverRoutes({ profileDir: 'rel', routes: [] }), TypeError);
    const spy = { ...fs, readFileSync() { throw new Error('read'); }, openSync() { throw new Error('open'); } };
    assert.equal(discoverRoutes({ profileDir: dir, routes: routes(1), fs: spy }).routes[0].state, 'archived_file_present');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
