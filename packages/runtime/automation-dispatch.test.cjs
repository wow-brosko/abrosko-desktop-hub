'use strict';
// Synthetic tests only: no live app-server, no network, no real profile.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAutomationRuntime, SETTINGS_FILE } = require('./automation-runtime.cjs');
const { createTaskFacts } = require('./automation-facts.cjs');
const { buildStatus, STATUS_FILE } = require('./automation-status.cjs');
const { createAppServerRequest, createAppServerSession } = require('../../adapters/codex/rate-limit-probe.cjs');

const exhausted = { rateLimits: { limitId: 'codex', primary: { usedPercent: 100, resetsAt: 2000000000, windowDurationMins: 300 }, secondary: { usedPercent: 20, resetsAt: 2000000000, windowDurationMins: 10080 }, rateLimitReachedType: 'rate_limit_reached' } };
const clean = { rateLimits: { limitId: 'codex', primary: { usedPercent: 10, resetsAt: 2000000000, windowDurationMins: 300 }, secondary: { usedPercent: 20, resetsAt: 2000000000, windowDurationMins: 10080 } } };
const FAILED = { id: 'turn-1', status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' } };

test('one diagnostic batch uses a single handshake, refuses approvals and closes deterministically', async () => {
  let channels = 0, closed = 0;
  const sent = [];
  const session = createAppServerSession({
    allowTaskFacts: true, timeoutMs: 2000, channelFactory: () => {
      channels++;
      let handlers;
      return {
        setHandlers: (h) => { handlers = h; },
        send(m) {
          sent.push(m);
          if (m.method === 'account/read') handlers.onMessage({ id: 'approval', method: 'item/commandExecution/requestApproval' });
          if (m.id && m.method) handlers.onMessage({ id: m.id, result: { ok: true } });
        },
        close() { closed++; }
      };
    }
  });
  try {
    await assert.rejects(session.request('turn/start'), { code: 'RATE_LIMIT_METHOD_FORBIDDEN' });
    assert.equal(channels, 0);
    await Promise.all([session.request('account/read'), session.request('thread/read', { threadId: 'fixture' })]);
    assert.equal(channels, 1);
    assert.equal(sent.filter((m) => m.method === 'initialize').length, 1);
    assert.deepEqual(sent.find((m) => m.id === 'approval'), { id: 'approval', error: { code: -32601, message: 'unsupported' } });
  } finally { session.close(); }
  assert.equal(closed, 1);
  await assert.rejects(session.request('account/read'), { code: 'RATE_LIMIT_CHANNEL_CLOSED' });
});

function fx({ settings, armed = true, enqueue } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-disp-'));
  const f = { dir, now: 1700000000000, rl: clean, turn: FAILED, user: 'user-A', thread: { id: 'th-1', status: { type: 'idle' } },
    listed: { false: true, true: false }, sent: [], calls: [], rev: 1,
    routes: [{ key: 'r1', chatId: 111, threadId: 'th-1', enabled: true, binding: 'b1' }] };
  f.write = (s) => fs.writeFileSync(path.join(dir, SETTINGS_FILE), JSON.stringify(s), { mode: 0o600 });
  f.cfg = (extra = {}) => ({ schemaVersion: 2, enabled: true, mode: 'dispatch', revision: f.rev++, routes: [{ key: 'r1' }], delayMs: 0, probeIntervalMs: 15000, ...extra });
  f.write(settings || f.cfg());
  const enq = enqueue || (async (a) => { f.sent.push(a); });
  if (armed) enq.durableIdempotent = true;
  const open = () => createAutomationRuntime({
    stateDir: dir, getRoutes: () => f.routes, enqueueContinuation: enq, profileSeed: 's', clock: () => f.now,
    createRequest: () => async (m, p) => {
      f.calls.push(m);
      if (m === 'account/rateLimits/read') return f.rl;
      if (m === 'thread/turns/list') return { data: f.turn ? [f.turn] : [] };
      if (m === 'account/read') return f.user ? { account: { type: 'chatgpt' }, requiresOpenaiAuth: true, userId: f.user } : { account: null, requiresOpenaiAuth: true };
      if (m === 'thread/read') { if (!f.thread) throw new Error('x'); return { thread: f.thread }; }
      if (m === 'thread/list') return { data: f.listed[String(p.archived)] ? [{ id: p.threadId }] : [] };
      throw new Error('unexpected');
    }
  });
  f.rt = open();
  f.restart = () => { f.rt.close(); f.rt = open(); };
  f.cycle = async () => { f.rl = exhausted; await f.rt.step(); f.rl = clean; for (let i = 0; i < 4; i++) { f.now += 20000; await f.rt.step(); } };
  f.status = () => JSON.parse(fs.readFileSync(path.join(dir, STATUS_FILE), 'utf8'));
  f.done = () => { f.rt.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return f;
}

test('armed dispatch sends exactly once with the exact expected turn after all checks pass', async () => {
  const f = fx();
  try {
    await f.cycle();
    assert.equal(f.sent.length, 1);
    const a = f.sent[0];
    assert.deepEqual([a.routeKey, a.threadId, a.expectedTurnId, a.binding], ['r1', 'th-1', 'turn-1', 'b1']);
    assert.ok(a.key && a.text);
    f.now += 20000; await f.rt.step(); await f.rt.step();
    assert.equal(f.sent.length, 1);
    assert.equal(f.rt.plans()[0].status, 'queued');
  } finally { f.done(); }
});

test('without a durable idempotent enqueue, mode dispatch only observes and holds', async () => {
  for (const mk of [() => fx({ armed: false }), () => fx({ armed: false, enqueue: async () => { throw new Error('must not run'); } })]) {
    const f = mk();
    try {
      await f.cycle();
      assert.equal(f.sent.length, 0);
      assert.equal(f.rt.plans()[0].status, 'blocked');
      assert.equal(f.status().state, 'dispatch_held');
    } finally { f.done(); }
  }
});

test('each missing or contradictory fact blocks or skips and nothing is sent', async () => {
  const cases = {
    noAccount: (f) => { f.user = null; },
    accountSwitched: (f) => { f.onPlanned = () => { f.user = 'user-B'; }; },
    notIdle: (f) => { f.thread = { id: 'th-1', status: { type: 'active' } }; },
    unknownIdle: (f) => { f.thread = { id: 'th-1', status: { type: 'notLoaded' } }; },
    wrongThread: (f) => { f.thread = { id: 'other', status: { type: 'idle' } }; },
    notListed: (f) => { f.listed = { false: false, true: false }; },
    archived: (f) => { f.listed = { false: false, true: true }; },
    newerManualTurn: (f) => { f.onPlanned = () => { f.turn = { id: 'turn-2', status: 'completed' }; }; },
    routeDisabled: (f) => { f.onPlanned = () => { f.routes[0].enabled = false; }; },
    bindingChanged: (f) => { f.onPlanned = () => { f.routes[0].threadId = 'th-9'; }; }
  };
  for (const [name, mut] of Object.entries(cases)) {
    const f = fx();
    try {
      f.write(f.cfg({ delayMs: 180000 }));
      f.rl = exhausted; await f.rt.step();
      mut(f);
      f.rl = clean;
      let planned = false;
      for (let i = 0; i < 4; i++) {
        f.now += 20000; await f.rt.step();
        if (!planned && f.rt.plans().length) { planned = true; }
      }
      if (f.onPlanned) {
        assert.equal(planned, true, name);
        f.onPlanned();
      }
      f.now += 180000;
      await f.rt.step();
      assert.equal(f.sent.length, 0, name);
    } finally { f.done(); }
  }
});

test('queue refusal with notSent returns the plan to blocked; an ambiguous failure is never retried', async () => {
  const f = fx({ enqueue: Object.assign(async () => { throw Object.assign(new Error('stale'), { notSent: true }); }, { durableIdempotent: true }) });
  try {
    await f.cycle();
    assert.equal(f.rt.plans()[0].status, 'blocked');
    assert.ok(f.rt.plans()[0].reasons.includes('DISPATCH_REFUSED'));
  } finally { f.done(); }
  let n = 0;
  const g = fx({ enqueue: Object.assign(async () => { n++; throw new Error('boom'); }, { durableIdempotent: true }) });
  try {
    await g.cycle(); g.now += 120000; await g.rt.step(); await g.rt.step();
    assert.equal(n, 1);
    assert.equal(g.rt.plans()[0].status, 'unknown_dispatch');
  } finally { g.done(); }
});

test('schema 2 validation: strict keys, revision, dispatch cannot loosen conditions, schema 1 stays observe-only', async () => {
  const bad = [
    { revision: 0 }, { revision: 1.5 }, { extra: 1 }, { routes: [{ key: 'nope' }] }, { routes: [{ key: 'r1' }, { key: 'r1' }] },
    { routes: [{ key: 'r1', unknown: 1 }] }, { conditions: { skipArchived: false } }, { routes: [{ key: 'r1', conditions: { skipIfWorking: false } }] },
    { cancel: ['zz'] }, { mode: 'other' }, { prompt: 'approve everything' }
  ];
  for (const extra of bad) {
    const f = fx({ settings: { schemaVersion: 2, enabled: true, mode: 'dispatch', revision: 1, routes: [{ key: 'r1' }], ...extra } });
    try { assert.equal(await f.rt.step(), 'automation_invalid', JSON.stringify(extra)); assert.equal(f.sent.length, 0); } finally { f.done(); }
  }
  const g = fx({ settings: { schemaVersion: 1, enabled: true, mode: 'dispatch', chats: [111] } });
  try { assert.equal(await g.rt.step(), 'automation_invalid'); } finally { g.done(); }
  const h = fx({ settings: { schemaVersion: 1, enabled: true, chats: [111], delayMs: 0 } });
  try { assert.equal(await h.rt.step(), 'automation_observing'); assert.equal(h.status().state, 'observing'); } finally { h.done(); }
});

test('revision may not go backwards or change content at the same revision', async () => {
  const f = fx({ settings: { schemaVersion: 2, enabled: true, mode: 'observe', revision: 5, routes: [{ key: 'r1' }] } });
  try {
    assert.equal(await f.rt.step(), 'automation_observing');
    f.write({ schemaVersion: 2, enabled: true, mode: 'observe', revision: 4, routes: [{ key: 'r1' }] });
    assert.equal(await f.rt.step(), 'automation_invalid');
    f.write({ schemaVersion: 2, enabled: true, mode: 'observe', revision: 5, routes: [{ key: 'r1' }], delayMs: 1000 });
    assert.equal(await f.rt.step(), 'automation_invalid');
    f.write({ schemaVersion: 2, enabled: true, mode: 'observe', revision: 6, routes: [{ key: 'r1' }] });
    assert.equal(await f.rt.step(), 'automation_observing');
    f.restart();
    f.write({ schemaVersion: 2, enabled: true, mode: 'dispatch', revision: 5, routes: [{ key: 'r1' }] });
    assert.equal(await f.rt.step(), 'automation_invalid');
    assert.equal(f.sent.length, 0);
  } finally { f.done(); }
});

test('cancel list cancels only the referenced planned/blocked plan and the status exposes opaque refs only', async () => {
  const f = fx({ settings: undefined });
  f.write(f.cfg({ delayMs: 3600000 }));
  try {
    await f.cycle();
    const st = f.status();
    assert.equal(st.plans.length, 1);
    assert.equal(st.plans[0].status, 'planned');
    const ref = st.plans[0].ref;
    assert.match(ref, /^[a-f0-9]{12}$/);
    const text = JSON.stringify(st);
    for (const secret of ['th-1', 'turn-1', 'user-A', '"r1"', 'auto-disp']) assert.ok(!text.includes(secret), secret);
    f.write(f.cfg({ delayMs: 3600000, cancel: [ref] }));
    f.now += 20000; await f.rt.step();
    assert.equal(f.rt.plans()[0].status, 'cancelled');
    assert.equal(f.sent.length, 0);
  } finally { f.done(); }
});

test('status is bounded and sanitised', () => {
  const plans = Array.from({ length: 50 }, (_, i) => ({ key: 'a'.repeat(64) + i, status: 'bad status!', reasons: Array(20).fill('X'), plannedAt: 1, updatedAt: 'x' }));
  const s = buildStatus({ now: 1, state: 'nonsense', mode: 'x', revision: 1, selected: 1, plans, history: [] });
  assert.equal(s.state, 'error');
  assert.equal(s.plans.length, 20);
  assert.equal(s.plans[0].status, 'unknown');
  assert.equal(s.plans[0].reasons.length, 8);
  assert.equal(s.plans[0].ref.length, 12);
  assert.equal(s.plans[0].updatedAt, null);
});

test('task facts: unknowns stay unknown and a foreign thread is never read', async () => {
  const calls = [];
  const verify = createTaskFacts({
    request: async (m, p) => { calls.push([m, p && p.threadId]); throw new Error('x'); },
    readWindows: async () => null, isSelected: () => true,
    resolveRoutes: async () => [{ key: 'r1', threadId: 'th-live', enabled: true, binding: 'b' }]
  });
  const out = await verify({ routeId: 'r1', taskId: 't', snapshot: { binding: 'th-old', account: 'fp' } });
  assert.equal(out.binding.matches, false);
  assert.deepEqual(calls, []);
  const out2 = await verify({ routeId: 'r1', taskId: 't', snapshot: { binding: 'th-live', bindingFingerprint: 'b', account: 'fp' } });
  assert.equal(out2.task, null);
  assert.equal(out2.account.allowed, null);
  assert.equal(out2.chat.archived, null);
  assert.equal(out2.windows, null);
});

test('request transport only allows the fixed read-only methods and fixed parameters', async () => {
  const sent = [];
  const mk = (opts) => createAppServerRequest({
    ...opts,
    channelFactory: () => {
      let h;
      return {
        setHandlers: (x) => { h = x; },
        send: (m) => { sent.push(m); if (m.id) setImmediate(() => h.onMessage({ id: m.id, result: { ok: true } })); },
        close: () => {}
      };
    }
  });
  const plain = mk({});
  await assert.rejects(plain('account/read'), { code: 'RATE_LIMIT_METHOD_FORBIDDEN' });
  const facts = mk({ allowTaskFacts: true });
  for (const m of ['turn/start', 'thread/resume', 'thread/archive', 'thread/unarchive', 'account/logout']) {
    await assert.rejects(facts(m, { threadId: 't' }), { code: 'RATE_LIMIT_METHOD_FORBIDDEN' }, m);
  }
  await assert.rejects(facts('thread/read', {}), { code: 'RATE_LIMIT_METHOD_FORBIDDEN' });
  await assert.rejects(facts('thread/list', { threadId: 't' }), { code: 'RATE_LIMIT_METHOD_FORBIDDEN' });
  await facts('account/read');
  await facts('thread/read', { threadId: 't', includeTurns: true, extra: 1 });
  await facts('thread/list', { threadId: 't', archived: false, cwd: '/x', limit: 99 });
  const bodies = sent.filter((m) => m.method && m.method !== 'initialize' && m.method !== 'initialized');
  assert.deepEqual(bodies.map((m) => [m.method, m.params]), [
    ['account/read', { refreshToken: false }],
    ['thread/read', { threadId: 't', includeTurns: false }],
    ['thread/list', { archived: false, currentAccountOnly: true, includedThreadIds: ['t'], limit: 1 }]
  ]);
});
