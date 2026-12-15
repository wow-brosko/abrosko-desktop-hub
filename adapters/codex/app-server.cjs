'use strict';
// Local Codex App Server adapter (JSONL over stdio). One process per turn; no shell, fixed args.
// - Spawns only the configured absolute binary with fixed arguments. The runtime
//   supplies a child environment that excludes the Telegram credential.
// - initialize/initialized -> thread/resume -> turn/start; requires matching thread and turn ids.
// - Collects only completed agentMessage items; never reads reasoning/tool/command data.
// - Approval/elicitation server requests are never approved: declined or failed closed.
// - Errors carry a stable code and phase only (never payloads, text, paths or logs).
// - No retry: a failed or ambiguous turn/start is reported as such; replay/duplicate suppression
//   after reboot is the caller's responsibility.
const nodePath = require('node:path');
const childProcess = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const { buildChildEnv } = require('../../packages/runtime/child-env.cjs');
const { fingerprintAccountResponse } = require('../../packages/runtime/automation-facts.cjs');
const { normalizeRateLimits } = require('./rate-limit-probe.cjs');

// phase: 'before_start' (nothing sent), 'start_unconfirmed' (turn/start sent, no acceptance: ambiguous),
// 'accepted' (turn/start response matched), 'observed' (matched-turn notification seen).
class CodexAppServerError extends Error {
  constructor(code, phase) {
    super(code);
    this.name = 'CodexAppServerError';
    this.code = code;
    this.phase = phase;
    this.accepted = phase === 'accepted' || phase === 'observed';
  }
}

const DEFAULTS = { timeoutMs: 120000, maxInputBytes: 64 * 1024, maxOutputBytes: 256 * 1024, maxLineBytes: 1024 * 1024, maxMessages: 20000 };
const APPROVAL_DECLINE = {
  'item/commandExecution/requestApproval': { decision: 'decline' },
  'item/fileChange/requestApproval': { decision: 'decline' },
  'mcpServer/elicitation/request': { action: 'decline' }
};

// Verify the exact interrupted turn again on the same connection that will start the continuation.
async function checkContinuation(request, threadId, { expectedTurnId, account, permitted }) {
  const [identity, rateLimits, live] = await Promise.all([
    request('account/read', { refreshToken: false }),
    request('account/rateLimits/read', undefined),
    request('thread/list', { archived: false, currentAccountOnly: true, includedThreadIds: [threadId], limit: 1 })
  ]);
  const limits = normalizeRateLimits(rateLimits);
  if (!account || fingerprintAccountResponse(identity) !== account ||
    !limits.ok || !limits.typeValid || limits.reachedType ||
    !['primary', 'secondary'].every((slot) => limits.windows[slot]?.usedPercent < 100) ||
    !Array.isArray(live.data) || live.data.length !== 1 || live.data[0]?.id !== threadId) return false;
  const thread = await request('thread/read', { threadId, includeTurns: false });
  if (thread.thread?.id !== threadId || thread.thread?.status?.type !== 'idle') return false;
  const newest = await request('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
  const turn = newest.data?.[0];
  return Array.isArray(newest.data) && newest.data.length === 1 && turn?.id === expectedTurnId &&
    turn?.status === 'failed' && turn.error?.codexErrorInfo === 'usageLimitExceeded' && permitted() === true;
}

// Default channel: JSONL framing over a spawned child's stdio. stderr is discarded (may hold logs).
// Only approved system values and the explicitly configured Codex home reach the child.
function createStdioChannel({ spawn, codexPath, maxLineBytes, codexEnv, codexHome, secrets }) {
  const env = buildChildEnv(codexEnv ?? process.env, { codexHome, secrets });
  const child = spawn(codexPath, ['app-server'], { shell: false, stdio: ['pipe', 'pipe', 'ignore'], env, windowsHide: true });
  let onMessage = () => {}, onClose = () => {}, closed = false, buf = '';
  const decoder = new StringDecoder('utf8');
  const fail = () => { if (!closed) { closed = true; onClose(); } };
  child.stdout.on('data', chunk => {
    buf += decoder.write(chunk);
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (Buffer.byteLength(line) > maxLineBytes) { channel.close(); fail(); return; }
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      onMessage(msg);
    }
    if (Buffer.byteLength(buf) > maxLineBytes) { buf = ''; channel.close(); fail(); }
  });
  child.on('error', fail);
  child.on('close', fail);
  if (child.stdin && child.stdin.on) child.stdin.on('error', () => {});
  const channel = {
    setHandlers(h) { onMessage = h.onMessage; onClose = h.onClose; },
    send(msg) { child.stdin.write(JSON.stringify(msg) + '\n'); },
    close() { try { child.stdin.end(); } catch {} try { child.kill(); } catch {} }
  };
  return channel;
}

class CodexAppServerAdapter {
  // channelFactory() -> { setHandlers({onMessage,onClose}), send(obj), close() } (injectable for tests)
  constructor({ codexPath, codexEnv, codexHome, secrets, workspacePath, executionMode = 'preview', spawn = childProcess.spawn, channelFactory, clientInfo, ...limits } = {}) {
    if (!channelFactory && (typeof codexPath !== 'string' || !nodePath.isAbsolute(codexPath) || codexPath.includes('\0'))) {
      throw new CodexAppServerError('codex_path_invalid', 'before_start');
    }
    if (workspacePath !== undefined && (typeof workspacePath !== 'string' || !nodePath.isAbsolute(workspacePath) || workspacePath.includes('\0'))) {
      throw new CodexAppServerError('codex_workspace_invalid', 'before_start');
    }
    if (executionMode !== 'preview' && executionMode !== 'profile') {
      throw new CodexAppServerError('codex_execution_mode_invalid', 'before_start');
    }
    this.workspacePath = workspacePath;
    this.executionMode = executionMode;
    this.limits = { ...DEFAULTS };
    for (const k of Object.keys(DEFAULTS)) if (Number.isFinite(limits[k]) && limits[k] > 0) this.limits[k] = limits[k];
    this.clientInfo = { name: 'abrosko_desktop_hub', title: 'Abrosko Desktop Hub', version: '1', ...(clientInfo || {}) };
    this.channelFactory = channelFactory || (() => createStdioChannel({ spawn, codexPath, codexEnv, codexHome, secrets, maxLineBytes: this.limits.maxLineBytes }));
  }

  async runTurn({ threadId, text, continuation } = {}) {
    const L = this.limits;
    if (typeof threadId !== 'string' || !threadId || threadId.length > 256) throw new CodexAppServerError('codex_input_invalid', 'before_start');
    if (typeof text !== 'string' || !text || Buffer.byteLength(text) > L.maxInputBytes) throw new CodexAppServerError('codex_input_invalid', 'before_start');

    let channel;
    // Any factory/spawn failure (including sync throws carrying paths or env detail) maps to a fixed code.
    try { channel = this.channelFactory(); } catch { throw new CodexAppServerError('codex_spawn_failed', 'before_start'); }

    return new Promise((resolve, reject) => {
      let settled = false, nextId = 1, count = 0, startSent = false, turnId = null, observed = false, timer = null;
      let competingActivity = false;
      const pending = new Map();
      const turns = new Map(); // turnId -> { texts, bytes, terminal }
      const phase = () => (observed ? 'observed' : turnId ? 'accepted' : startSent ? 'start_unconfirmed' : 'before_start');
      const done = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const e = err ? new CodexAppServerError(err, phase()) : null;
        for (const p of pending.values()) p.reject(e || new CodexAppServerError('codex_channel_closed', phase()));
        pending.clear();
        try { channel.close(); } catch {}
        if (e) reject(e); else resolve(value);
      };
      const send = msg => { try { channel.send(msg); } catch { done('codex_channel_closed'); throw new CodexAppServerError('codex_channel_closed', phase()); } };
      const request = (method, params) => new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { resolve: res, reject: rej });
        send({ method, id, params });
      });
      const turnEntry = id => {
        let t = turns.get(id);
        if (!t) {
          if (turns.size >= 8) return null;
          t = { texts: [], bytes: 0, terminal: null };
          turns.set(id, t);
        }
        return t;
      };
      const evaluate = () => {
        if (!turnId) return;
        const t = turns.get(turnId);
        if (!t || !t.terminal) return;
        if (t.terminal !== 'completed') return done('codex_turn_' + (t.terminal === 'interrupted' ? 'interrupted' : 'failed'));
        const out = t.texts.join('\n\n');
        if (!out) return done('codex_empty_reply');
        done(null, { turnId, text: out });
      };
      const onNotification = (method, params) => {
        if (!params || typeof params !== 'object' || params.threadId !== threadId) return; // wrong/missing thread ignored
        if (continuation && !startSent && (method === 'turn/started' ||
          (method === 'thread/status/changed' && params.status?.type === 'active'))) competingActivity = true;
        if (method === 'item/completed') {
          const item = params.item;
          if (typeof params.turnId !== 'string' || !item || item.type !== 'agentMessage' || typeof item.text !== 'string') return;
          const t = turnEntry(params.turnId);
          if (!t) return;
          if (params.turnId === turnId) observed = true;
          t.bytes += Buffer.byteLength(item.text);
          if (t.bytes > L.maxOutputBytes) return done('codex_output_too_large');
          t.texts.push(item.text);
        } else if (method === 'turn/completed') {
          const turn = params.turn;
          if (!turn || typeof turn.id !== 'string' || typeof turn.status !== 'string') return;
          const t = turnEntry(turn.id);
          if (!t) return;
          if (turn.id === turnId) observed = true;
          t.terminal = turn.status;
        } else return;
        evaluate();
      };
      const onServerRequest = (id, method) => {
        // Never approve. Known approval/elicitation requests are declined; anything else fails closed.
        const decline = Object.prototype.hasOwnProperty.call(APPROVAL_DECLINE, method) ? APPROVAL_DECLINE[method] : null;
        try {
          if (decline) channel.send({ id, result: decline });
          else channel.send({ id, error: { code: -32601, message: 'unsupported' } });
        } catch {}
        if (!decline) done('codex_unsupported_request');
      };
      const onMessage = msg => {
        if (settled) return;
        if (!msg || typeof msg !== 'object' || ++count > L.maxMessages) { if (count > L.maxMessages) done('codex_too_many_messages'); return; }
        if (typeof msg.method === 'string') {
          if (msg.id !== undefined && msg.id !== null) onServerRequest(msg.id, msg.method);
          else onNotification(msg.method, msg.params);
        } else if (msg.id !== undefined) {
          const p = pending.get(msg.id);
          if (!p) return;
          pending.delete(msg.id);
          if (msg.error !== undefined || !msg.result || typeof msg.result !== 'object') p.reject(new CodexAppServerError('codex_rpc_error', phase()));
          else p.resolve(msg.result);
        }
      };
      channel.setHandlers({ onMessage, onClose: () => done('codex_channel_closed') });
      timer = setTimeout(() => done('codex_timeout'), L.timeoutMs);

      (async () => {
        await request('initialize', { clientInfo: this.clientInfo });
        send({ method: 'initialized', params: {} });
        const resumed = await request('thread/resume', { threadId });
        if (!resumed.thread || resumed.thread.id !== threadId) return done('codex_thread_mismatch');
        if (continuation) {
          const ready = await checkContinuation(request, threadId, continuation);
          if (competingActivity) return done('codex_continuation_conflict');
          if (!ready) return done('codex_continuation_refused');
        }
        if (settled) return;
        startSent = true;
        const started = await request('turn/start', {
          threadId, input: [{ type: 'text', text, text_elements: [] }],
          ...(this.executionMode === 'preview' ? {
            approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false },
          } : {}),
          ...(this.workspacePath ? { cwd: this.workspacePath } : {}),
        });
        if (!started.turn || typeof started.turn.id !== 'string' || !started.turn.id) return done('codex_turn_mismatch');
        turnId = started.turn.id;
        if (turns.has(turnId)) observed = true; // notifications preceded the response
        evaluate();
      })().catch(e => done(e && e.code && e.code.startsWith('codex_') ? e.code : 'codex_protocol_error'));
    });
  }
}

module.exports = { CodexAppServerAdapter, CodexAppServerError, createStdioChannel };
