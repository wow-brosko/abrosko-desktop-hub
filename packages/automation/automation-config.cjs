'use strict';
// Central, versioned, SQLite-backed automation settings (local slice).
// Not wired into any live producer: see docs/hub/AUTOMATION-CONTRACT.md.
// No network, no model calls, no external dependencies.
const SCHEMA = 1;
const STATES = ['enabled', 'paused', 'off'];
const TARGET_MODES = ['active_chat', 'one', 'many', 'all_allowed', 'limit_interrupted'];
const DEFAULT_DELAY_MS = 180000;
const MAX_DELAY_MS = 86400000;
const MAX_PAUSE_MS = 30 * 86400000;
const DEFAULT_PROMPT = 'Продолжай выполнение предыдущей задачи с места остановки.';
const CONDITIONS = ['onlyUnfinished', 'skipIfWorking', 'skipIfManuallyContinued', 'skipArchived', 'waitForCurrentTask'];
const NOTIFICATION_CATEGORIES = ['limit5h_exhausted', 'limit5h_restored', 'limitWeek_exhausted', 'limitWeek_restored',
  'account_switched', 'auto_continue', 'task_finished', 'user_input_needed', 'component_recovered', 'project_update',
  'hub_start_stop', 'delivery_errors'];
const ROUTE_KEY = /^[A-Za-z0-9._:-]{1,100}$/;
const OVERRIDE_KEYS = ['enabled', 'delayMs', 'prompt', 'conditions'];

class ConfigError extends Error { constructor(code, detail) { super(code); this.code = code; this.detail = detail; } }
const fail = (code, detail) => { throw new ConfigError(code, detail); };
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const exact = (obj, allowed, code) => { if (!isObj(obj) || Object.keys(obj).some(k => !allowed.includes(k))) fail(code); };

function validatePrompt(text) {
  if (typeof text !== 'string') fail('PROMPT_INVALID');
  const t = text.trim();
  if (!t || t.length > 500 || /[\u0000-\u001f\u007f]/.test(t)) fail('PROMPT_INVALID');
  // A continuation prompt may never grant or imply consent, and may never carry secrets.
  if (/\b(approve[ds]?|accept(?:ed)?|grant(?:ed)?|allow(?:ed)?|yes to all|bypass|override)\b|одобря|подтвержда|разрешаю|принимаю/i.test(t)) fail('PROMPT_UNSAFE', 'approval-like');
  if (/(token|secret|password|api[_-]?key|bearer)\s*[:=]|\bsk-[A-Za-z0-9]{10,}|\b\d{6,}:[A-Za-z0-9_-]{20,}/i.test(t)) fail('PROMPT_UNSAFE', 'credential-like');
  return t;
}
function validateDelay(ms) {
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > MAX_DELAY_MS) fail('DELAY_INVALID');
  return ms;
}
function validateConditions(c, partial) {
  exact(c, CONDITIONS, 'CONDITIONS_INVALID');
  for (const [k, v] of Object.entries(c)) if (typeof v !== 'boolean') fail('CONDITIONS_INVALID', k);
  if (!partial && CONDITIONS.some(k => typeof c[k] !== 'boolean')) fail('CONDITIONS_INVALID');
  return { ...c };
}
function validateOverride(o) {
  exact(o, OVERRIDE_KEYS, 'OVERRIDE_INVALID');
  const out = {};
  if ('enabled' in o) { if (o.enabled !== null && typeof o.enabled !== 'boolean') fail('OVERRIDE_INVALID', 'enabled'); out.enabled = o.enabled; }
  if ('delayMs' in o) out.delayMs = o.delayMs === null ? null : validateDelay(o.delayMs);
  if ('prompt' in o) out.prompt = o.prompt === null ? null : validatePrompt(o.prompt);
  if ('conditions' in o) out.conditions = o.conditions === null ? null : validateConditions(o.conditions, true);
  return out;
}

function defaults({ migratedDelayMs, notifications } = {}) {
  const migrated = migratedDelayMs != null;
  const notif = {};
  // New categories stay off; callers pass the already-agreed policy for migrated ones.
  for (const c of NOTIFICATION_CATEGORIES) notif[c] = !!notifications?.[c];
  return {
    schema: SCHEMA, state: 'enabled', pausedUntil: null,
    targetMode: 'active_chat', targets: [],
    prompt: DEFAULT_PROMPT,
    delayMs: migrated ? validateDelay(migratedDelayMs) : DEFAULT_DELAY_MS,
    delaySource: migrated ? 'migrated' : 'default',
    conditions: { onlyUnfinished: true, skipIfWorking: true, skipIfManuallyContinued: true, skipArchived: true, waitForCurrentTask: true },
    overrides: {}, notifications: notif
  };
}

function validate(cfg) {
  exact(cfg, ['schema', 'state', 'pausedUntil', 'targetMode', 'targets', 'prompt', 'delayMs', 'delaySource', 'conditions', 'overrides', 'notifications'], 'CONFIG_INVALID');
  if (cfg.schema !== SCHEMA) fail('CONFIG_SCHEMA');
  if (!STATES.includes(cfg.state)) fail('STATE_INVALID');
  if (cfg.state === 'paused') { if (cfg.pausedUntil !== null && !Number.isSafeInteger(cfg.pausedUntil)) fail('PAUSE_INVALID'); }
  else if (cfg.pausedUntil !== null) fail('PAUSE_INVALID');
  if (!TARGET_MODES.includes(cfg.targetMode)) fail('TARGET_MODE_INVALID');
  if (!Array.isArray(cfg.targets) || cfg.targets.length > 200 || cfg.targets.some(t => typeof t !== 'string' || !ROUTE_KEY.test(t)) || new Set(cfg.targets).size !== cfg.targets.length) fail('TARGETS_INVALID');
  if (cfg.targetMode === 'one' && cfg.targets.length !== 1) fail('TARGETS_INVALID', 'one');
  if (cfg.targetMode === 'many' && cfg.targets.length < 1) fail('TARGETS_INVALID', 'many');
  validatePrompt(cfg.prompt); validateDelay(cfg.delayMs);
  if (!['default', 'migrated', 'user'].includes(cfg.delaySource)) fail('DELAY_SOURCE_INVALID');
  validateConditions(cfg.conditions, false);
  if (!isObj(cfg.overrides)) fail('OVERRIDE_INVALID');
  for (const [k, v] of Object.entries(cfg.overrides)) { if (!ROUTE_KEY.test(k)) fail('OVERRIDE_INVALID', 'key'); validateOverride(v); }
  exact(cfg.notifications, NOTIFICATION_CATEGORIES, 'NOTIFICATIONS_INVALID');
  if (NOTIFICATION_CATEGORIES.some(c => typeof cfg.notifications[c] !== 'boolean')) fail('NOTIFICATIONS_INVALID');
  return cfg;
}

// Patch semantics: top-level keys replace, except overrides/notifications/conditions which merge.
// An override entry set to null removes it; override fields set to null mean "inherit".
function applyPatch(cur, patch) {
  exact(patch, ['state', 'pausedUntil', 'targetMode', 'targets', 'prompt', 'delayMs', 'conditions', 'overrides', 'notifications'], 'PATCH_INVALID');
  const next = JSON.parse(JSON.stringify(cur));
  for (const k of ['state', 'pausedUntil', 'targetMode', 'targets']) if (k in patch) next[k] = patch[k];
  if ('prompt' in patch) next.prompt = validatePrompt(patch.prompt);
  if ('delayMs' in patch) { next.delayMs = validateDelay(patch.delayMs); next.delaySource = 'user'; }
  if ('conditions' in patch) next.conditions = { ...next.conditions, ...validateConditions(patch.conditions, true) };
  if ('notifications' in patch) {
    exact(patch.notifications, NOTIFICATION_CATEGORIES, 'NOTIFICATIONS_INVALID');
    next.notifications = { ...next.notifications, ...patch.notifications };
  }
  if ('overrides' in patch) {
    if (!isObj(patch.overrides)) fail('OVERRIDE_INVALID');
    for (const [k, v] of Object.entries(patch.overrides)) {
      if (!ROUTE_KEY.test(k)) fail('OVERRIDE_INVALID', 'key');
      if (v === null) delete next.overrides[k];
      else next.overrides[k] = { ...(next.overrides[k] || {}), ...validateOverride(v) };
    }
  }
  if (next.state !== 'paused') next.pausedUntil = null;
  return validate(next);
}

function createConfigStore({ db, clock = Date.now, migration = {} }) {
  db.db.exec(`CREATE TABLE IF NOT EXISTS automation_config(id TEXT PRIMARY KEY CHECK(id='global'),version INTEGER NOT NULL,data TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS automation_config_history(version INTEGER PRIMARY KEY,data TEXT NOT NULL,at INTEGER NOT NULL,actor TEXT NOT NULL);`);
  const row = () => db.one("SELECT version,data FROM automation_config WHERE id='global'");
  db.tx(() => {
    if (row()) return;
    const cfg = validate(defaults(migration));
    db.run("INSERT INTO automation_config VALUES('global',1,?)", JSON.stringify(cfg));
    db.run('INSERT INTO automation_config_history VALUES(1,?,?,?)', JSON.stringify(cfg), clock(), 'init');
  });
  function get() { const r = row(); return { version: r.version, config: validate(JSON.parse(r.data)) }; }
  function update(patch, { expectedVersion, actor }) {
    if (!Number.isSafeInteger(expectedVersion)) fail('VERSION_REQUIRED');
    if (typeof actor !== 'string' || !actor || actor.length > 60) fail('ACTOR_REQUIRED');
    return db.tx(() => {
      const cur = get();
      if (cur.version !== expectedVersion) fail('VERSION_CONFLICT', cur.version);
      const next = applyPatch(cur.config, patch);
      const v = cur.version + 1;
      db.run("UPDATE automation_config SET version=?,data=? WHERE id='global'", v, JSON.stringify(next));
      db.run('INSERT INTO automation_config_history VALUES(?,?,?,?)', v, JSON.stringify(next), clock(), actor);
      return { version: v, config: next };
    });
  }
  // Pause durations: ms, or null for "until manually resumed".
  function setState(state, { expectedVersion, actor, pauseMs = null }) {
    if (!STATES.includes(state)) fail('STATE_INVALID');
    if (state === 'paused' && pauseMs !== null && (!Number.isSafeInteger(pauseMs) || pauseMs <= 0 || pauseMs > MAX_PAUSE_MS)) fail('PAUSE_INVALID');
    return update({ state, pausedUntil: state === 'paused' && pauseMs !== null ? clock() + pauseMs : null }, { expectedVersion, actor });
  }
  // Effective state, resolving an elapsed timed pause as enabled.
  function effectiveState(cfg = get().config) {
    if (cfg.state === 'paused' && cfg.pausedUntil !== null && clock() >= cfg.pausedUntil) return 'enabled';
    return cfg.state;
  }
  function effectiveForRoute(routeId, cfg = get().config) {
    const o = cfg.overrides[routeId] || {};
    return {
      enabled: o.enabled == null ? true : o.enabled,
      delayMs: o.delayMs ?? cfg.delayMs,
      prompt: o.prompt ?? cfg.prompt,
      conditions: { ...cfg.conditions, ...(o.conditions || {}) }
    };
  }
  const notificationEnabled = category => get().config.notifications[category] === true;
  return { get, update, setState, effectiveState, effectiveForRoute, notificationEnabled };
}

module.exports = { createConfigStore, defaults, validate, validatePrompt, ConfigError, STATES, TARGET_MODES, CONDITIONS,
  NOTIFICATION_CATEGORIES, DEFAULT_DELAY_MS, SCHEMA };
