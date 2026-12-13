'use strict';
// Authorized IPC contract for a later Windows UI. Transport-agnostic and NOT exposed over HTTP.
// A host (e.g. Electron main process) must supply `authorize(caller)`; there is no default allow.
const { ConfigError, NOTIFICATION_CATEGORIES } = require('./automation-config.cjs');

const READ = ['config.get', 'plans.list', 'plans.get', 'history.list', 'meta.get'];
const WRITE = ['config.update', 'state.set', 'plans.cancel', 'plans.reschedule', 'plans.runNow'];
const METHODS = [...READ, ...WRITE];

function createIpc({ config, scheduler, authorize }) {
  if (typeof authorize !== 'function') throw Error('IPC_AUTHORIZE_REQUIRED');
  const bad = code => Object.assign(Error(code), { code });
  const need = (req, keys) => {
    if (!req || typeof req !== 'object' || Array.isArray(req) || Object.keys(req).some(k => !['method', 'caller', 'params'].includes(k))) throw bad('IPC_REQUEST_INVALID');
    if (req.params !== undefined && (typeof req.params !== 'object' || req.params === null || Array.isArray(req.params))) throw bad('IPC_REQUEST_INVALID');
    const p = req.params || {};
    if (Object.keys(p).some(k => !keys.includes(k))) throw bad('IPC_PARAMS_INVALID');
    return p;
  };
  async function handle(req) {
    try {
      if (!req || !METHODS.includes(req.method)) throw bad('IPC_METHOD_UNKNOWN');
      const write = WRITE.includes(req.method);
      let who;
      try { who = await authorize({ caller: req.caller, method: req.method, write }); } catch (_) { who = null; }
      if (!who || typeof who.actor !== 'string' || !who.actor || (write && who.write !== true)) throw bad('IPC_UNAUTHORIZED');
      const actor = who.actor;
      let p, data;
      switch (req.method) {
        case 'config.get': need(req, []); data = config.get(); data.effectiveState = config.effectiveState(data.config); break;
        case 'meta.get': need(req, []); data = { methods: METHODS, notificationCategories: NOTIFICATION_CATEGORIES }; break;
        case 'plans.list': p = need(req, ['status']); data = scheduler.list(p); break;
        case 'plans.get': p = need(req, ['key']); data = scheduler.get(p.key); if (!data) throw bad('PLAN_NOT_FOUND'); break;
        case 'history.list': p = need(req, ['key']); data = scheduler.history(p.key); break;
        case 'config.update': p = need(req, ['patch', 'expectedVersion']); data = config.update(p.patch, { expectedVersion: p.expectedVersion, actor }); break;
        case 'state.set': p = need(req, ['state', 'expectedVersion', 'pauseMs']); data = config.setState(p.state, { expectedVersion: p.expectedVersion, actor, pauseMs: p.pauseMs ?? null }); break;
        case 'plans.cancel': p = need(req, ['key']); data = scheduler.cancel(p.key, actor); break;
        case 'plans.reschedule': p = need(req, ['key', 'plannedAt']); data = scheduler.reschedule(p.key, p.plannedAt, actor); break;
        case 'plans.runNow': p = need(req, ['key']); data = await scheduler.runNow(p.key, actor); break;
      }
      return { ok: true, data };
    } catch (e) {
      // Only stable codes cross the boundary; no stack, no internal detail except version conflicts.
      const code = e instanceof ConfigError || (e && typeof e.code === 'string' && /^[A-Z_]+$/.test(e.code)) ? e.code : 'IPC_INTERNAL';
      const out = { ok: false, error: code };
      if (code === 'VERSION_CONFLICT') out.currentVersion = e.detail;
      return out;
    }
  }
  return { handle, methods: METHODS };
}
module.exports = { createIpc, METHODS, READ, WRITE };
