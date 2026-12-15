'use strict';
// Fresh, read-only task facts for the scheduler's pre-dispatch re-check (createScheduler({probe})).
//
// Everything is derived from injected read-only calls; anything missing, malformed, ambiguous or contradictory is
// reported as null/unknown so the scheduler blocks (fail closed). Nothing here sends, resumes or approves anything.
//
//   request(method, params)  account/read | thread/read | thread/list | thread/turns/list   (see rate-limit-probe.cjs)
//   readWindows()            -> { observedAt, items:[{slot, used}] } | null   (quota observer, fresh + both windows)
//   resolveRoutes()          -> [{ key, chatId, threadId, enabled, binding }]  current bound routes
//   isSelected(key)          -> true only while the CURRENT settings select the route and it is enabled
//
// Assumed installed protocol shapes (verified by the integrator; see tests for the synthetic copies):
//   account/read       -> { account, requiresOpenaiAuth, userId }
//   thread/read        -> { thread: { id, status: { type: 'idle'|'active'|'notLoaded'|'systemError' } | 'idle' ... } }
//   thread/list        -> { data: [{ id, ... }] }                       (archived, currentAccountOnly, includedThreadIds)
//   thread/turns/list  -> { data: [{ id, status, error?: { codexErrorInfo } }] }   (limit 1, newest first)
const crypto = require('node:crypto');

const ACCOUNT_HASH_KEY = 'abrosko-automation-account-v1'; // fixed on purpose: the hash is only a local comparison token
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const okId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 256;

// Raw account ids never leave this function unhashed and are never logged or stored raw.
function accountFingerprint(userId) {
  if (!okId(userId)) return null;
  return crypto.createHmac('sha256', ACCOUNT_HASH_KEY).update(userId).digest('hex').slice(0, 32);
}

// Fallback identity when userId is absent: only an authenticated structured ChatGPT account with a plausible email.
// API-key accounts, missing/odd shapes and anything quota-derived yield no identity. Hashed with a different domain
// prefix ('e:'), so it can never collide with, or be compared to, a userId fingerprint.
function accountFingerprintFromAccount(account) {
  if (!isObj(account) || account.type !== 'chatgpt') return null;
  const e = typeof account.email === 'string' ? account.email.trim().toLowerCase() : '';
  if (e.length < 3 || e.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(e)) return null;
  return 'e:' + crypto.createHmac('sha256', ACCOUNT_HASH_KEY).update('chatgpt-email\0' + e).digest('hex').slice(0, 32);
}

function fingerprintAccountResponse(result) {
  if (!isObj(result) || !isObj(result.account)) return null;
  return accountFingerprint(result.userId) || accountFingerprintFromAccount(result.account);
}

async function readAccount(request) {
  try { return fingerprintAccountResponse(await request('account/read', { refreshToken: false })); }
  catch { return null; }
}

// Fingerprints of different kinds (userId vs email) are incomparable -> null (unknown), never a mismatch.
const fpKind = (f) => (typeof f === 'string' && f.startsWith('e:') ? 'e' : 'u');

// -> 'idle' | 'active' | null (unknown: notLoaded, systemError, missing, malformed, wrong thread)
async function readThreadState(request, threadId) {
  try {
    const r = await request('thread/read', { threadId });
    const t = isObj(r) ? r.thread : null;
    if (!isObj(t) || t.id !== threadId) return null;
    const s = isObj(t.status) ? t.status.type : t.status;
    return s === 'idle' ? 'idle' : s === 'active' ? 'active' : null;
  } catch { return null; }
}

// -> true (listed) | false (list read fine, not present) | null (unknown)
async function listedAs(request, threadId, archived) {
  try {
    const r = await request('thread/list', { threadId, archived });
    if (!isObj(r) || !Array.isArray(r.data)) return null;
    return r.data.some((t) => isObj(t) && t.id === threadId);
  } catch { return null; }
}

// -> { archived: boolean|null }. Not archived only if positively listed among non-archived threads of this account;
// archived only if positively listed among archived ones; anything else is unknown.
async function readArchived(request, threadId) {
  const live = await listedAs(request, threadId, false);
  if (live === true) return false;
  if (live === null) return null;
  const arch = await listedAs(request, threadId, true);
  return arch === true ? true : null;
}

// -> { id, limitInterrupted, inProgress } | null
async function readNewestTurn(request, threadId) {
  try {
    const r = await request('thread/turns/list', { threadId });
    if (!isObj(r) || !Array.isArray(r.data) || r.data.length !== 1) return null;
    const t = r.data[0];
    if (!isObj(t) || !okId(t.id) || typeof t.status !== 'string') return null;
    return {
      id: t.id,
      limitInterrupted: t.status === 'failed' && isObj(t.error) && t.error.codexErrorInfo === 'usageLimitExceeded',
      inProgress: t.status === 'inProgress'
    };
  } catch { return null; }
}

// openSession (optional) -> Promise<{ request, close }>: one owned read-only session per verify() batch, always closed
// in finally (e.g. () => ({ request, close }) built from createAppServerSession). Without it, `request` is used as before.
function createTaskFacts({ request, openSession, readWindows, resolveRoutes, isSelected }) {
  if ((typeof request !== 'function' && typeof openSession !== 'function') || typeof readWindows !== 'function' || typeof resolveRoutes !== 'function' || typeof isSelected !== 'function') {
    throw Object.assign(new Error('automation_invalid'), { code: 'automation_invalid' });
  }
  // The scheduler probe. Never throws; every unknown stays null.
  return async function verify({ routeId, taskId, snapshot }) {
    const snap = isObj(snapshot) ? snapshot : {};
    let live = null;
    try { live = (await resolveRoutes()).find((r) => r.key === routeId) || null; } catch { live = null; }
    const out = { windows: await readWindows().catch(() => null), task: null, binding: { matches: null }, account: null, chat: null };
    if (!live || !okId(snap.binding)) {
      out.binding = { matches: live ? null : false };
      out.chat = { allowed: live ? null : false, archived: null };
      return out;
    }
    const bound = live.threadId === snap.binding && live.binding === snap.bindingFingerprint;
    out.binding = { matches: bound, sessionId: live.threadId };
    out.chat = { allowed: live.enabled === true && isSelected(routeId) === true, archived: null };
    if (!bound) return out; // never read facts about a thread other than the planned one
    const threadId = live.threadId;
    let session = null, req = request;
    if (typeof openSession === 'function') {
      try { session = await openSession(); req = session && session.request; } catch { req = null; }
      if (typeof req !== 'function') req = async () => { throw new Error('no_session'); }; // all facts stay unknown
    }
    let fp, turn, state, archived;
    try {
      [fp, turn, state, archived] = await Promise.all([
        readAccount(req), readNewestTurn(req, threadId), readThreadState(req, threadId), readArchived(req, threadId)
      ]);
    } finally { if (session && typeof session.close === 'function') { try { session.close(); } catch { /* ignore */ } } }
    out.chat.archived = archived;
    if (fp === null || !okId(snap.account) || fpKind(fp) !== fpKind(snap.account)) out.account = { allowed: null, switchedAndContinued: null };
    else out.account = { allowed: fp === snap.account, switchedAndContinued: false };
    if (turn) {
      // A contradictory idle thread with an in-progress newest turn counts as working.
      const working = turn.inProgress ? true : state === 'idle' ? false : state === 'active' ? true : null;
      out.task = {
        id: turn.id,
        finished: !turn.limitInterrupted,
        limitInterrupted: turn.limitInterrupted,
        working,
        manuallyContinued: turn.id !== taskId
      };
    }
    return out;
  };
}

module.exports = { createTaskFacts, accountFingerprint, accountFingerprintFromAccount, fingerprintAccountResponse, readAccount };
