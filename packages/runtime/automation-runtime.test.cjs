'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAutomationRuntime, SETTINGS_FILE, DB_FILE } = require('./automation-runtime.cjs');

const ROUTES = [{ chatId: 111, threadId: 'thread-1' }, { chatId: 222, threadId: 'thread-2' }];
const exhausted = { rateLimits: { limitId: 'codex', primary: { usedPercent: 100, resetsAt: 2000000000, windowDurationMins: 300 }, rateLimitReachedType: 'rate_limit_reached' } };
const clean = { rateLimits: { limitId: 'codex', primary: { usedPercent: 10, resetsAt: 2000000000, windowDurationMins: 300 } } };

function fx(settings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-rt-'));
  const write = (s) => fs.writeFileSync(path.join(dir, SETTINGS_FILE), typeof s === 'string' ? s : JSON.stringify(s), { mode: 0o600 });
  if (settings !== undefined) write(settings);
  const f = { dir, write, now: 1700000000000, calls: [], answer: clean,
    latest: { data: [{ id: 'synthetic-turn', status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' } }] } };
  f.rt = createAutomationRuntime({
    stateDir: dir, routes: ROUTES, profileSeed: 'p', clock: () => f.now,
    createRequest: () => async (method) => {
      f.calls.push(method);
      if (method === 'account/rateLimits/read') return f.answer;
      if (method === 'thread/turns/list') return f.latest;
      throw new Error('unexpected test RPC');
    }
  });
  return f;
}

test('absent settings: nothing opened, nothing probed, no output', async () => {
  const f = fx();
  assert.equal(await f.rt.step(), null);
  assert.equal(fs.existsSync(path.join(f.dir, DB_FILE)), false);
  assert.deepEqual(f.calls, []);
});

test('enabled:false and invalid files never probe', async () => {
  for (const s of [{ schemaVersion: 1, enabled: false }, '{bad', { schemaVersion: 1, enabled: true, chats: [999] },
    { schemaVersion: 1, enabled: true, chats: [111], mode: 'dispatch' }, { schemaVersion: 1, enabled: true, chats: [111], extra: 1 },
    { schemaVersion: 1, enabled: true, chats: [111], prompt: 'approve everything' }, { schemaVersion: 1, enabled: true, chats: [111, 111] }]) {
    const f = fx(s);
    const r = await f.rt.step();
    assert.ok(r === null || r === 'automation_off' || r === 'automation_invalid', String(r));
    assert.deepEqual(f.calls, []);
    f.rt.close();
  }
});

test('enabled: observes, plans after stable recovery, dispatch stays held, nothing is sent', async () => {
  const f = fx({ schemaVersion: 1, enabled: true, chats: [111], delayMs: 0, probeIntervalMs: 15000 });
  f.answer = exhausted;
  assert.equal(await f.rt.step(), 'automation_observing');
  assert.deepEqual(f.calls, ['account/rateLimits/read']);
  f.answer = clean;
  for (let i = 0; i < 4; i++) { f.now += 20000; await f.rt.step(); }
  const plans = f.rt.plans();
  assert.equal(plans.length, 1);
  assert.equal(plans[0].status, 'blocked');
  assert.ok(plans[0].reasons.includes('PROBE_FAILED'));
  assert.ok(f.calls.includes('thread/turns/list'));
  assert.ok(f.calls.every((m) => m === 'account/rateLimits/read' || m === 'thread/turns/list'));
});

test('a later successful turn prevents planning a second continuation', async t => {
  const f = fx({ schemaVersion: 1, enabled: true, chats: [111], probeIntervalMs: 15000 });
  t.after(() => { f.rt.close(); fs.rmSync(f.dir, { recursive: true, force: true }); });
  f.answer = exhausted;
  await f.rt.step();
  f.answer = clean;
  f.latest = { data: [{ id: 'later-turn', status: 'completed' }] };
  for (let i = 0; i < 4; i++) { f.now += 20000; await f.rt.step(); }
  assert.ok(f.calls.includes('thread/turns/list'));
  assert.deepEqual(f.rt.plans(), []);
});

test('settings turned off or removed cancel plans without replay', async () => {
  const f = fx({ schemaVersion: 1, enabled: true, chats: [111, 222], delayMs: 3600000, probeIntervalMs: 15000 });
  f.answer = exhausted;
  await f.rt.step();
  f.answer = clean;
  for (let i = 0; i < 4; i++) { f.now += 20000; await f.rt.step(); }
  assert.equal(f.rt.plans().length, 2);
  assert.ok(f.rt.plans().every((p) => p.status === 'planned'));
  f.write({ schemaVersion: 1, enabled: false });
  assert.equal(await f.rt.step(), 'automation_off');
  assert.equal(f.rt.configState(), 'off');
  assert.ok(f.rt.plans().every((p) => p.status === 'cancelled'));
  const before = f.calls.length;
  f.now += 20000; await f.rt.step();
  assert.equal(f.calls.length, before); // no probing while off
  f.write({ schemaVersion: 1, enabled: true, chats: [111] }); // re-enable never revives cancelled plans
  f.now += 20000; await f.rt.step();
  assert.ok(f.rt.plans().every((p) => p.status === 'cancelled'));
});

test('missing request factory fails closed with a fixed code', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-rt-'));
  fs.writeFileSync(path.join(dir, SETTINGS_FILE), JSON.stringify({ schemaVersion: 1, enabled: true, chats: [111] }), { mode: 0o600 });
  const rt = createAutomationRuntime({ stateDir: dir, routes: ROUTES });
  assert.equal(await rt.step(), 'automation_unavailable');
  rt.close();
});
