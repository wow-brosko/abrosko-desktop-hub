'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { compareMigrationIdentity } = require('./migration-identity.cjs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mi-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;

const SCHEMA = `CREATE TABLE chats(id TEXT PRIMARY KEY, title TEXT);
CREATE TABLE events(seq INTEGER PRIMARY KEY, body TEXT, blob BLOB);
CREATE TABLE commands(id TEXT PRIMARY KEY, status TEXT NOT NULL);
CREATE TABLE outbox(id TEXT PRIMARY KEY, body TEXT);`;
const OBS = 'CREATE TABLE command_observations(id INTEGER PRIMARY KEY, note TEXT);';

function mkdb({ status = 'waiting', body = 'SECRET-BODY', blob = [1, 2, 3], extra = '', schema = SCHEMA } = {}) {
  const f = path.join(dir, 'db' + n++ + '.sqlite'), db = new DatabaseSync(f);
  db.exec(schema + extra);
  if (schema === SCHEMA) {
    db.exec("INSERT INTO chats VALUES('SECRET-CHAT','t')");
    db.prepare('INSERT INTO events VALUES(1,?,?)').run(body, new Uint8Array(blob));
    db.prepare('INSERT INTO commands VALUES(?,?)').run('SECRET-CMD', status);
    db.exec("INSERT INTO outbox VALUES('o1','x')");
  }
  db.close();
  return f;
}
const mkfile = (content) => { const f = path.join(dir, 'f' + n++ + '.log'); fs.writeFileSync(f, content); return f; };
const run = (o) => compareMigrationIdentity(o);
const base = (extra = {}) => ({ sourceDb: mkdb(), destDb: mkdb(), sourceManifest: {}, destManifest: {}, ...extra });

test('identical copies pass and output leaks nothing', async () => {
  const a = mkfile('one\ntwo\n'), b = mkfile('one\ntwo\n');
  const sdb = mkdb(), ddb = mkdb();
  const before = fs.readFileSync(sdb);
  const r = await run({ sourceDb: sdb, destDb: ddb, sourceManifest: { 'SECRET-ROUTE': { file: a, offset: 4 } }, destManifest: { 'SECRET-ROUTE': { file: b, offset: 4 } } });
  assert.equal(r.ok, true);
  assert.equal(r.complete, true);
  assert.equal(r.routes.identical, 1);
  assert.equal(r.network, false);
  assert.equal(r.state_applied, false);
  const out = JSON.stringify(r);
  for (const bad of ['SECRET', dir, 'sqlite', '.log']) assert.ok(!out.includes(bad));
  assert.ok(!/[0-9a-f]{64}/.test(out));
  assert.ok(before.equals(fs.readFileSync(sdb)));
});

test('same counts but altered status or body are detected', async () => {
  let r = await run(base({ destDb: mkdb({ status: 'failed' }) }));
  assert.equal(r.ok, false);
  assert.deepEqual(r.tables.commands, { compared: true, source_rows: 1, dest_rows: 1, only_in_source: 0, only_in_dest: 0, changed: 1 });
  assert.ok(r.reasons.includes('table_rows_differ'));
  r = await run(base({ destDb: mkdb({ body: 'SECRET-BODX' }) }));
  assert.equal(r.tables.events.changed, 1);
  assert.equal(r.tables.events.source_rows, r.tables.events.dest_rows);
  r = await run(base({ destDb: mkdb({ blob: [1, 2, 4] }) }));
  assert.equal(r.tables.events.changed, 1);
});

test('type-safe values: text vs blob and integer vs text differ', async () => {
  const mk = (v) => { const f = path.join(dir, 't' + n++ + '.sqlite'), db = new DatabaseSync(f);
    db.exec(SCHEMA); db.prepare('INSERT INTO events VALUES(1,?,NULL)').run(v); db.close(); return f; };
  const r = await run(base({ sourceDb: mk('abc'), destDb: mk(new TextEncoder().encode('abc')) }));
  assert.equal(r.tables.events.changed, 1);
  const r2 = await run(base({ sourceDb: mk('1'), destDb: mk(1) }));
  assert.equal(r2.tables.events.changed, 1);
});

test('missing observations prevent a successful queue verification', async () => {
  const s = mkdb({ extra: OBS }), d = mkdb({ extra: OBS });
  const w = new DatabaseSync(d); w.exec("INSERT INTO command_observations VALUES(1,'n')"); w.close();
  let r = await run(base({ sourceDb: s, destDb: d }));
  assert.equal(r.tables.command_observations.only_in_dest, 1);
  r = await run(base({ sourceDb: mkdb(), destDb: d }));
  assert.deepEqual(r.tables.command_observations, { compared: false, reason: 'presence_differs' });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.includes('queue_verification_incomplete'));
});

test('row bound yields incomplete queue verification', async () => {
  const r = await run(base({ maxRows: 1 }));
  assert.equal(r.tables.chats.compared, true); // one row fits
  const s = mkdb(), w = new DatabaseSync(s); w.exec("INSERT INTO commands VALUES('c2','waiting')"); w.close();
  const r2 = await run(base({ sourceDb: s, destDb: s === null ? '' : mkdb(), maxRows: 1 }));
  assert.equal(r2.complete, false);
  assert.ok(r2.reasons.includes('table_too_large'));
  assert.ok(r2.reasons.includes('queue_verification_incomplete'));
});

test('unreadable db, missing table, and same db input', async () => {
  let r = await run(base({ destDb: path.join(dir, 'nope.sqlite') }));
  assert.ok(r.reasons.includes('dest_db_unreadable'));
  assert.ok(r.reasons.includes('queue_verification_incomplete'));
  assert.equal(fs.existsSync(path.join(dir, 'nope.sqlite')), false);
  r = await run(base({ destDb: mkdb({ schema: 'CREATE TABLE chats(id TEXT PRIMARY KEY);' }) }));
  assert.equal(r.complete, false);
  assert.ok(r.reasons.includes('queue_verification_incomplete'));
  const same = mkdb();
  r = await run({ sourceDb: same, destDb: same, sourceManifest: {}, destManifest: {} });
  assert.deepEqual(r.reasons, ['same_database_input']);
});

test('same length changed journal is drift; missing file is reported separately', async () => {
  const a = mkfile('aaaa\nbbbb\n'), b = mkfile('aaaa\nbbbc\n');
  let r = await run(base({ sourceManifest: { r: { file: a, offset: 5 } }, destManifest: { r: { file: b, offset: 5 } } }));
  assert.equal(r.routes.drifted, 1);
  assert.equal(r.routes.missing_files, 0);
  assert.ok(r.reasons.includes('route_file_drift'));
  r = await run(base({ sourceManifest: { r: { file: a, offset: 5 } }, destManifest: { r: { file: path.join(dir, 'gone.log'), offset: 5 } } }));
  assert.equal(r.routes.missing_files, 1);
  assert.equal(r.routes.drifted, 0);
  assert.ok(r.reasons.includes('route_files_missing'));
  assert.ok(r.reasons.includes('queue_verification_incomplete'));
  assert.equal(r.complete, false);
});

test('route sets compared internally; counts only', async () => {
  const a = mkfile('x\n');
  const r = await run(base({ sourceManifest: { s1: { file: a, offset: 0 } }, destManifest: { d1: { file: a, offset: 0 } } }));
  assert.equal(r.routes.only_in_source, 1);
  assert.equal(r.routes.only_in_dest, 1);
  assert.ok(r.reasons.includes('route_sets_differ'));
});

test('offsets: equal, in range, zero or after newline, by byte not character', async () => {
  const text = 'héllo\nwörld\n'; // h(1) e-acute(2) llo(3) \n(1) = 7 bytes; w(1) o-umlaut(2) rld(3) \n = 7
  const a = mkfile(text), b = mkfile(text);
  const go = (so, dof) => run(base({ sourceManifest: { r: { file: a, offset: so } }, destManifest: { r: { file: b, offset: dof } } }));
  assert.equal((await go(0, 0)).ok, true);
  assert.equal((await go(7, 7)).ok, true); // byte 7 follows the newline; char index 7 would be inside the second line
  assert.equal((await go(14, 14)).ok, true);
  let r = await go(6, 6); // char index of the newline, but byte 6 is the '\n' itself -> previous byte 'o'
  assert.equal(r.routes.offset_not_at_line_boundary, 1);
  r = await go(2, 2); // inside the two-byte character
  assert.equal(r.routes.offset_not_at_line_boundary, 1);
  r = await go(8, 8); // inside the second line after a multibyte-adjacent position
  assert.equal(r.routes.offset_not_at_line_boundary, 1);
  r = await go(7, 0);
  assert.equal(r.routes.offset_mismatch, 1);
  r = await go(15, 15);
  assert.equal(r.routes.offset_out_of_range, 1);
  assert.equal(r.ok, false);
});

test('offset byte check works across stream chunk boundaries', async () => {
  const big = Buffer.concat([Buffer.alloc(200000, 0x61), Buffer.from('\nz')]);
  const a = mkfile(big), b = mkfile(big);
  const r = await run(base({ sourceManifest: { r: { file: a, offset: 200001 } }, destManifest: { r: { file: b, offset: 200001 } } }));
  assert.equal(r.routes.identical, 1);
});

test('invalid manifests and inputs are rejected without touching files', async () => {
  assert.deepEqual((await run({})).reasons, ['inputs_missing']);
  let r = await run(base({ sourceManifest: { r: { file: 'x', offset: -1 } } }));
  assert.deepEqual(r.reasons, ['source_manifest_invalid']);
  r = await run(base({ destManifest: [] }));
  assert.deepEqual(r.reasons, ['dest_manifest_invalid']);
  r = await run(base({ sourceManifest: { a: { file: 'x', offset: 0 }, b: { file: 'x', offset: 0 } }, maxRoutes: 1 }));
  assert.deepEqual(r.reasons, ['source_manifest_too_many_routes']);
});
