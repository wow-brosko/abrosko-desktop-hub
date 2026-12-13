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

// ---- preflightLegacy API contract ----
// preflightLegacy({ legacy: <fixture path>, manifest: { <route uuid>: <byte size> } }) -> aggregate-only report.
// Root keys are route UUIDs -> {file, offset}; reserved sections (e.g. pending) are skipped. `file` is never opened.
const { preflightLegacy } = require('./migration-preflight.cjs');
const U = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const leg = (v) => cur(v);

test('legacy: ready when all routes valid and offsets within manifest sizes', () => {
  const decoy = path.join(dir, 'SECRET-DECOY.log'); // must never be created or opened
  const f = leg({ [U(1)]: { file: decoy, offset: 10, extra: 'SECRET-X' }, [U(2)]: { file: 'SECRET-b.log', offset: 5 }, pending: {} });
  const files = fs.readdirSync(dir).length, before = fs.readFileSync(f);
  const r = preflightLegacy({ legacy: f, manifest: { [U(1)]: 10, [U(2)]: 100 } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.reasons, []);
  assert.deepEqual(r.legacy, { routes: 2, valid: 2, malformed: 0, missing_sources: 0, cursor_ahead: 0, ready: 2, reserved_sections: 1, manifest_unreferenced: 0 });
  assert.equal(r.dry_run, true); assert.equal(r.network, false); assert.equal(r.state_applied, false);
  const out = JSON.stringify(r);
  for (const bad of ['SECRET', dir, '00000000-', '.log']) assert.ok(!out.includes(bad));
  assert.equal(fs.existsSync(decoy), false);
  assert.equal(fs.readdirSync(dir).length, files);
  assert.ok(before.equals(fs.readFileSync(f)));
});

test('legacy: malformed, missing source, and cursor-ahead are reported distinctly and never ready', () => {
  const f = leg({
    [U(1)]: { file: 'a', offset: 1 },     // ready
    [U(2)]: { file: 'a', offset: 50 },    // ahead (size 10)
    [U(3)]: { file: 'a', offset: 0 },     // no manifest entry
    [U(4)]: { file: 'a', offset: -1 },    // malformed
    'not-a-uuid': { file: 'a', offset: 0 }, // malformed
    [U(5)]: 'str',                        // malformed
    [U(6)]: { file: 7, offset: 0 },       // malformed
    pending: [],
  });
  const r = preflightLegacy({ legacy: f, manifest: { [U(1)]: 5, [U(2)]: 10, [U(9)]: 1 } });
  assert.equal(r.ok, false);
  assert.deepEqual(r.reasons, ['legacy_malformed_entries', 'legacy_missing_sources', 'legacy_cursor_ahead_of_source', 'legacy_manifest_has_unreferenced_routes', 'legacy_pending_invalid']);
  assert.deepEqual(r.legacy, { routes: 7, valid: 3, malformed: 4, missing_sources: 1, cursor_ahead: 1, ready: 1, reserved_sections: 1, manifest_unreferenced: 1 });
  assert.ok(!JSON.stringify(r).includes('not-a-uuid'));
});

test('legacy: input errors are stable and manifest is required', () => {
  const ok = leg({ [U(1)]: { file: 'a', offset: 0 } }), m = { [U(1)]: 0 };
  assert.deepEqual(preflightLegacy({}).reasons, ['inputs_missing']);
  assert.deepEqual(preflightLegacy({ legacy: ok }).reasons, ['manifest_missing']);
  assert.deepEqual(preflightLegacy({ legacy: ok, manifest: { x: 1 } }).reasons, ['manifest_invalid']);
  assert.deepEqual(preflightLegacy({ legacy: ok, manifest: { [U(1)]: -1 } }).reasons, ['manifest_invalid']);
  assert.deepEqual(preflightLegacy({ legacy: path.join(dir, 'nope.json'), manifest: m }).reasons, ['legacy_missing']);
  assert.deepEqual(preflightLegacy({ legacy: leg('{bad'), manifest: m }).reasons, ['legacy_invalid_json']);
  assert.deepEqual(preflightLegacy({ legacy: leg('[]'), manifest: m }).reasons, ['legacy_invalid_shape']);
  assert.equal(preflightLegacy({ legacy: ok, manifest: m }).ok, true);
  assert.equal(preflightLegacy({ legacy: leg({}), manifest: m }).legacy.manifest_unreferenced, 1);
});

test('legacy refuses a successful rehearsal while acknowledgements need reconciliation', () => {
  const source = leg({ [U(1)]: { file: 'fixture', offset: 0 }, pending: { 'synthetic-command': 'claimed' } });
  const r = preflightLegacy({ legacy: source, manifest: { [U(1)]: 2 } });
  assert.equal(r.ok, false);
  assert.equal(r.pending_acknowledgements, 1);
  assert.deepEqual(r.reasons, ['legacy_pending_requires_reconciliation']);
  assert.ok(!JSON.stringify(r).includes('synthetic-command'));
});

test('legacy: normalized mode is unchanged and prototype keys do not satisfy the manifest', () => {
  const r = preflightLegacy({ legacy: leg({ constructor: { file: 'a', offset: 0 } }), manifest: {} });
  assert.equal(r.legacy.malformed, 1);
  assert.equal(r.ok, false);
  assert.equal(preflight({ source: mk(['waiting']), cursor: cur({ event_seq: 1 }) }).ok, true);
});

test('unrecognized command status is unsupported, not replayable', () => {
  const src = mk(['mystery']);
  const r = preflight({ source: src, cursor: cur({ event_seq: 0 }) });
  assert.deepEqual(r.reasons, ['source_schema_unsupported']);
  assert.equal(r.ambiguous, undefined);
});
