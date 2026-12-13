'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const crypto = require('node:crypto');
const C = require('../../packages/core/contracts.cjs');
const { redactMirrorText, MARK } = require('./mirror-redaction.cjs');
const { endpointFor, targetEndpointFor, acquire } = require('./single-instance.cjs');
const { createSafeLocalQueue, createScheduler } = require('../../packages/automation/automation-scheduler.cjs');
const { createConfigStore } = require('../../packages/automation/automation-config.cjs');
const { Store } = require('../../packages/core/store.cjs');

// Synthetic shapes only.
const SAMPLES = [
  'key sk-' + 'a1B2'.repeat(6),
  'tok ghp_' + 'x'.repeat(20),
  'tok github_pat_' + 'Z9'.repeat(10),
  'anth sk-ant-' + 'q'.repeat(16),
  'Authorization: Bearer ' + 'abcd1234'.repeat(3),
  'bot 1234567890:' + 'A'.repeat(30),
  'aws AKIA' + 'ABCDEFGHIJKLMNOP',
  'jwt eyJ' + 'abcdefgh' + '.' + 'ijklmnop' + '.' + 'qrstuvwx',
  '-----BEGIN PRIVATE KEY-----\nMIIBFAKE\n-----END PRIVATE KEY-----',
  '-----BEGIN PRIVATE KEY-----\ntruncated fake'
];

test('redaction output always satisfies the core text contract', () => {
  for (const s of SAMPLES) {
    const r = redactMirrorText('before ' + s + ' after');
    assert.equal(r.ok, true, s);
    assert.ok(r.redactions >= 1, s);
    assert.ok(r.text.includes(MARK));
    assert.doesNotThrow(() => C.text(r.text));
  }
});

test('redaction leaves benign text unchanged and rejects non-text/empty/too long', () => {
  assert.deepEqual(redactMirrorText('plain answer 42'), { ok: true, text: 'plain answer 42', redactions: 0 });
  assert.equal(redactMirrorText(5).ok, false);
  assert.equal(redactMirrorText('  ').reason, 'empty');
  assert.equal(redactMirrorText('x'.repeat(20), 10).reason, 'too_long');
});

test('redaction is idempotent', () => {
  const once = redactMirrorText(SAMPLES[0]).text;
  assert.equal(redactMirrorText(once).text, once);
});

test('singleton keys: stable per dir, distinct across dirs and targets', async () => {
  const d = require('node:os').tmpdir();
  assert.equal(endpointFor(d), endpointFor(d));
  assert.notEqual(endpointFor(d), endpointFor(d + '-other'));
  const cfg = { sshHost: 'Host.Example', sshPort: 22, localPort: 1 };
  assert.equal(targetEndpointFor(cfg), targetEndpointFor({ ...cfg, sshHost: 'u@host.example', localPort: 2 }));
  assert.notEqual(targetEndpointFor(cfg), targetEndpointFor({ ...cfg, sshPort: 23 }));
  assert.throws(() => targetEndpointFor({ sshHost: '', sshPort: 22, localPort: 1 }), { code: 'CONNECTOR_TARGET_INVALID' });
  const ep = endpointFor(d + '-' + crypto.randomUUID());
  const lock = await acquire(ep);
  await assert.rejects(acquire(ep), { code: 'CONNECTOR_ALREADY_RUNNING' });
  await lock.release();
});

test('quota-resume plan key is idempotent per episode/task/route', () => {
  const db = new Store(':memory:');
  const config = createConfigStore({ db });
  const sched = createScheduler({ db, config, queue: createSafeLocalQueue({ db }), probe: async () => ({}) });
  const episode = { id: crypto.randomUUID(), availableAt: 1000 };
  const routes = [{ routeId: 'r1', taskId: 't1', active: true }];
  const a = sched.plan({ episode, routes });
  const b = sched.plan({ episode, routes });
  assert.equal(a.created.length, 1);
  assert.deepEqual(b.duplicates, a.created);
  assert.equal(b.created.length, 0);
  const c = sched.plan({ episode: { ...episode, id: crypto.randomUUID() }, routes });
  assert.notEqual(c.created[0], a.created[0]);
  const safe = createSafeLocalQueue({ db });
  return Promise.all([safe('r1', 'x', 'k'), safe('r1', 'x', 'k')]).then(() =>
    assert.equal(db.one('SELECT COUNT(*) n FROM automation_safe_outbox').n, 1));
});
