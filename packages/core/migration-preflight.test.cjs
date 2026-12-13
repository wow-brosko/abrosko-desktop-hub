'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { preflight } = require('./migration-preflight.cjs');

const SCHEMA = `CREATE TABLE chats(id TEXT PRIMARY KEY);
CREATE TABLE events(seq INTEGER PRIMARY KEY, text TEXT);
CREATE TABLE commands(id TEXT PRIMARY KEY, status TEXT NOT NULL, result TEXT);`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;
const mk = (statuses, { schema = SCHEMA, events = 3 } = {}) => {
  const f = path.join(dir, 's' + n++ + '.sqlite'), db = new DatabaseSync(f);
  db.exec(schema);
  if (schema === SCHEMA) {
    db.exec("INSERT INTO chats VALUES('SECRET-ROUTE')");
    for (let i = 1; i <= events; i++) db.exec(`INSERT INTO events VALUES(${i},'SECRET-TEXT')`);
    statuses.forEach((s, i) => db.exec(`INSERT INTO commands VALUES('SECRET-ID${i}','${s}',NULL)`));
  }
  db.close();
  return f;
};
const cur = (v) => { const f = path.join(dir, 'c' + n++ + '.json'); fs.writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v)); return f; };

test('reports fenced accepted/unknown, valid cursor, leaks nothing, does not modify snapshot', () => {
  const src = mk(['waiting', 'accepted', 'accepted', 'unknown', 'completed']);
  const before = fs.readFileSync(src), files = fs.readdirSync(dir).length;
  const r = preflight({ source: src, cursor: cur({ event_seq: 2, token: 'SECRET-TOKEN' }) });
  assert.equal(r.ok, true);
  assert.deepEqual(r.ambiguous, { accepted: 2, unknown: 1, fenced: 3, replayable: 1, processing_inferred: false });
  assert.equal(r.cursor.valid, true);
  assert.equal(r.state_applied, false);
  assert.equal(r.network, false);
  const out = JSON.stringify(r);
  for (const bad of ['SECRET', dir, 's0', '.sqlite']) assert.ok(!out.includes(bad));
  assert.ok(before.equals(fs.readFileSync(src)));
  assert.equal(fs.readdirSync(dir).length, files + 1); // only the cursor fixture added
});

test('compare with target counts', () => {
  const src = mk(['accepted', 'waiting']), c = cur({ event_seq: 0 });
  const same = preflight({ source: src, target: mk(['accepted', 'waiting']), cursor: c, compare: true });
  assert.equal(same.counts_match, true);
  const diff = preflight({ source: src, target: mk(['waiting'], { events: 1 }), cursor: c, compare: true });
  assert.equal(diff.counts_match, false);
  assert.equal(diff.comparison.commands_accepted, 'differs');
  assert.equal(preflight({ source: src, target: mk([]), cursor: c }).comparison, undefined);
});

test('stable redacted reasons', () => {
  const src = mk(['waiting']);
  const reasons = (o) => preflight(o).reasons;
  assert.deepEqual(reasons({ source: src, cursor: path.join(dir, 'nope.json') }), ['cursor_missing']);
  assert.deepEqual(reasons({ source: src, cursor: cur('{bad') }), ['cursor_invalid_json']);
  assert.deepEqual(reasons({ source: src, cursor: cur({ event_seq: -1 }) }), ['cursor_invalid_shape']);
  assert.deepEqual(reasons({ source: src, cursor: cur({ event_seq: 99 }) }), ['cursor_ahead_of_source']);
  assert.deepEqual(reasons({ source: path.join(dir, 'nope.sqlite'), cursor: cur({ event_seq: 0 }) }), ['source_missing']);
  assert.equal(fs.existsSync(path.join(dir, 'nope.sqlite')), false);
  const junk = path.join(dir, 'junk.sqlite'); fs.writeFileSync(junk, 'not a database'.repeat(50));
  assert.deepEqual(reasons({ source: junk, cursor: cur({ event_seq: 0 }) }), ['source_corrupt', 'cursor_invalid_shape'].slice(0, 1));
  const odd = mk([], { schema: 'CREATE TABLE commands(id TEXT);' });
  assert.deepEqual(reasons({ source: odd, cursor: cur({ event_seq: 0 }) }), ['source_schema_unsupported']);
  const t = reasons({ source: src, target: junk, cursor: cur({ event_seq: 0 }), compare: true });
  assert.deepEqual(t, ['target_corrupt']);
  assert.deepEqual(reasons({}), ['inputs_missing']);
});

test('unrecognized command status is unsupported, not replayable', () => {
  const src = mk(['mystery']);
  const r = preflight({ source: src, cursor: cur({ event_seq: 0 }) });
  assert.deepEqual(r.reasons, ['source_schema_unsupported']);
  assert.equal(r.ambiguous, undefined);
});
