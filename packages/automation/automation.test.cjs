'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { Store } = require('../core/store.cjs');
const cfgMod = require('./automation-config.cjs');
const { createScheduler, createSafeLocalQueue } = require('./automation-scheduler.cjs');
const { createIpc } = require('./automation-ipc.cjs');

const EP = '11111111-1111-1111-1111-111111111111', EP2 = '33333333-3333-3333-3333-333333333333';
function setup(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autocfg-')), file = path.join(dir, 'hub.sqlite');
  const env = { dir, file, now: 1800000000000 };
  const clock = () => env.now;
  env.open = () => {
    env.db = new Store(file);
    env.config = cfgMod.createConfigStore({ db: env.db, clock, migration: opts.migration });
    env.sent = [];
    env.probeFor = {};
    env.queue = async (route, text, key) => { if (env.failQueue) throw Error('net'); env.sent.push({ route, text, key }); };
    env.notes = [];
    env.sched = createScheduler({ db: env.db, config: env.config, clock, queue: (...a) => env.queue(...a),
      probe: async ({ routeId }) => { if (env.probeThrows) throw Error('x'); return env.probeFor[routeId] ?? env.okProbe(routeId); },
      notify: async (c, d) => env.notes.push(c) });
  };
  env.okProbe = routeId => ({
    windows: { observedAt: env.now, items: [{ slot: 'primary', used: 10 }, { slot: 'secondary', used: 20 }] },
    task: { id: 'task-' + routeId, finished: false, working: false, manuallyContinued: false, limitInterrupted: true },
    binding: { matches: true }, account: { allowed: true, switchedAndContinued: false }, chat: { allowed: true, archived: false }
  });
  env.routes = (...ids) => ids.map((id, i) => ({ routeId: id, taskId: 'task-' + id, label: 'Chat ' + id, binding: null, active: i === 0, limitInterrupted: true }));
  env.episode = (id = EP) => ({ id, availableAt: env.now });
  env.close = () => { env.db.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  env.open();
  return env;
}
const v = f => f.config.get().version;
const set = (f, patch) => f.config.update(patch, { expectedVersion: v(f), actor: 'test' });

test('defaults: three-minute delay for new rule, migrated delay preserved, new notifications off', () => {
  const f = setup();
  try {
    const { config } = f.config.get();
    assert.equal(config.delayMs, 180000); assert.equal(config.delaySource, 'default');
    assert.equal(config.state, 'enabled'); assert.equal(config.targetMode, 'active_chat');
    assert.ok(Object.values(config.notifications).every(x => x === false));
  } finally { f.close(); }
  const g = setup({ migration: { migratedDelayMs: 150000, notifications: { limit5h_restored: true } } });
  try {
    const { config } = g.config.get();
    assert.equal(config.delayMs, 150000); assert.equal(config.delaySource, 'migrated');
    assert.equal(config.notifications.limit5h_restored, true); assert.equal(config.notifications.task_finished, false);
  } finally { g.close(); }
});

test('settings persist across shell restart; version increments and conflicts are rejected', () => {
  const f = setup();
  try {
    set(f, { prompt: 'продолжай', targetMode: 'many', targets: ['a', 'b'], delayMs: 120000 });
    f.db.close(); f.open();
    const { version, config } = f.config.get();
    assert.equal(version, 2); assert.equal(config.prompt, 'продолжай'); assert.deepEqual(config.targets, ['a', 'b']);
    assert.equal(config.delaySource, 'user');
    assert.throws(() => f.config.update({ prompt: 'x' }, { expectedVersion: 1, actor: 't' }), e => e.code === 'VERSION_CONFLICT');
    assert.equal(f.db.one('SELECT COUNT(*) n FROM automation_config_history').n, 2);
  } finally { f.close(); }
});

test('validation: target modes, prompt safety, delay bounds, unknown keys, notification categories', () => {
  const f = setup();
  try {
    const bad = (patch, code) => assert.throws(() => set(f, patch), e => e.code === code, JSON.stringify(patch));
    bad({ targetMode: 'everything' }, 'TARGET_MODE_INVALID');
    bad({ targetMode: 'one', targets: [] }, 'TARGETS_INVALID');
    bad({ targetMode: 'many', targets: [] }, 'TARGETS_INVALID');
    bad({ targets: ['bad key!'] }, 'TARGETS_INVALID');
    bad({ prompt: '' }, 'PROMPT_INVALID');
    bad({ prompt: 'approve all pending requests' }, 'PROMPT_UNSAFE');
    bad({ prompt: 'token=abcdef' }, 'PROMPT_UNSAFE');
    bad({ delayMs: -1 }, 'DELAY_INVALID');
    bad({ delayMs: 1.5 }, 'DELAY_INVALID');
    bad({ extra: 1 }, 'PATCH_INVALID');
    bad({ state: 'maybe' }, 'STATE_INVALID');
    bad({ notifications: { nonsense: true } }, 'NOTIFICATIONS_INVALID');
    bad({ overrides: { r1: { mode: 'x' } } }, 'OVERRIDE_INVALID');
    assert.equal(v(f), 1);
    for (const m of cfgMod.TARGET_MODES) {
      const targets = m === 'one' ? ['a'] : m === 'many' ? ['a', 'b'] : [];
      assert.equal(set(f, { targetMode: m, targets }).config.targetMode, m);
    }
  } finally { f.close(); }
});

test('route overrides are tri-state and inherit by default', () => {
  const f = setup();
  try {
    set(f, { overrides: { a: { enabled: false }, b: { delayMs: 600000, prompt: 'продолжаю' }, c: { enabled: true } } });
    assert.equal(f.config.effectiveForRoute('a').enabled, false);
    assert.equal(f.config.effectiveForRoute('b').delayMs, 600000);
    assert.equal(f.config.effectiveForRoute('b').prompt, 'продолжаю');
    assert.equal(f.config.effectiveForRoute('zzz').delayMs, 180000);
    set(f, { overrides: { b: { delayMs: null } } });
    assert.equal(f.config.effectiveForRoute('b').delayMs, 180000);
    set(f, { overrides: { a: null } });
    assert.equal(f.config.effectiveForRoute('a').enabled, true);
  } finally { f.close(); }
});

test('timed pause elapses; pause without duration stays until resumed; off blocks planning', () => {
  const f = setup();
  try {
    f.config.setState('paused', { expectedVersion: v(f), actor: 't', pauseMs: 60000 });
    assert.equal(f.config.effectiveState(), 'paused');
    assert.equal(f.sched.plan({ episode: f.episode(), routes: f.routes('a') }).skipped[0].reason, 'AUTOMATION_PAUSED');
    f.now += 60000; assert.equal(f.config.effectiveState(), 'enabled');
    f.config.setState('paused', { expectedVersion: v(f), actor: 't' });
    f.now += 10 * 86400000; assert.equal(f.config.effectiveState(), 'paused');
    f.config.setState('off', { expectedVersion: v(f), actor: 't' });
    assert.equal(f.sched.plan({ episode: f.episode(), routes: f.routes('a') }).skipped[0].reason, 'AUTOMATION_OFF');
    assert.equal(f.sched.list().length, 0);
  } finally { f.close(); }
});

test('frozen selection: active chat change after planning does not redirect', async () => {
  const f = setup();
  try {
    const r = f.sched.plan({ episode: f.episode(), routes: f.routes('a', 'b') });
    assert.equal(r.created.length, 1);
    const plan = f.sched.list()[0];
    assert.equal(plan.routeId, 'a'); assert.equal(plan.plannedAt, f.now + 180000);
    assert.equal(plan.provenance.source, 'quota_recovery'); assert.equal(plan.snapshot.configVersion, 1);
    f.now += 180000; await f.sched.tick();
    assert.deepEqual(f.sent.map(x => x.route), ['a']);
    assert.equal(f.sent[0].text, cfgMod.defaults().prompt);
  } finally { f.close(); }
});

test('duplicate events and restart do not create or send twice; key is episode+task+route', async () => {
  const f = setup();
  try {
    set(f, { targetMode: 'all_allowed' });
    assert.equal(f.sched.plan({ episode: f.episode(), routes: f.routes('a', 'b') }).created.length, 2);
    const again = f.sched.plan({ episode: f.episode(), routes: f.routes('a', 'b') });
    assert.equal(again.created.length, 0); assert.equal(again.duplicates.length, 2);
    f.db.close(); f.open();
    assert.equal(f.sched.plan({ episode: f.episode(), routes: f.routes('a', 'b') }).created.length, 0);
    assert.equal(f.sched.plan({ episode: f.episode(EP2), routes: f.routes('a') }).created.length, 1); // new episode is new
    f.now += 180000; await f.sched.tick(); await f.sched.tick();
    assert.equal(f.sent.length, 3);
    assert.equal(new Set(f.sent.map(s => s.key)).size, 3);
    assert.ok(f.sched.history().some(e => e.kind === 'duplicate'));
  } finally { f.close(); }
});

test('per-route delays; disabled route is skipped at plan time', async () => {
  const f = setup();
  try {
    set(f, { targetMode: 'all_allowed', overrides: { a: { delayMs: 120000 }, b: { delayMs: 600000 }, c: { enabled: false } } });
    const r = f.sched.plan({ episode: f.episode(), routes: f.routes('a', 'b', 'c') });
    assert.equal(r.created.length, 2); assert.equal(r.skipped[0].reason, 'ROUTE_DISABLED');
    f.now += 120000; await f.sched.tick(); assert.deepEqual(f.sent.map(s => s.route), ['a']);
    f.now += 480000; await f.sched.tick(); assert.deepEqual(f.sent.map(s => s.route), ['a', 'b']);
  } finally { f.close(); }
});

test('disable after schedule, route disable after schedule, and settings change during wait', async () => {
  const f = setup();
  try {
    set(f, { targetMode: 'all_allowed' });
    f.sched.plan({ episode: f.episode(), routes: f.routes('a', 'b', 'c') });
    set(f, { overrides: { b: { enabled: false } }, prompt: 'продолжай' });
    f.now += 180000; await f.sched.tick();
    assert.deepEqual(f.sent.map(s => s.route).sort(), ['a', 'c']);
    assert.ok(f.sent.every(s => s.text === 'продолжай')); // effective current prompt, not the stale one
    assert.equal(f.sched.list().find(p => p.routeId === 'b').status, 'cancelled');
  } finally { f.close(); }
  const g = setup();
  try {
    g.sched.plan({ episode: g.episode(), routes: g.routes('a') });
    g.config.setState('off', { expectedVersion: v(g), actor: 't' });
    g.now += 180000; await g.sched.tick();
    assert.equal(g.sent.length, 0); assert.equal(g.sched.list()[0].status, 'cancelled');
    assert.deepEqual(g.sched.list()[0].reasons, ['AUTOMATION_OFF']);
  } finally { g.close(); }
});

test('pause after schedule defers, then dispatches after resume', async () => {
  const f = setup();
  try {
    f.sched.plan({ episode: f.episode(), routes: f.routes('a') });
    f.config.setState('paused', { expectedVersion: v(f), actor: 't' });
    f.now += 180000; await f.sched.tick(); await f.sched.tick();
    assert.equal(f.sent.length, 0); assert.equal(f.sched.list()[0].status, 'planned');
    assert.equal(f.sched.history().filter(e => e.kind === 'deferred').length, 1);
    f.config.setState('enabled', { expectedVersion: v(f), actor: 't' });
    await f.sched.tick(); assert.equal(f.sent.length, 1);
  } finally { f.close(); }
});

test('five-hour recovered but week still exhausted: deferred, never sent, then sent when both clear', async () => {
  const f = setup();
  try {
    f.sched.plan({ episode: f.episode(), routes: f.routes('a') });
    f.now += 180000;
    f.probeFor.a = f.okProbe('a'); f.probeFor.a.windows.items[1].used = 100;
    await f.sched.tick(); assert.equal(f.sent.length, 0);
    assert.deepEqual(f.sched.list()[0].reasons, ['WINDOW_STILL_BLOCKED']); assert.equal(f.sched.list()[0].status, 'planned');
    delete f.probeFor.a;
    await f.sched.tick(); assert.equal(f.sent.length, 1);
  } finally { f.close(); }
});

test('unknown states are first-class and block dispatch (never simulated success)', async () => {
  const mutate = {
    windows_missing: p => { delete p.windows; },
    windows_stale: p => { p.windows.observedAt -= 200000; },
    secondary_missing: p => { p.windows.items.pop(); },
    task_unknown: p => { p.task.working = null; },
    unfinished_unknown: p => { p.task.finished = null; },
    manual_unknown: p => { p.task.manuallyContinued = undefined; },
    binding_unknown: p => { delete p.binding; },
    account_unknown: p => { p.account.allowed = null; },
    switch_unknown: p => { delete p.account.switchedAndContinued; },
    chat_unknown: p => { delete p.chat; }
  };
  for (const [name, fn] of Object.entries(mutate)) {
    const f = setup();
    try {
      f.sched.plan({ episode: f.episode(), routes: f.routes('a') });
      f.now += 180000;
      f.probeFor.a = f.okProbe('a'); fn(f.probeFor.a);
      await f.sched.tick();
      assert.equal(f.sent.length, 0, name);
      assert.equal(f.sched.list()[0].status, 'blocked', name);
    } finally { f.close(); }
  }
  const f = setup();
  try {
    f.sched.plan({ episode: f.episode(), routes: f.routes('a') }); f.now += 180000; f.probeThrows = true;
    await f.sched.tick(); assert.equal(f.sent.length, 0); assert.deepEqual(f.sched.list()[0].reasons, ['PROBE_FAILED']);
    f.probeThrows = false; assert.equal((await f.sched.runNow(f.sched.list()[0].key, 'u')).status, 'queued');
  } finally { f.close(); }
});

test('concurrent work, manual continuation, finished task, binding change and account switch skip', async () => {
  const cases = {
    TASK_WORKING_WAITING: p => { p.task.working = true; },
    MANUALLY_CONTINUED: p => { p.task.manuallyContinued = true; },
    TASK_FINISHED: p => { p.task.finished = true; },
    BINDING_MISMATCH: p => { p.binding.matches = false; },
    ACCOUNT_SWITCHED_CONTINUED: p => { p.account.switchedAndContinued = true; },
    ACCOUNT_NOT_ALLOWED: p => { p.account.allowed = false; },
    CHAT_ARCHIVED: p => { p.chat.archived = true; },
    CHAT_NOT_ALLOWED: p => { p.chat.allowed = false; },
    TASK_IDENTITY_CHANGED: p => { p.task.id = 'other'; }
  };
  for (const [code, fn] of Object.entries(cases)) {
    const f = setup();
    try {
      f.sched.plan({ episode: f.episode(), routes: f.routes('a') }); f.now += 180000;
      f.probeFor.a = f.okProbe('a'); fn(f.probeFor.a);
      await f.sched.tick();
      assert.equal(f.sent.length, 0, code);
      assert.ok(f.sched.list()[0].reasons.includes(code), code + ' ' + f.sched.list()[0].reasons);
      // The active work case is only deferred; the rest are terminal.
      assert.equal(f.sched.list()[0].status, code === 'TASK_WORKING_WAITING' ? 'planned' : 'skipped', code);
    } finally { f.close(); }
  }
});

test('week cap: both windows must be verified even if only one has recovered; skipIfWorking without wait skips', async () => {
  const f = setup();
  try {
    f.sched.plan({ episode: f.episode(), routes: f.routes('a') }); f.now += 180000;
    f.probeFor.a = f.okProbe('a'); f.probeFor.a.windows.items = [{ slot: 'primary', used: 0 }];
    await f.sched.tick(); assert.equal(f.sent.length, 0); assert.equal(f.sched.list()[0].status, 'blocked');
  } finally { f.close(); }
  const g = setup();
  try {
    set(g, { conditions: { waitForCurrentTask: false } });
    g.sched.plan({ episode: g.episode(), routes: g.routes('a') }); g.now += 180000;
    g.probeFor.a = g.okProbe('a'); g.probeFor.a.task.working = true;
    await g.sched.tick(); assert.equal(g.sched.list()[0].status, 'skipped'); assert.deepEqual(g.sched.list()[0].reasons, ['TASK_WORKING']);
  } finally { g.close(); }
});

test('limit_interrupted mode and active_chat mode select at plan time only', async () => {
  const f = setup();
  try {
    set(f, { targetMode: 'limit_interrupted' });
    const rs = f.routes('a', 'b'); rs[1].limitInterrupted = false;
    assert.equal(f.sched.plan({ episode: f.episode(), routes: rs }).created.length, 1);
    assert.equal(f.sched.list()[0].routeId, 'a');
    f.now += 180000; f.probeFor.a = f.okProbe('a'); f.probeFor.a.task.limitInterrupted = false;
    await f.sched.tick(); assert.deepEqual(f.sched.list()[0].reasons, ['TASK_NOT_LIMIT_INTERRUPTED']);
  } finally { f.close(); }
});

test('cancel, reschedule and run-now; run-now still re-checks', async () => {
  const f = setup();
  try {
    set(f, { targetMode: 'all_allowed' });
    f.sched.plan({ episode: f.episode(), routes: f.routes('a', 'b', 'c') });
    const [a, b, c] = ['a', 'b', 'c'].map(id => f.sched.list().find(p => p.routeId === id).key);
    assert.equal(f.sched.cancel(a, 'u').status, 'cancelled');
    assert.throws(() => f.sched.cancel(a, 'u'), e => e.code === 'PLAN_NOT_CANCELLABLE');
    assert.equal(f.sched.reschedule(b, f.now + 900000, 'u').plannedAt, f.now + 900000);
    assert.throws(() => f.sched.reschedule(b, 'soon', 'u'), e => e.code === 'PLAN_TIME_INVALID');
    f.probeFor.c = f.okProbe('c'); f.probeFor.c.task.working = true;
    assert.equal((await f.sched.runNow(c, 'u')).status, 'planned'); assert.equal(f.sent.length, 0);
    f.probeFor.c.task.working = false;
    assert.equal((await f.sched.runNow(c, 'u')).status, 'queued');
    f.now += 180000; await f.sched.tick(); assert.deepEqual(f.sent.map(s => s.route), ['c']);
    f.now += 720000; await f.sched.tick(); assert.deepEqual(f.sent.map(s => s.route), ['c', 'b']);
  } finally { f.close(); }
});

test('shell restart: overdue plan is re-verified, very stale plan expires, dispatching becomes unknown and is never replayed', async () => {
  const f = setup();
  try {
    set(f, { targetMode: 'all_allowed' });
    f.sched.plan({ episode: f.episode(), routes: f.routes('a', 'b') });
    f.db.close(); f.now += 180000 + 120000; f.open();
    f.probeFor.a = f.okProbe('a'); f.probeFor.a.task.manuallyContinued = true;
    await f.sched.tick();
    assert.deepEqual(f.sent.map(s => s.route), ['b']);
    assert.equal(f.sched.list().find(p => p.routeId === 'a').status, 'skipped');
  } finally { f.close(); }
  const g = setup();
  try {
    g.sched.plan({ episode: g.episode(), routes: g.routes('a') });
    g.db.close(); g.now += 3 * 3600000; g.open(); await g.sched.tick();
    assert.equal(g.sent.length, 0); assert.deepEqual(g.sched.list()[0].reasons, ['EXPIRED']);
  } finally { g.close(); }
  const h = setup();
  try {
    h.sched.plan({ episode: h.episode(), routes: h.routes('a') });
    h.db.run("UPDATE automation_plans SET status='dispatching'");
    h.db.close(); h.now += 180000; h.open(); await h.sched.tick();
    assert.equal(h.sent.length, 0); assert.equal(h.sched.list()[0].status, 'unknown_dispatch');
    await assert.rejects(h.sched.runNow(h.sched.list()[0].key, 'u'), e => e.code === 'PLAN_NOT_RUNNABLE');
    assert.equal(h.sent.length, 0);
  } finally { h.close(); }
});

test('queue failure leaves unknown_dispatch and is not retried', async () => {
  const f = setup();
  try {
    f.sched.plan({ episode: f.episode(), routes: f.routes('a') }); f.now += 180000; f.failQueue = true;
    await f.sched.tick(); f.failQueue = false; await f.sched.tick();
    assert.equal(f.sent.length, 0); assert.equal(f.sched.list()[0].status, 'unknown_dispatch');
    await assert.rejects(f.sched.runNow(f.sched.list()[0].key, 'u'), e => e.code === 'PLAN_NOT_RUNNABLE');
  } finally { f.close(); }
});

test('concurrent ticks cannot double-dispatch', async () => {
  const f = setup();
  try {
    f.sched.plan({ episode: f.episode(), routes: f.routes('a') }); f.now += 180000;
    await Promise.all([f.sched.tick(), f.sched.tick(), f.sched.runNow(f.sched.list()[0].key, 'u').catch(() => {})]);
    assert.equal(f.sent.length, 1);
  } finally { f.close(); }
});

// Controlled-probe helper: the probe parks until the test releases it, so changes can land mid-await.
function setupGated() {
  const f = setup();
  const g = { entered: null };
  g.arm = () => {
    g.entered = new Promise(r => { g.enter = r; });
    g.released = new Promise(r => { g.release = r; });
  };
  f.sched = createScheduler({ db: f.db, config: f.config, clock: () => f.now, queue: (...a) => f.queue(...a),
    probe: async ({ routeId }) => { if (g.released) { g.enter(); await g.released; } return f.probeFor[routeId] ?? f.okProbe(routeId); },
    notify: async (c) => f.notes.push(c) });
  return { f, g };
}

test('race: automation turned off during the awaited probe cancels and sends nothing', async () => {
  const { f, g } = setupGated();
  try {
    f.sched.plan({ episode: f.episode(), routes: f.routes('a') }); f.now += 180000;
    g.arm(); const t = f.sched.tick(); await g.entered;
    f.config.setState('off', { expectedVersion: v(f), actor: 't' });
    g.release(); await t;
    assert.equal(f.sent.length, 0);
    assert.equal(f.sched.list()[0].status, 'cancelled'); assert.deepEqual(f.sched.list()[0].reasons, ['AUTOMATION_OFF']);
  } finally { f.close(); }
});

test('race: pause, route disable and target change during the probe are enforced', async () => {
  for (const [name, change, expectStatus] of [
    ['pause', f => f.config.setState('paused', { expectedVersion: v(f), actor: 't' }), 'planned'],
    ['route', f => set(f, { overrides: { a: { enabled: false } } }), 'cancelled'],
    ['target', f => set(f, { targetMode: 'one', targets: ['zzz'] }), 'cancelled']
  ]) {
    const { f, g } = setupGated();
    try {
      f.sched.plan({ episode: f.episode(), routes: f.routes('a') }); f.now += 180000;
      g.arm(); const t = f.sched.tick(); await g.entered;
      change(f); g.release(); await t;
      assert.equal(f.sent.length, 0, name); assert.equal(f.sched.list()[0].status, expectStatus, name);
    } finally { f.close(); }
  }
});

test('race: prompt changed during the probe is the prompt that is sent', async () => {
  const { f, g } = setupGated();
  try {
    f.sched.plan({ episode: f.episode(), routes: f.routes('a') }); f.now += 180000;
    g.arm(); const t = f.sched.tick(); await g.entered;
    set(f, { prompt: 'продолжай' }); g.release(); await t;
    assert.deepEqual(f.sent.map(s => s.text), ['продолжай']);
  } finally { f.close(); }
});

test('race: cancel during the probe wins; negative probe result does not overwrite it', async () => {
  for (const bad of [false, true]) {
    const { f, g } = setupGated();
    try {
      f.sched.plan({ episode: f.episode(), routes: f.routes('a') }); f.now += 180000;
      if (bad) f.probeFor.a = { ...f.okProbe('a'), task: { ...f.okProbe('a').task, finished: true } };
      g.arm(); const t = f.sched.tick(); await g.entered;
      const key = f.sched.list()[0].key;
      f.sched.cancel(key, 'u'); g.release(); await t;
      assert.equal(f.sent.length, 0); const p = f.sched.list()[0];
      assert.equal(p.status, 'cancelled'); assert.deepEqual(p.reasons, ['USER_CANCELLED']);
      assert.equal(f.sched.history(key).filter(e => e.kind !== 'planned' && e.kind !== 'cancelled').length, 0);
    } finally { f.close(); }
  }
});

test('race: reschedule during the probe is honored, no dispatch before new time; negative result cannot clobber it', async () => {
  for (const bad of [false, true]) {
    const { f, g } = setupGated();
    try {
      f.sched.plan({ episode: f.episode(), routes: f.routes('a') }); f.now += 180000;
      if (bad) f.probeFor.a = { ...f.okProbe('a'), task: { ...f.okProbe('a').task, finished: true } };
      g.arm(); const t = f.sched.tick(); await g.entered;
      const key = f.sched.list()[0].key;
      f.sched.reschedule(key, f.now + 900000, 'u'); g.release(); await t;
      assert.equal(f.sent.length, 0);
      const p = f.sched.list()[0];
      assert.equal(p.status, 'planned'); assert.deepEqual(p.reasons, ['RESCHEDULED']); assert.equal(p.plannedAt, f.now + 900000);
      delete f.probeFor.a; g.released = null;
      f.now += 900000; await f.sched.tick(); assert.equal(f.sent.length, 1);
    } finally { f.close(); }
  }
});

test('race: run-now preserved while a tick is mid-probe; exactly one dispatch', async () => {
  const { f, g } = setupGated();
  try {
    f.sched.plan({ episode: f.episode(), routes: f.routes('a') }); f.now += 180000;
    g.arm(); const t = f.sched.tick(); await g.entered;
    const key = f.sched.list()[0].key;
    const rn = f.sched.runNow(key, 'u');
    g.release(); await Promise.all([t, rn]);
    assert.equal(f.sent.length, 1); assert.equal(f.sched.list()[0].status, 'queued');
  } finally { f.close(); }
});

test('race: run-now on a not-yet-due plan still dispatches after a probe await', async () => {
  const { f, g } = setupGated();
  try {
    f.sched.plan({ episode: f.episode(), routes: f.routes('a') });
    g.arm(); const rn = f.sched.runNow(f.sched.list()[0].key, 'u'); await g.entered; g.release(); await rn;
    assert.equal(f.sent.length, 1);
  } finally { f.close(); }
});

test('quota windows must be legitimate percentages and present exactly once; otherwise fail closed', async () => {
  const bads = { negative: -1, over: 101, nan: NaN, inf: Infinity, str: '10' };
  for (const [name, val] of Object.entries(bads)) {
    const f = setup();
    try {
      f.sched.plan({ episode: f.episode(), routes: f.routes('a') }); f.now += 180000;
      f.probeFor.a = f.okProbe('a'); f.probeFor.a.windows.items[0].used = val;
      await f.sched.tick(); assert.equal(f.sent.length, 0, name); assert.equal(f.sched.list()[0].status, 'blocked', name);
    } finally { f.close(); }
  }
  const f = setup();
  try {
    f.sched.plan({ episode: f.episode(), routes: f.routes('a') }); f.now += 180000;
    f.probeFor.a = f.okProbe('a'); f.probeFor.a.windows.items.push({ slot: 'primary', used: 0 });
    await f.sched.tick(); assert.equal(f.sent.length, 0); assert.equal(f.sched.list()[0].status, 'blocked');
  } finally { f.close(); }
});

test('provenance, snapshot and history are immutable; events are append-only', () => {
  const f = setup();
  try {
    f.sched.plan({ episode: f.episode(), routes: f.routes('a') });
    assert.throws(() => f.db.run("UPDATE automation_plans SET snapshot='{}'"), /IMMUTABLE/);
    assert.throws(() => f.db.run("UPDATE automation_plans SET provenance='{}'"), /IMMUTABLE/);
    assert.throws(() => f.db.run("UPDATE automation_plans SET route_id='z'"), /IMMUTABLE/);
    assert.throws(() => f.db.run('DELETE FROM automation_plans'), /IMMUTABLE/);
    assert.throws(() => f.db.run("UPDATE automation_plan_events SET kind='x'"), /IMMUTABLE/);
    assert.throws(() => f.db.run('DELETE FROM automation_plan_events'), /IMMUTABLE/);
  } finally { f.close(); }
});

test('notifications and automation are independent in both directions', async () => {
  const f = setup();
  try {
    set(f, { notifications: { auto_continue: false, limit5h_restored: false } });
    f.sched.plan({ episode: f.episode(), routes: f.routes('a') }); f.now += 180000; await f.sched.tick();
    assert.equal(f.sent.length, 1); assert.deepEqual(f.notes, []);
    set(f, { notifications: { auto_continue: true } });
    f.sched.plan({ episode: f.episode(EP2), routes: f.routes('a') }); f.now += 180000; await f.sched.tick();
    assert.equal(f.sent.length, 2); assert.deepEqual(f.notes, ['auto_continue']);
    set(f, { state: 'off' });
    assert.equal(f.config.notificationEnabled('auto_continue'), true); // off automation leaves notification settings alone
  } finally { f.close(); }
  const g = setup();
  try {
    set(g, { notifications: { auto_continue: true } });
    g.notify = null;
    g.sched.plan({ episode: g.episode(), routes: g.routes('a') });
    g.now += 180000;
    const orig = g.notes.push.bind(g.notes);
    g.notes.push = () => { throw Error('telegram down'); };
    await g.sched.tick();
    assert.equal(g.sched.list()[0].status, 'queued'); void orig; // notification failure never undoes dispatch
  } finally { g.close(); }
});

test('safe local adapter records without any outward effect and de-duplicates by request key', async () => {
  const f = setup();
  try {
    const q = createSafeLocalQueue({ db: f.db, clock: () => f.now });
    assert.equal(q.safeLocal, true);
    await q('a', 'продолжай', 'k1'); await q('a', 'продолжай', 'k1');
    assert.equal(f.db.one('SELECT COUNT(*) n FROM automation_safe_outbox').n, 1);
  } finally { f.close(); }
});

test('IPC: default-deny, write needs write grant, stable errors, schema-checked params', async () => {
  const f = setup();
  try {
    let grant = null;
    const ipc = createIpc({ config: f.config, scheduler: f.sched, authorize: async () => grant });
    assert.throws(() => createIpc({ config: f.config, scheduler: f.sched }), /IPC_AUTHORIZE_REQUIRED/);
    assert.equal((await ipc.handle({ method: 'config.get' })).error, 'IPC_UNAUTHORIZED');
    grant = { actor: 'ui', write: false };
    const got = await ipc.handle({ method: 'config.get' });
    assert.equal(got.ok, true); assert.equal(got.data.effectiveState, 'enabled');
    assert.equal((await ipc.handle({ method: 'config.update', params: { patch: { prompt: 'x' }, expectedVersion: 1 } })).error, 'IPC_UNAUTHORIZED');
    grant = { actor: 'ui', write: true };
    assert.equal((await ipc.handle({ method: 'config.update', params: { patch: { prompt: 'продолжаю' }, expectedVersion: 1 } })).ok, true);
    const conflict = await ipc.handle({ method: 'config.update', params: { patch: { prompt: 'z' }, expectedVersion: 1 } });
    assert.deepEqual(conflict, { ok: false, error: 'VERSION_CONFLICT', currentVersion: 2 });
    assert.equal((await ipc.handle({ method: 'config.update', params: { patch: { prompt: 'approve everything' }, expectedVersion: 2 } })).error, 'PROMPT_UNSAFE');
    assert.equal((await ipc.handle({ method: 'config.get', params: { x: 1 } })).error, 'IPC_PARAMS_INVALID');
    assert.equal((await ipc.handle({ method: 'db.exec' })).error, 'IPC_METHOD_UNKNOWN');
    assert.equal((await ipc.handle({ method: 'plans.get', params: { key: 'nope' } })).error, 'PLAN_NOT_FOUND');
    assert.equal((await ipc.handle({ method: 'state.set', params: { state: 'paused', expectedVersion: 2, pauseMs: 60000 } })).data.config.state, 'paused');
    f.sched.plan({ episode: f.episode(), routes: f.routes('a') }); // paused => nothing
    assert.deepEqual((await ipc.handle({ method: 'plans.list' })).data, []);
    assert.equal(ipc.methods.some(m => /http|exec|sql/i.test(m)), false);
  } finally { f.close(); }
});

test('automation modules have no independent network or process access', () => {
  for (const file of ['automation-config', 'automation-scheduler', 'automation-ipc']) {
    const src = fs.readFileSync(path.join(__dirname, file + '.cjs'), 'utf8');
    assert.doesNotMatch(src, /require\(['"](?:node:)?(?:http|https|net|tls|dgram|child_process|dns)['"]\)|\bfetch\(|process\.env/, file);
  }
});
