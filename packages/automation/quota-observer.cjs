'use strict';
// Quota observer: turns authoritative, read-only rate-limit snapshots into stable, persisted
// exhaustion->recovery episodes and hands each recovery to the EXISTING scheduler (createScheduler().plan).
// It owns no timers and no second scheduler: the runtime calls `onWorkerLoop()` from its worker loop.
//
// Safety rules (all fail closed):
//  - an episode opens only on a snapshot whose reached-type is a configured exhaustion type AND a window is at 100%;
//  - recovery needs `stableSamples` consecutive clean snapshots spanning `stableMs`; anything ambiguous,
//    failed, stale, out-of-order or from another profile resets the clean streak and never counts;
//  - episode id = hash(scope, generation): persisted before use, stable across restart; planning is idempotent
//    (scheduler natural key) and recorded, so one episode is planned once;
//  - diagnostics hold codes/counters only: never raw snapshots, task/route/account identifiers or text.
const { createHash } = require('node:crypto');

const DEFAULT_EXHAUST_TYPES = ['rate_limit_reached']; // Codex App Server RateLimitReachedType.
const FRESH_MS = 90000;
const PROBE_ERRORS = new Set(['RATE_LIMIT_REQUEST_FAILED', 'RATE_LIMIT_TIMEOUT', 'RATE_LIMIT_RESULT_INVALID', 'RATE_LIMIT_UNRELATED']);
const SCOPE = /^[A-Za-z0-9._:-]{1,60}$/;

const sha = s => createHash('sha256').update(s).digest('hex');
const episodeId = (scope, gen) => { const h = sha(['quota-episode', scope, String(gen)].join('\n')); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`; };

// Pure classification of a normalized snapshot (adapters/codex/rate-limit-probe.cjs).
// -> {kind:'exhausted', slots:[...]} | {kind:'clean'} | {kind:'ambiguous', code}
function classify(snap, exhaustTypes) {
  if (!snap || snap.ok !== true) return { kind: 'ambiguous', code: 'SNAPSHOT_UNUSABLE' };
  if (snap.typeValid === false) return { kind: 'ambiguous', code: 'TYPE_INVALID' };
  const present = [];
  for (const slot of ['primary', 'secondary']) {
    const w = snap.windows && snap.windows[slot];
    if (w && w.invalid) return { kind: 'ambiguous', code: 'WINDOW_INVALID' };
    if (w) present.push([slot, w]);
  }
  if (!present.length) return { kind: 'ambiguous', code: 'WINDOW_MISSING' };
  const full = present.filter(([, w]) => w.usedPercent >= 100).map(([s]) => s);
  const t = snap.reachedType;
  if (t === null || t === undefined) return full.length ? { kind: 'ambiguous', code: 'TYPE_ABSENT' } : { kind: 'clean' };
  if (!exhaustTypes.has(t)) return { kind: 'ambiguous', code: 'TYPE_UNKNOWN' };
  return full.length ? { kind: 'exhausted', slots: full } : { kind: 'ambiguous', code: 'TYPE_WITHOUT_WINDOW' };
}

// Window category for notification preferences (reuses config categories).
function category(snapWindows, slot) {
  const m = snapWindows && snapWindows[slot] && snapWindows[slot].windowMins;
  if (m === 300) return 'limit5h';
  if (m === 10080) return 'limitWeek';
  return slot === 'primary' ? 'limit5h' : 'limitWeek';
}

function createQuotaObserver({ db, scheduler, config = null, probe, listRoutes, notify = null, profileId,
  clock = Date.now, exhaustTypes = DEFAULT_EXHAUST_TYPES, stableSamples = 2, stableMs = 30000, minIntervalMs = 15000, maxPlanAgeMs = 3600000 } = {}) {
  if (!db || !scheduler || typeof probe !== 'function' || typeof listRoutes !== 'function') throw Object.assign(Error('QUOTA_OBSERVER_DEPENDENCIES'), { code: 'QUOTA_OBSERVER_DEPENDENCIES' });
  const scope = profileId || probe.profileId;
  if (typeof scope !== 'string' || !SCOPE.test(scope)) throw Object.assign(Error('QUOTA_OBSERVER_SCOPE'), { code: 'QUOTA_OBSERVER_SCOPE' });
  if (!Number.isInteger(stableSamples) || stableSamples < 1) throw Object.assign(Error('QUOTA_OBSERVER_CONFIG'), { code: 'QUOTA_OBSERVER_CONFIG' });
  const types = new Set(exhaustTypes);

  db.db.exec(`CREATE TABLE IF NOT EXISTS quota_scopes(scope TEXT PRIMARY KEY, generation INTEGER NOT NULL, phase TEXT NOT NULL,
      clean_count INTEGER NOT NULL DEFAULT 0, clean_since INTEGER, last_observed_at INTEGER NOT NULL DEFAULT 0, last_code TEXT);
    CREATE TABLE IF NOT EXISTS quota_episodes(id TEXT PRIMARY KEY, scope TEXT NOT NULL, generation INTEGER NOT NULL, opened_at INTEGER NOT NULL,
      slots TEXT NOT NULL, recovered_at INTEGER, status TEXT NOT NULL, notified TEXT NOT NULL DEFAULT '[]', plan_result TEXT, UNIQUE(scope,generation));`);

  const scopeRow = () => db.one('SELECT * FROM quota_scopes WHERE scope=?', scope)
    || (db.run("INSERT INTO quota_scopes(scope,generation,phase) VALUES(?,0,'idle')", scope), db.one('SELECT * FROM quota_scopes WHERE scope=?', scope));
  const episodeFor = gen => db.one('SELECT * FROM quota_episodes WHERE scope=? AND generation=?', scope, gen);
  const setScope = (patch) => {
    const cur = scopeRow(), n = { ...cur, ...patch };
    db.run('UPDATE quota_scopes SET generation=?,phase=?,clean_count=?,clean_since=?,last_observed_at=?,last_code=? WHERE scope=?',
      n.generation, n.phase, n.clean_count, n.clean_since, n.last_observed_at, n.last_code, scope);
  };

  // Notifications are at-most-once per (episode, kind): the flag is persisted before the send.
  async function notifyOnce(ep, kind, cat) {
    if (!notify || !config || !config.notificationEnabled(cat + '_' + kind)) return;
    const done = JSON.parse(ep.notified), tag = cat + '_' + kind;
    if (done.includes(tag)) return;
    db.run('UPDATE quota_episodes SET notified=? WHERE id=?', JSON.stringify([...done, tag]), ep.id);
    try { await notify(tag, { episodeId: ep.id }); } catch (_) { /* notifications never affect state */ }
  }

  // Apply one snapshot. Synchronous state change; returns a minimal outcome (no raw data).
  function applyState(snap) {
    const now = clock();
    const out = { event: 'none', code: null };
    if (snap && snap.ok === true && snap.profileId !== scope) { out.code = 'PROFILE_MISMATCH'; return resetStreak(out); }
    if (!snap || snap.ok !== true) { out.code = PROBE_ERRORS.has(snap?.code) ? snap.code : 'SNAPSHOT_UNUSABLE'; return resetStreak(out); }
    if (!Number.isSafeInteger(snap.observedAt) || Math.abs(now - snap.observedAt) > FRESH_MS) { out.code = 'SNAPSHOT_STALE'; return resetStreak(out); }
    const row = scopeRow();
    if (snap.observedAt <= row.last_observed_at) { out.code = 'SNAPSHOT_OUT_OF_ORDER'; return out; }
    const c = classify(snap, types);
    return db.tx(() => {
      const cur = scopeRow();
      if (c.kind === 'ambiguous') { setScope({ clean_count: 0, clean_since: null, last_observed_at: snap.observedAt, last_code: c.code }); out.code = c.code; return out; }
      if (c.kind === 'exhausted') {
        if (cur.phase === 'idle') {
          const gen = cur.generation + 1, id = episodeId(scope, gen);
          // A previous recovered-but-unplanned episode is superseded: the limit came back before it was planned.
          db.run("UPDATE quota_episodes SET status='superseded' WHERE scope=? AND status='recovered'", scope);
          db.run("INSERT INTO quota_episodes(id,scope,generation,opened_at,slots,status) VALUES(?,?,?,?,?,'open')", id, scope, gen, snap.observedAt, JSON.stringify(c.slots));
          setScope({ generation: gen, phase: 'exhausted', clean_count: 0, clean_since: null, last_observed_at: snap.observedAt, last_code: null });
          out.event = 'exhausted'; out.slots = c.slots; out.windows = snap.windows;
        } else {
          const ep = episodeFor(cur.generation), slots = [...new Set([...JSON.parse(ep.slots), ...c.slots])];
          db.run('UPDATE quota_episodes SET slots=? WHERE id=?', JSON.stringify(slots), ep.id);
          setScope({ clean_count: 0, clean_since: null, last_observed_at: snap.observedAt, last_code: null });
        }
        return out;
      }
      // clean
      if (cur.phase === 'idle') { setScope({ last_observed_at: snap.observedAt, last_code: null }); return out; } // nothing observed exhausted: never a recovery
      const count = cur.clean_count + 1, since = cur.clean_since ?? snap.observedAt;
      if (count >= stableSamples && snap.observedAt - since >= stableMs) {
        const ep = episodeFor(cur.generation);
        db.run("UPDATE quota_episodes SET status='recovered',recovered_at=? WHERE id=? AND status='open'", since, ep.id);
        setScope({ phase: 'idle', clean_count: 0, clean_since: null, last_observed_at: snap.observedAt, last_code: null });
        out.event = 'recovered'; out.slots = JSON.parse(ep.slots); out.windows = snap.windows;
      } else {
        setScope({ clean_count: count, clean_since: since, last_observed_at: snap.observedAt, last_code: null });
        out.code = 'RECOVERY_UNSTABLE';
      }
      return out;
    });
  }
  function resetStreak(out) {
    const cur = scopeRow();
    if (cur.clean_count || cur.clean_since !== null || cur.last_code !== out.code) setScope({ clean_count: 0, clean_since: null, last_code: out.code });
    return out;
  }

  // Plans every recovered, unplanned episode through the existing scheduler. Idempotent and restart-safe.
  async function planPending() {
    const res = { planned: 0, duplicates: 0, deferred: 0 };
    for (const ep of db.all("SELECT * FROM quota_episodes WHERE scope=? AND status='recovered' ORDER BY generation", scope)) {
      const now = clock();
      if (now - ep.recovered_at > maxPlanAgeMs) { db.run("UPDATE quota_episodes SET status='expired' WHERE id=? AND status='recovered'", ep.id); continue; }
      let routes;
      try { routes = await listRoutes({ episodeId: ep.id }); } catch (_) { res.deferred++; continue; }
      if (!Array.isArray(routes)) { res.deferred++; continue; }
      const out = scheduler.plan({ episode: { id: ep.id, availableAt: ep.recovered_at }, routes, observedAt: now, source: 'quota_observer' });
      const R = scheduler.reasons;
      // Paused: keep the episode recoverable until it ages out. Off: nothing to plan, close it.
      if (out.skipped.some(s => s.reason === R.AUTOMATION_PAUSED && !s.routeId)) { res.deferred++; continue; }
      const status = out.skipped.some(s => s.reason === R.AUTOMATION_OFF && !s.routeId) ? 'skipped_off' : 'planned';
      db.run('UPDATE quota_episodes SET status=?,plan_result=? WHERE id=? AND status=?', status,
        JSON.stringify({ created: out.created.length, duplicates: out.duplicates.length, skipped: out.skipped.length }), ep.id, 'recovered');
      res.planned += out.created.length; res.duplicates += out.duplicates.length;
    }
    return res;
  }

  let busy = false, lastProbeAt = null, last = { state: 'unknown', code: 'NOT_RUN' };
  const state = () => {
    const r = scopeRow();
    if (r.phase === 'exhausted') return r.clean_count > 0 ? 'recovering' : 'exhausted';
    return r.last_code && r.last_code !== 'RECOVERY_UNSTABLE' ? 'unknown' : 'ok';
  };
  const diag = extra => {
    const r = scopeRow();
    return { state: state(), generation: r.generation, code: r.last_code, ...extra };
  };

  // Feed one snapshot (also usable with synthetic updates). Returns public minimal diagnostics.
  async function observe(snapshot) {
    const out = applyState(snapshot);
    const r = scopeRow();
    if (out.event === 'exhausted' || out.event === 'recovered') {
      const ep = episodeFor(out.event === 'exhausted' ? r.generation : r.generation);
      for (const slot of out.slots) await notifyOnce(ep, out.event === 'exhausted' ? 'exhausted' : 'restored', category(out.windows, slot));
    }
    const planning = await planPending();
    return diag({ event: out.event, code: out.code, planning });
  }

  // Runtime hook: call once per worker loop. Probe is throttled by minIntervalMs; due plans are processed
  // by the existing scheduler every call. Never throws; concurrent calls return {busy:true}.
  async function onWorkerLoop({ runDue = true } = {}) {
    if (busy) return { busy: true };
    busy = true;
    try {
      let result;
      const now = clock();
      if (lastProbeAt === null || now - lastProbeAt >= minIntervalMs) {
        lastProbeAt = now;
        let snap;
        try { snap = await probe(); } catch (_) { snap = { ok: false, code: 'RATE_LIMIT_REQUEST_FAILED' }; }
        result = await observe(snap);
      } else {
        result = diag({ event: 'none', planning: await planPending(), throttled: true });
      }
      if (runDue) {
        try {
          const t = await scheduler.tick();
          const counts = {};
          if (!t.busy) for (const v of Object.values(t)) counts[v] = (counts[v] || 0) + 1;
          result.due = t.busy ? { busy: true } : counts;
        } catch (_) { result.due = { error: true }; }
      }
      last = result;
      return result;
    } catch (_) {
      return diag({ event: 'none', code: 'OBSERVER_ERROR' });
    } finally { busy = false; }
  }

  // Fresh windows in the scheduler's probe shape, for `probe().windows` in createScheduler. Fail closed.
  async function readWindows() {
    let snap;
    try { snap = await probe(); } catch (_) { return null; }
    if (snap?.profileId !== scope || classify(snap, types).kind !== 'clean') return null;
    const items = [];
    for (const slot of ['primary', 'secondary']) {
      const w = snap.windows[slot];
      if (w && w.invalid) return null;
      if (w) items.push({ slot, used: w.usedPercent });
    }
    return { observedAt: snap.observedAt, items };
  }

  const episodes = () => db.all('SELECT generation,status,opened_at,recovered_at FROM quota_episodes WHERE scope=? ORDER BY generation', scope)
    .map(e => ({ generation: e.generation, status: e.status, openedAt: e.opened_at, recoveredAt: e.recovered_at }));
  return { onWorkerLoop, observe, planPending, readWindows, diagnostics: () => diag({ last: { state: last.state } }), episodes, scope };
}

module.exports = { createQuotaObserver, classify, episodeId, DEFAULT_EXHAUST_TYPES };
