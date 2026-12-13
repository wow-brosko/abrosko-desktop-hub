'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { Store } = require('../core/store.cjs');
const cfgMod = require('./automation-config.cjs');
const { createScheduler } = require('./automation-scheduler.cjs');
const { createQuotaObserver, classify } = require('./quota-observer.cjs');
const { createRateLimitProbe, createAppServerRequest, normalizeRateLimits } = require('../../adapters/codex/rate-limit-probe.cjs');

const T = 'rate_limit_reached';
const win = (used, mins, resetsAt) => ({ usedPercent: used, windowDurationMins: mins, resetsAt });
const wire = (p, s, type = null, id = 'codex') => ({ rateLimits: { limitId: id, primary: p, secondary: s, rateLimitReachedType: type } });

function setup(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-')), file = path.join(dir, 'hub.sqlite');
  const env = { now: 1800000000000, wire: wire(win(10, 300, 1800003600), win(20, 10080, 1800500000)), sent: [], notes: [], profile: 'p1', ...opts };
  const clock = () => env.now;
  env.open = () => {
    env.db = new Store(file);
    env.config = cfgMod.createConfigStore({ db: env.db, clock });
    env.sched = createScheduler({ db: env.db, config: env.config, clock,
      queue: async (r, t, k) => { env.sent.push({ r, t, k }); },
      probe: async ({ routeId }) => ({
        windows: await env.obs.readWindows(),
        task: { id: 'task-' + routeId, finished: false, working: false, manuallyContinued: false, limitInterrupted: true },
        binding: { matches: true }, account: { allowed: true, switchedAndContinued: false }, chat: { allowed: true, archived: false } }),
      notify: async () => {} });
    env.probe = createRateLimitProbe({ request: async () => { if (env.fail) throw Error('SECRET-PATH'); return env.wire; }, profileId: env.profile, clock });
    env.obs = createQuotaObserver({ db: env.db, scheduler: env.sched, config: env.config, probe: env.probe, clock,
      listRoutes: async () => env.routes === undefined ? [{ routeId: 'a', taskId: 'task-a', active: true, limitInterrupted: true }] : env.routes,
      notify: async (c, d) => env.notes.push(c), minIntervalMs: 0, stableSamples: 2, stableMs: 20000 });
  };
  env.step = async (w, dt = 10000) => { env.now += dt; if (w !== undefined) env.wire = w; return env.obs.onWorkerLoop(); };
  env.close = () => { env.db.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  env.open();
  return env;
}
const full = () => wire(win(100, 300, 1800003600), win(20, 10080, 1800500000), T);
const ok = () => wire(win(5, 300, 1800010000), win(20, 10080, 1800500000));

test('probe normalizes seconds->ms, prefers rateLimitsByLimitId.codex, rejects unrelated and invalid', async () => {
  const n = normalizeRateLimits({ rateLimits: { limitId: 'other', primary: win(1, 300, 1) }, rateLimitsByLimitId: { codex: { limitId: 'codex', primary: win(50, 300, 1800000000) } } });
  assert.equal(n.ok, true); assert.equal(n.source, 'byLimitId'); assert.equal(n.windows.primary.resetsAt, 1800000000000);
  assert.equal(normalizeRateLimits({ rateLimits: { limitId: 'other', primary: win(1, 300, 1) } }).code, 'RATE_LIMIT_UNRELATED');
  assert.equal(normalizeRateLimits({ rateLimitsByLimitId: { x: { primary: win(1) } } }).code, 'RATE_LIMIT_UNRELATED');
  assert.equal(normalizeRateLimits({ rateLimits: { primary: win(101) } }).windows.primary.invalid, true);
  assert.equal(normalizeRateLimits({ rateLimits: {} }).code, 'RATE_LIMIT_RESULT_INVALID');
  assert.equal(normalizeRateLimits(null).code, 'RATE_LIMIT_RESULT_INVALID');
});

test('probe only sends the read method and returns fixed codes without raw error text', async () => {
  const calls = [];
  const p = createRateLimitProbe({ request: async m => { calls.push(m); throw Error('C:\\Fixture\\secret'); }, profileId: 'p1' });
  const r = await p();
  assert.deepEqual(calls, ['account/rateLimits/read']); assert.deepEqual(r, { ok: false, code: 'RATE_LIMIT_REQUEST_FAILED' });
  const sent = [];
  const req = createAppServerRequest({ channelFactory: () => { let h; return { setHandlers: x => { h = x; }, close() {}, send(m) { sent.push(m.method); if (m.id) setImmediate(() => h.onMessage({ id: m.id, result: m.method === 'initialize' ? {} : wire(win(1, 300, 1800000000)) })); } }; } });
  const res = await req('account/rateLimits/read');
  assert.ok(res.rateLimits); assert.deepEqual(sent, ['initialize', 'initialized', 'account/rateLimits/read']);
  await assert.rejects(req('turn/start', {}), { code: 'RATE_LIMIT_METHOD_FORBIDDEN' });
});

test('classify fails closed on absent/unknown type and invalid windows', () => {
  const S = new Set([T]);
  const mk = (p, type, extra = {}) => ({ ok: true, windows: { primary: p, secondary: null }, reachedType: type, typeValid: true, ...extra });
  assert.equal(classify(mk({ usedPercent: 100 }, null), S).code, 'TYPE_ABSENT');
  assert.equal(classify(mk({ usedPercent: 100 }, 'weird'), S).code, 'TYPE_UNKNOWN');
  assert.equal(classify(mk({ usedPercent: 50 }, T), S).code, 'TYPE_WITHOUT_WINDOW');
  assert.equal(classify(mk({ invalid: true }, null), S).code, 'WINDOW_INVALID');
  assert.equal(classify(mk({ usedPercent: 5 }, null, { typeValid: false }), S).code, 'TYPE_INVALID');
  assert.equal(classify(mk({ usedPercent: 100 }, T), S).kind, 'exhausted');
  assert.equal(classify(mk({ usedPercent: 5 }, null), S).kind, 'clean');
});

test('exhaustion -> stable recovery plans exactly once via scheduler; dispatches when due', async () => {
  const f = setup();
  try {
    f.config.update({ notifications: { limit5h_exhausted: true, limit5h_restored: true } }, { expectedVersion: 1, actor: 't' });
    assert.equal((await f.step(ok())).state, 'ok');
    assert.equal((await f.step(full())).event, 'exhausted');
    assert.equal(f.obs.diagnostics().state, 'exhausted');
    const r1 = await f.step(ok()); assert.equal(r1.state, 'recovering'); assert.equal(f.sched.list().length, 0);
    const r2 = await f.step(ok()); assert.equal(r2.event, 'none');
    const r3 = await f.step(ok()); assert.equal(r3.event, 'recovered'); assert.equal(r3.planning.planned, 1);
    assert.equal(f.sched.list().length, 1);
    for (let i = 0; i < 3; i++) await f.step(ok());
    assert.equal(f.sched.list().length, 1, 'no replan');
    assert.equal(f.sent.length, 0, 'not due before delay');
    await f.step(ok(), 200000);
    assert.equal(f.sent.length, 1); assert.equal(f.sched.list()[0].status, 'queued');
    await f.step(ok(), 10000); assert.equal(f.sent.length, 1);
    assert.deepEqual(f.notes, ['limit5h_exhausted', 'limit5h_restored']);
    assert.equal(f.obs.episodes().length, 1);
  } finally { f.close(); }
});

test('absent type at 100%, unknown type, failures and flapping never open or recover an episode', async () => {
  const f = setup();
  try {
    await f.step(wire(win(100, 300, 1800003600), null, null));
    assert.equal(f.obs.episodes().length, 0);
    await f.step(wire(win(100, 300, 1), null, 'mystery')); assert.equal(f.obs.episodes().length, 0);
    await f.step(wire(win(100, 300, 1), null, T, 'other')); assert.equal(f.obs.episodes().length, 0);
    f.fail = true; assert.equal((await f.step()).state, 'unknown'); f.fail = false;
    await f.step(full()); assert.equal(f.obs.episodes().length, 1);
    await f.step(ok()); await f.step(full()); // flap resets the streak
    await f.step(ok()); await f.step(ok());
    assert.equal(f.sched.list().length, 0, 'unstable: not recovered');
    f.fail = true; await f.step(); f.fail = false; // failure resets streak
    await f.step(ok()); assert.equal(f.sched.list().length, 0);
    assert.equal(f.obs.episodes().length, 1, 're-exhaustion in same open episode does not create a second');
  } finally { f.close(); }
});

test('clean snapshots with no observed exhaustion never plan', async () => {
  const f = setup();
  try { for (let i = 0; i < 6; i++) await f.step(ok(), 30000); assert.equal(f.sched.list().length, 0); assert.equal(f.obs.episodes().length, 0); } finally { f.close(); }
});

test('restart: open episode survives; recovered-before-plan is planned once after reopen; no duplicate', async () => {
  const f = setup();
  try {
    await f.step(full());
    f.db.close(); f.open();
    assert.equal(f.obs.diagnostics().state, 'exhausted');
    // Recover while route facts are unavailable, then reopen before first planning.
    f.routes = null;
    await f.step(ok()); await f.step(ok()); await f.step(ok());
    assert.equal(f.obs.episodes()[0].status, 'recovered');
    assert.equal(f.sched.list().length, 0);
    f.db.close(); f.open(); f.routes = undefined;
    await f.obs.planPending(); await f.obs.planPending();
    f.db.close(); f.open(); await f.obs.planPending();
    assert.equal(f.sched.list().length, 1);
    await f.step(full()); await f.step(ok()); await f.step(ok()); await f.step(ok());
    assert.equal(f.obs.episodes().length, 2, 'second exhaustion is a new generation');
    assert.equal(f.sched.list().length, 2);
    assert.notEqual(f.sched.list()[0].episodeId, f.sched.list()[1].episodeId);
  } finally { f.close(); }
});

test('paused automation defers planning, off closes it; config selection/cancel are reused', async () => {
  const f = setup();
  try {
    f.config.setState('paused', { expectedVersion: 1, actor: 't' });
    await f.step(full()); await f.step(ok()); await f.step(ok()); await f.step(ok());
    assert.equal(f.sched.list().length, 0); assert.equal(f.obs.episodes()[0].status, 'recovered');
    f.config.setState('enabled', { expectedVersion: 2, actor: 't' });
    await f.step(ok());
    assert.equal(f.sched.list().length, 1);
    const key = f.sched.list()[0].key; f.sched.cancel(key, 'u');
    await f.step(ok(), 500000);
    assert.equal(f.sent.length, 0); assert.equal(f.sched.list()[0].status, 'cancelled');
  } finally { f.close(); }
});

test('independent profile scopes keep separate generations; mismatched profile snapshots are ignored', async () => {
  const f = setup();
  try {
    const other = createQuotaObserver({ db: f.db, scheduler: f.sched, config: f.config, clock: () => f.now, listRoutes: async () => [],
      probe: Object.assign(async () => ({ ok: true, profileId: 'p1', observedAt: f.now, windows: { primary: { usedPercent: 100 }, secondary: null }, reachedType: T, typeValid: true }), { profileId: 'p2' }) });
    assert.equal((await other.onWorkerLoop()).code, 'PROFILE_MISMATCH'); assert.equal(other.episodes().length, 0);
    await f.step(full()); assert.equal(f.obs.episodes().length, 1); assert.equal(other.episodes().length, 0);
  } finally { f.close(); }
});

test('stale, out-of-order and duplicate snapshots are ignored; diagnostics hold no raw data', async () => {
  const f = setup();
  try {
    const snap = { ok: true, profileId: 'p1', observedAt: f.now - 500000, windows: { primary: { usedPercent: 100 }, secondary: null }, reachedType: T, typeValid: true };
    assert.equal((await f.obs.observe(snap)).code, 'SNAPSHOT_STALE');
    const fresh = { ...snap, observedAt: f.now };
    await f.obs.observe(fresh); assert.equal((await f.obs.observe(fresh)).code, 'SNAPSHOT_OUT_OF_ORDER');
    f.fail = true; const d = await f.step();
    const bad = await f.obs.observe({ ok: false, code: 'SECRET_SENTINEL' });
    assert.equal(bad.code, 'SNAPSHOT_UNUSABLE');
    const text = JSON.stringify([d, bad, f.obs.diagnostics(), f.sched.history()]);
    assert.ok(!/SECRET|Users|usedPercent|resetsAt/.test(text));
  } finally { f.close(); }
});
