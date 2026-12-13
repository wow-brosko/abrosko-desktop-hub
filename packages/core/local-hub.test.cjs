'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { openHub, initHub, run } = require('./local-hub.cjs');

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-')), 'sub', 'hub.sqlite');

test('init creates db and status works; status on missing db fails without creating', () => {
  const f = tmp();
  assert.throws(() => run(['status', '--db', f]), { code: 'db_missing' });
  assert.equal(fs.existsSync(f), false);
  const s = run(['init', '--db', f]);
  assert.equal(s.network, false);
  assert.equal(run(['status', '--db', f]).chats, 0);
});

test('enqueue is idempotent; changed payload conflicts', () => {
  const hub = openHub(':memory:');
  const a = hub.enqueue({ request_id: 'r1', text: 'hello' });
  const b = hub.enqueue({ request_id: 'r1', text: 'hello' });
  assert.equal(a.id, b.id);
  assert.equal(hub.store.one('SELECT COUNT(*) n FROM commands').n, 1);
  assert.throws(() => hub.enqueue({ request_id: 'r1', text: 'other' }), { code: 'request_conflict' });
  assert.equal(hub.store.one('SELECT COUNT(*) n FROM chats').n, 1);
});

test('claim never replays accepted work; enqueue of accepted request does not re-wait', () => {
  const hub = openHub(':memory:');
  const q = hub.enqueue({ request_id: 'r1', text: 'hello' });
  assert.equal(hub.claim({}).claimed, true);
  assert.equal(hub.claim({}).claimed, false);
  assert.equal(hub.claim({ id: q.id }).claimed, false);
  assert.equal(hub.enqueue({ request_id: 'r1', text: 'hello' }).status, 'accepted');
  assert.equal(hub.claim({}).claimed, false);
});

test('accepted, session observed and completed stay distinct', () => {
  const hub = openHub(':memory:');
  const q = hub.enqueue({ request_id: 'r1', text: 'hello' });
  assert.throws(() => hub.observe({ id: q.id, source: 'session' }), { code: 'observe_requires_accepted' });
  hub.claim({ id: q.id });
  let s = hub.status();
  assert.deepEqual([s.commands.accepted, s.accepted_session_observed, s.accepted_unobserved, s.completed_with_evidence], [1, 0, 1, 0]);
  hub.observe({ id: q.id, source: 'session-seen' });
  s = hub.status();
  assert.deepEqual([s.commands.accepted, s.accepted_session_observed, s.completed_with_evidence], [1, 1, 0]);
  assert.throws(() => hub.ack({ id: q.id, status: 'completed' }), { code: 'evidence_required' });
  assert.equal(hub.status().commands.accepted, 1);
  assert.equal(hub.ack({ id: q.id, status: 'completed', evidence: 'fixture result' }).status, 'completed');
  assert.equal(hub.ack({ id: q.id, status: 'completed', evidence: 'fixture result' }).status, 'completed');
  assert.throws(() => hub.ack({ id: q.id, status: 'failed' }), { code: 'ack_conflict' });
});

test('ambiguous ack unknown is terminal and never reclaimed', () => {
  const hub = openHub(':memory:');
  const q = hub.enqueue({ request_id: 'r1', text: 'hello' });
  hub.claim({ id: q.id });
  hub.ack({ id: q.id, status: 'unknown' });
  assert.equal(hub.claim({ id: q.id }).claimed, false);
  assert.throws(() => hub.ack({ id: q.id, status: 'completed', evidence: 'late' }), { code: 'ack_conflict' });
});

test('credential-like command text is refused', () => {
  const hub = openHub(':memory:');
  assert.throws(() => hub.enqueue({ request_id: 'r1', text: 'k ' + 'sk-' + 'A'.repeat(20) }), { code: 'credential_like_text' });
});

test('state persists across reopen and no replay after restart', () => {
  const f = tmp();
  initHub(f);
  let hub = openHub(f);
  const q = hub.enqueue({ request_id: 'r1', text: 'hello' });
  hub.claim({ id: q.id }); hub.close();
  hub = openHub(f);
  assert.equal(hub.claim({}).claimed, false);
  assert.equal(hub.status().commands.accepted, 1);
  hub.close();
});

test('CLI requires explicit db', () => {
  assert.throws(() => run(['status'], {}), { code: 'db_required' });
});
