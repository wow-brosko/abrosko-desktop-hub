'use strict';
// Durable plan store + re-check + guarded dispatch for quota-recovery continuation.
// Consumes central config (automation-config.cjs). Not wired to any live producer.
// All state-sensitive facts come from an injected `probe`; nothing is inferred here.
const { createHash } = require('node:crypto');

const FRESH_MS = 90000;
const MAX_LATE_MS = 3600000;
// A blocked plan (unknown facts) is re-verified by tick() no more often than this; MAX_LATE_MS still bounds it.
const BLOCKED_RETRY_MS = 30000;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hash = s => createHash('sha256').update(s).digest('hex');

// Reason codes are the only vocabulary stored in history.
const R = Object.freeze({
  PLANNED: 'PLANNED', DUPLICATE_EVENT: 'DUPLICATE_EVENT', AUTOMATION_OFF: 'AUTOMATION_OFF', AUTOMATION_PAUSED: 'AUTOMATION_PAUSED',
  ROUTE_DISABLED: 'ROUTE_DISABLED', NOT_SELECTED_ANYMORE: 'NOT_SELECTED_ANYMORE', USER_CANCELLED: 'USER_CANCELLED',
  RESCHEDULED: 'RESCHEDULED', EXPIRED: 'EXPIRED', NOT_DUE: 'NOT_DUE',
  WINDOWS_UNKNOWN: 'WINDOWS_UNKNOWN', WINDOWS_STALE: 'WINDOWS_STALE', WINDOW_STILL_BLOCKED: 'WINDOW_STILL_BLOCKED', WINDOW_MISSING: 'WINDOW_MISSING',
  TASK_STATE_UNKNOWN: 'TASK_STATE_UNKNOWN', TASK_FINISHED: 'TASK_FINISHED', TASK_NOT_LIMIT_INTERRUPTED: 'TASK_NOT_LIMIT_INTERRUPTED',
  TASK_WORKING: 'TASK_WORKING', TASK_WORKING_WAITING: 'TASK_WORKING_WAITING', TASK_IDENTITY_CHANGED: 'TASK_IDENTITY_CHANGED',
  MANUAL_CONTINUE_UNKNOWN: 'MANUAL_CONTINUE_UNKNOWN', MANUALLY_CONTINUED: 'MANUALLY_CONTINUED',
  BINDING_UNKNOWN: 'BINDING_UNKNOWN', BINDING_MISMATCH: 'BINDING_MISMATCH',
  ACCOUNT_UNKNOWN: 'ACCOUNT_UNKNOWN', ACCOUNT_NOT_ALLOWED: 'ACCOUNT_NOT_ALLOWED', ACCOUNT_SWITCHED_CONTINUED: 'ACCOUNT_SWITCHED_CONTINUED',
  CHAT_UNKNOWN: 'CHAT_UNKNOWN', CHAT_NOT_ALLOWED: 'CHAT_NOT_ALLOWED', CHAT_ARCHIVED: 'CHAT_ARCHIVED',
  PROBE_FAILED: 'PROBE_FAILED', DISPATCHING: 'DISPATCHING', QUEUED: 'QUEUED', DISPATCH_FAILED_UNKNOWN: 'DISPATCH_FAILED_UNKNOWN',
  DISPATCH_REFUSED: 'DISPATCH_REFUSED', CONCURRENT_ACTIVITY: 'CONCURRENT_ACTIVITY',
  RESTART_UNKNOWN: 'RESTART_UNKNOWN', RUN_NOW: 'RUN_NOW', STUDENT_RUNTIME: 'STUDENT_RUNTIME'
});
// Unknown-category codes block dispatch and are never converted to success.
const UNKNOWN_CODES = new Set([R.WINDOWS_UNKNOWN, R.WINDOWS_STALE, R.WINDOW_MISSING, R.TASK_STATE_UNKNOWN, R.MANUAL_CONTINUE_UNKNOWN,
  R.BINDING_UNKNOWN, R.ACCOUNT_UNKNOWN, R.CHAT_UNKNOWN, R.PROBE_FAILED]);
const TERMINAL = ['queued', 'cancelled', 'skipped', 'unknown_dispatch'];

// Quota-recovery episode seam: validates the shape codex-quota-recovery.cjs persists.
function adaptQuotaEpisode(episode) {
  if (!episode || typeof episode.id !== 'string' || !UUID.test(episode.id)) throw Object.assign(Error('EPISODE_INVALID'), { code: 'EPISODE_INVALID' });
  if (!Number.isSafeInteger(episode.availableAt)) throw Object.assign(Error('EPISODE_INVALID'), { code: 'EPISODE_INVALID' });
  return { id: episode.id, availableAt: episode.availableAt };
}

function createScheduler({ db, config, queue, probe, notify = null, clock = Date.now }) {
  if (typeof queue !== 'function' || typeof probe !== 'function') throw Error('SCHEDULER_DEPENDENCIES');
  db.db.exec(`CREATE TABLE IF NOT EXISTS automation_plans(
    key TEXT PRIMARY KEY, episode_id TEXT NOT NULL, route_id TEXT NOT NULL, task_id TEXT NOT NULL,
    snapshot TEXT NOT NULL, provenance TEXT NOT NULL, created_at INTEGER NOT NULL,
    planned_at INTEGER NOT NULL, status TEXT NOT NULL, reasons TEXT NOT NULL DEFAULT '[]', result TEXT, updated_at INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS automation_plan_events(id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, reasons TEXT NOT NULL, detail TEXT);
   CREATE TRIGGER IF NOT EXISTS automation_plans_immutable BEFORE UPDATE OF key,episode_id,route_id,task_id,snapshot,provenance,created_at ON automation_plans
    BEGIN SELECT RAISE(ABORT,'AUTOMATION_PLAN_IMMUTABLE'); END;
   CREATE TRIGGER IF NOT EXISTS automation_plans_nodelete BEFORE DELETE ON automation_plans BEGIN SELECT RAISE(ABORT,'AUTOMATION_PLAN_IMMUTABLE'); END;
   CREATE TRIGGER IF NOT EXISTS automation_events_append BEFORE UPDATE ON automation_plan_events BEGIN SELECT RAISE(ABORT,'AUTOMATION_EVENT_IMMUTABLE'); END;
   CREATE TRIGGER IF NOT EXISTS automation_events_nodelete BEFORE DELETE ON automation_plan_events BEGIN SELECT RAISE(ABORT,'AUTOMATION_EVENT_IMMUTABLE'); END;`);

  const log = (key, kind, reasons, detail) =>
    db.run('INSERT INTO automation_plan_events(key,at,kind,reasons,detail) VALUES(?,?,?,?,?)', key, clock(), kind, JSON.stringify(reasons), detail === undefined ? null : JSON.stringify(detail));
  const setStatus = (key, status, reasons, result) => {
    db.run('UPDATE automation_plans SET status=?,reasons=?,result=COALESCE(?,result),updated_at=? WHERE key=?', status, JSON.stringify(reasons), result === undefined ? null : JSON.stringify(result), clock(), key);
  };
  const get = key => db.one('SELECT * FROM automation_plans WHERE key=?', key);

  // A crash mid-dispatch cannot be proven either way: never replay.
  for (const r of db.all("SELECT key FROM automation_plans WHERE status='dispatching'")) {
    setStatus(r.key, 'unknown_dispatch', [R.RESTART_UNKNOWN]); log(r.key, 'restart_unknown', [R.RESTART_UNKNOWN]);
  }

  function selects(cfg, snap) {
    if (cfg.targetMode === 'active_chat') return snap.selection.active === true;
    if (cfg.targetMode === 'one' || cfg.targetMode === 'many') return cfg.targets.includes(snap.routeId);
    if (cfg.targetMode === 'limit_interrupted') return snap.selection.limitInterrupted === true;
    return true; // all_allowed: per-route gates still apply
  }

  // routes: [{routeId, taskId, label, runtime, binding, account, chat, active, limitInterrupted}] observed NOW.
  // Targets are frozen here; later active-chat changes never redirect a stored plan.
  function plan({ episode, routes, observedAt = clock(), source = 'quota_recovery' }) {
    const ep = adaptQuotaEpisode(episode);
    const { version, config: cfg } = config.get();
    const state = config.effectiveState(cfg);
    const out = { created: [], duplicates: [], skipped: [] };
    if (state !== 'enabled') { out.skipped.push({ reason: state === 'off' ? R.AUTOMATION_OFF : R.AUTOMATION_PAUSED }); return out; }
    db.tx(() => {
      for (const r of routes) {
        if (!r || typeof r.routeId !== 'string' || typeof r.taskId !== 'string') continue;
        const snap0 = { routeId: r.routeId, taskId: r.taskId, label: r.label ?? null, runtime: r.runtime ?? null,
          binding: r.binding ?? null, bindingFingerprint: r.bindingFingerprint ?? null, account: r.account ?? null, chat: r.chat ?? null,
          selection: { mode: cfg.targetMode, active: r.active === true, limitInterrupted: r.limitInterrupted === true } };
        if (r.runtime === 'student') { out.skipped.push({ routeId: r.routeId, reason: R.STUDENT_RUNTIME }); continue; }
        if (!selects(cfg, snap0)) continue;
        const eff = config.effectiveForRoute(r.routeId, cfg);
        if (!eff.enabled) { out.skipped.push({ routeId: r.routeId, reason: R.ROUTE_DISABLED }); continue; }
        // Single natural key: episode + actual task + safe route.
        const key = hash(['quota-resume', ep.id, r.taskId, r.routeId].join('\n'));
        if (get(key)) { log(key, 'duplicate', [R.DUPLICATE_EVENT]); out.duplicates.push(key); continue; }
        const now = clock();
        const snapshot = { ...snap0, delayMs: eff.delayMs, promptAtPlan: eff.prompt, configVersion: version };
        const provenance = { source, episodeId: ep.id, availableAt: ep.availableAt, observedAt, plannedBy: 'scheduler' };
        db.run('INSERT INTO automation_plans(key,episode_id,route_id,task_id,snapshot,provenance,created_at,planned_at,status,reasons,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
          key, ep.id, r.routeId, r.taskId, JSON.stringify(snapshot), JSON.stringify(provenance), now, ep.availableAt + eff.delayMs, 'planned', JSON.stringify([R.PLANNED]), now);
        log(key, 'planned', [R.PLANNED], { plannedAt: ep.availableAt + eff.delayMs });
        out.created.push(key);
      }
    });
    return out;
  }

  // Returns {ok:true, text} | {ok:false, codes[], terminal:'skipped'|'cancelled'|'defer'|'blocked'}.
  // Reads CURRENT config; used both before and after the awaited probe so a settings change during the probe is enforced.
  function gate(snap) {
    const { config: cfg } = config.get();
    const state = config.effectiveState(cfg);
    if (state === 'off') return { stop: { ok: false, codes: [R.AUTOMATION_OFF], terminal: 'cancelled' } };
    if (state === 'paused') return { stop: { ok: false, codes: [R.AUTOMATION_PAUSED], terminal: 'defer' } };
    const eff = config.effectiveForRoute(snap.routeId, cfg);
    if (!eff.enabled) return { stop: { ok: false, codes: [R.ROUTE_DISABLED], terminal: 'cancelled' } };
    if (!selects(cfg, snap)) return { stop: { ok: false, codes: [R.NOT_SELECTED_ANYMORE], terminal: 'cancelled' } };
    return { cfg, eff };
  }
  const validPct = x => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 100;

  async function recheck(row) {
    const snap = JSON.parse(row.snapshot);
    const pre = gate(snap);
    if (pre.stop) return pre.stop;
    let p;
    try { p = await probe({ routeId: snap.routeId, taskId: snap.taskId, snapshot: snap }); } catch (_) { p = null; }
    // Fresh config AFTER the await: settings may have changed while the probe was in flight.
    const post = gate(snap);
    if (post.stop) return post.stop;
    const { cfg, eff } = post;
    if (!p || typeof p !== 'object') return { ok: false, codes: [R.PROBE_FAILED], terminal: 'blocked' };
    const codes = [];
    const now = clock();
    // 1. Both windows verified, fresh, and each below the limit.
    const w = p.windows;
    if (!w || !Array.isArray(w.items)) codes.push(R.WINDOWS_UNKNOWN);
    else if (!Number.isSafeInteger(w.observedAt) || Math.abs(now - w.observedAt) > FRESH_MS) codes.push(R.WINDOWS_STALE);
    else {
      for (const slot of ['primary', 'secondary']) {
        const hits = w.items.filter(x => x && x.slot === slot);
        // Fail closed: slot absent, duplicated (ambiguous), or not a legitimate 0..100 percentage.
        if (hits.length !== 1 || !validPct(hits[0].used)) codes.push(R.WINDOW_MISSING);
        else if (hits[0].used === 100) codes.push(R.WINDOW_STILL_BLOCKED);
      }
    }
    // 2. Task identity, unfinished, not working, not manually continued.
    const t = p.task;
    if (!t || typeof t.id !== 'string') codes.push(R.TASK_STATE_UNKNOWN);
    else {
      if (t.id !== snap.taskId) codes.push(R.TASK_IDENTITY_CHANGED);
      if (eff.conditions.onlyUnfinished) { if (t.finished == null) codes.push(R.TASK_STATE_UNKNOWN); else if (t.finished) codes.push(R.TASK_FINISHED); }
      if (cfg.targetMode === 'limit_interrupted' || eff.conditions.onlyUnfinished) {
        if (cfg.targetMode === 'limit_interrupted' && t.limitInterrupted == null) codes.push(R.TASK_STATE_UNKNOWN);
        else if (cfg.targetMode === 'limit_interrupted' && !t.limitInterrupted) codes.push(R.TASK_NOT_LIMIT_INTERRUPTED);
      }
      if (eff.conditions.skipIfWorking || eff.conditions.waitForCurrentTask) {
        if (t.working == null) codes.push(R.TASK_STATE_UNKNOWN);
        else if (t.working) codes.push(eff.conditions.waitForCurrentTask ? R.TASK_WORKING_WAITING : R.TASK_WORKING);
      }
      if (eff.conditions.skipIfManuallyContinued) {
        if (t.manuallyContinued == null) codes.push(R.MANUAL_CONTINUE_UNKNOWN);
        else if (t.manuallyContinued) codes.push(R.MANUALLY_CONTINUED);
      }
    }
    // 3. Live binding still matches the frozen snapshot.
    const b = p.binding;
    if (!b || b.matches == null) codes.push(R.BINDING_UNKNOWN);
    else if (!b.matches || (b.sessionId != null && snap.binding != null && b.sessionId !== snap.binding)) codes.push(R.BINDING_MISMATCH);
    // 4. Account: usable, allowed, and the task was not already continued via an account switch.
    const a = p.account;
    if (!a || a.allowed == null) codes.push(R.ACCOUNT_UNKNOWN);
    else {
      if (!a.allowed) codes.push(R.ACCOUNT_NOT_ALLOWED);
      if (a.switchedAndContinued === true) codes.push(R.ACCOUNT_SWITCHED_CONTINUED);
      else if (a.switchedAndContinued == null) codes.push(R.ACCOUNT_UNKNOWN);
    }
    // 5. Chat allowed and not archived/deleted/disabled.
    const c = p.chat;
    if (!c || c.allowed == null || (eff.conditions.skipArchived && c.archived == null)) codes.push(R.CHAT_UNKNOWN);
    else { if (!c.allowed) codes.push(R.CHAT_NOT_ALLOWED); if (eff.conditions.skipArchived && c.archived) codes.push(R.CHAT_ARCHIVED); }
    if (!codes.length) return { ok: true, text: eff.prompt };
    const uniq = [...new Set(codes)];
    if (uniq.every(x => x === R.TASK_WORKING_WAITING || x === R.WINDOW_STILL_BLOCKED)) return { ok: false, codes: uniq, terminal: 'defer' };
    if (uniq.some(x => UNKNOWN_CODES.has(x))) return { ok: false, codes: uniq, terminal: 'blocked' };
    return { ok: false, codes: uniq, terminal: 'skipped' };
  }

  // Logical generation guard: the id of the newest history event for the plan. Every cancel, reschedule,
  // claim, run-now and deferral appends an event, so any concurrent change moves it (independent of wall clock).
  const generation = key => db.one('SELECT COALESCE(MAX(id),0) g FROM automation_plan_events WHERE key=?', key).g;
  // Compare-and-set: applies only if the plan is still planned/blocked, with the same planned_at and the same
  // generation observed before the awaited probe. Status change + history event are one transaction.
  // newStatus null keeps the current status (deferral). Returns false when another writer won.
  function casTransition(key, seen, newStatus, reasons, result, kind, detail, logIt = true) {
    return db.tx(() => {
      const r = db.run(`UPDATE automation_plans SET status=COALESCE(?,status),reasons=?,result=COALESCE(?,result),updated_at=?
        WHERE key=? AND status IN ('planned','blocked') AND planned_at=?
        AND (SELECT COALESCE(MAX(id),0) FROM automation_plan_events WHERE key=?)=?`,
      newStatus, JSON.stringify(reasons), result === undefined ? null : JSON.stringify(result), clock(), key, seen.planned_at, key, seen.gen);
      if (Number(r.changes) !== 1) return false;
      if (logIt) log(key, kind, reasons, detail);
      return true;
    });
  }

  async function process(row0, { force = false } = {}) {
    // Always start from the current row; callers may hold a stale copy.
    const row = get(row0.key);
    if (!row || !['planned', 'blocked'].includes(row.status)) return 'lost_claim';
    const seen = { planned_at: row.planned_at, gen: generation(row.key) };
    const now = clock();
    if (!force && row.planned_at > now) return 'not_due';
    if (now - row.planned_at > MAX_LATE_MS && !force) {
      // Overdue after restart/outage: re-verify is pointless once the window of relevance has passed.
      return casTransition(row.key, seen, 'skipped', [R.EXPIRED], undefined, 'skipped') ? 'skipped' : 'lost_claim';
    }
    const v = await recheck(row);
    // Re-read after the await: a cancel/reschedule/other claim during the probe wins deterministically.
    const cur = get(row.key);
    if (!cur || !['planned', 'blocked'].includes(cur.status) || cur.planned_at !== seen.planned_at || generation(row.key) !== seen.gen) return 'lost_claim';
    // A normal (non-forced) dispatch must still be due at the moment of decision.
    if (!force && cur.planned_at > clock()) return 'not_due';
    if (!v.ok) {
      if (v.terminal === 'defer') {
        const same = cur.reasons === JSON.stringify(v.codes); // avoid one history row per tick
        return casTransition(row.key, seen, null, v.codes, undefined, 'deferred', undefined, !same) ? 'deferred' : 'lost_claim';
      }
      const status = v.terminal === 'cancelled' ? 'cancelled' : v.terminal === 'blocked' ? 'blocked' : 'skipped';
      // A repeated identical block is a retry: refresh updated_at (backoff) but do not add a history row per attempt.
      const repeat = status === 'blocked' && cur.status === 'blocked' && cur.reasons === JSON.stringify(v.codes);
      return casTransition(row.key, seen, status, v.codes, undefined, status, undefined, !repeat) ? status : 'lost_claim';
    }
    // Atomic claim: only a caller whose observed state is still current can move planned/blocked -> dispatching.
    if (!casTransition(row.key, seen, 'dispatching', [R.DISPATCHING], undefined, 'dispatching', { prompt: v.text, force })) return 'lost_claim';
    try {
      await queue(JSON.parse(row.snapshot).routeId, v.text, 'automation:' + row.key);
    } catch (e) {
      if (e?.notSent === true && e.conflict === true) {
        setStatus(row.key, 'skipped', [R.CONCURRENT_ACTIVITY]);
        log(row.key, 'skipped', [R.CONCURRENT_ACTIVITY]);
        return 'skipped';
      }
      // The queue proves nothing left the process (it refused before any side effect): back to blocked for a bounded retry.
      if (e && e.notSent === true) {
        setStatus(row.key, 'blocked', [R.DISPATCH_REFUSED]); log(row.key, 'blocked', [R.DISPATCH_REFUSED]); return 'blocked';
      }
      setStatus(row.key, 'unknown_dispatch', [R.DISPATCH_FAILED_UNKNOWN]); log(row.key, 'unknown_dispatch', [R.DISPATCH_FAILED_UNKNOWN]); return 'unknown_dispatch';
    }
    setStatus(row.key, 'queued', [R.QUEUED], { queuedAt: clock(), prompt: v.text, origin: 'automation' }); log(row.key, 'queued', [R.QUEUED]);
    if (notify) { try { if (config.notificationEnabled('auto_continue')) await notify('auto_continue', { key: row.key, routeId: JSON.parse(row.snapshot).routeId }); } catch (_) { /* notifications never affect dispatch */ } }
    return 'queued';
  }

  let busy = false;
  async function tick() {
    if (busy) return { busy: true };
    busy = true;
    const results = {};
    try {
      const now = clock();
      const rows = db.all(`SELECT * FROM automation_plans WHERE planned_at<=?
        AND (status='planned' OR (status='blocked' AND updated_at<=?)) ORDER BY planned_at,key`, now, now - BLOCKED_RETRY_MS);
      for (const row of rows) results[row.key] = await process(get(row.key));
    } finally { busy = false; }
    return results;
  }

  function cancel(key, actor) {
    const r = get(key);
    if (!r) throw Object.assign(Error('PLAN_NOT_FOUND'), { code: 'PLAN_NOT_FOUND' });
    if (!['planned', 'blocked'].includes(r.status)) throw Object.assign(Error('PLAN_NOT_CANCELLABLE'), { code: 'PLAN_NOT_CANCELLABLE' });
    setStatus(key, 'cancelled', [R.USER_CANCELLED]); log(key, 'cancelled', [R.USER_CANCELLED], { actor });
    return view(get(key));
  }
  function reschedule(key, plannedAt, actor) {
    const r = get(key);
    if (!r) throw Object.assign(Error('PLAN_NOT_FOUND'), { code: 'PLAN_NOT_FOUND' });
    if (!['planned', 'blocked'].includes(r.status)) throw Object.assign(Error('PLAN_NOT_RESCHEDULABLE'), { code: 'PLAN_NOT_RESCHEDULABLE' });
    if (!Number.isSafeInteger(plannedAt) || plannedAt < clock() - 60000 || plannedAt > clock() + 7 * 86400000) throw Object.assign(Error('PLAN_TIME_INVALID'), { code: 'PLAN_TIME_INVALID' });
    db.run("UPDATE automation_plans SET planned_at=?,status='planned',reasons=?,updated_at=? WHERE key=?", plannedAt, JSON.stringify([R.RESCHEDULED]), clock(), key);
    log(key, 'rescheduled', [R.RESCHEDULED], { actor, plannedAt });
    return view(get(key));
  }
  // "Run now" still performs the full re-check; it only waives the due-time and lateness gates.
  async function runNow(key, actor) {
    const r = get(key);
    if (!r) throw Object.assign(Error('PLAN_NOT_FOUND'), { code: 'PLAN_NOT_FOUND' });
    if (!['planned', 'blocked'].includes(r.status)) throw Object.assign(Error('PLAN_NOT_RUNNABLE'), { code: 'PLAN_NOT_RUNNABLE' });
    log(key, 'run_now', [R.RUN_NOW], { actor });
    await process(r, { force: true });
    return view(get(key));
  }
  function view(r) {
    const snap = JSON.parse(r.snapshot);
    return { key: r.key, episodeId: r.episode_id, routeId: r.route_id, taskId: r.task_id, label: snap.label, status: r.status,
      reasons: JSON.parse(r.reasons), createdAt: r.created_at, plannedAt: r.planned_at,
      remainingMs: r.status === 'planned' ? Math.max(0, r.planned_at - clock()) : null,
      provenance: JSON.parse(r.provenance), snapshot: snap, result: r.result ? JSON.parse(r.result) : null };
  }
  const list = ({ status } = {}) => db.all(status ? 'SELECT * FROM automation_plans WHERE status=? ORDER BY planned_at,key' : 'SELECT * FROM automation_plans ORDER BY planned_at,key', ...(status ? [status] : [])).map(view);
  const history = key => db.all(key ? 'SELECT * FROM automation_plan_events WHERE key=? ORDER BY id' : 'SELECT * FROM automation_plan_events ORDER BY id', ...(key ? [key] : []))
    .map(e => ({ id: e.id, key: e.key, at: e.at, kind: e.kind, reasons: JSON.parse(e.reasons), detail: e.detail ? JSON.parse(e.detail) : null }));

  return { plan, tick, cancel, reschedule, runNow, list, history, get: key => { const r = get(key); return r ? view(r) : null; }, reasons: R, terminal: TERMINAL };
}

// Marked-safe local adapter: records the would-be message in SQLite; nothing leaves the process.
function createSafeLocalQueue({ db, clock = Date.now }) {
  db.db.exec('CREATE TABLE IF NOT EXISTS automation_safe_outbox(request_key TEXT PRIMARY KEY,route_id TEXT NOT NULL,text TEXT NOT NULL,at INTEGER NOT NULL)');
  const fn = async (routeId, text, requestKey) => { db.run('INSERT OR IGNORE INTO automation_safe_outbox VALUES(?,?,?,?)', requestKey, routeId, text, clock()); };
  fn.safeLocal = true;
  return fn;
}

module.exports = { createScheduler, createSafeLocalQueue, adaptQuotaEpisode, REASONS: R, FRESH_MS, MAX_LATE_MS, BLOCKED_RETRY_MS };
