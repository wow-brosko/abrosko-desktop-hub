'use strict';
// Optional Telegram channel adapter. Requires a user-owned bot token and chat id passed explicitly
// to the constructor; nothing is read from the environment or disk, and nothing is sent until
// deliver() is called. Boundary: this adapter only consumes the core outbox (role 'channel').
// A send that is not proven either way is acked 'unknown' and never retried.
const { redactMirrorText } = require('../codex/mirror-redaction.cjs');
const delivery = require('../../packages/core/delivery-error.cjs');

const TOKEN = /^\d{7,}:[A-Za-z0-9_-]{25,}$/;
const CHAT = /^-?\d{1,20}$/;

class TelegramAdapter {
  constructor({ token, chatId, principal, service, transport, errorDir = null, timeoutMs = 10000 } = {}) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new Error('telegram_timeout_invalid');
    if (typeof token !== 'string' || !TOKEN.test(token)) throw new Error('telegram_token_required');
    if (typeof chatId !== 'string' || !CHAT.test(chatId)) throw new Error('telegram_chat_required');
    if (!principal || principal.role !== 'channel' || !service) throw new Error('telegram_channel_principal_required');
    const f = transport || globalThis.fetch;
    if (typeof f !== 'function') throw new Error('telegram_transport_required');
    // Token lives only in this closure: not enumerable, not in JSON/inspect output.
    this._send = async text => {
      const res = await f(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text }),
        redirect: 'error', signal: AbortSignal.timeout(timeoutMs)
      });
      let json = null;
      try { json = res && typeof res.json === 'function' ? await res.json() : null; } catch { json = null; }
      const id = json?.result?.message_id;
      const confirmed = res?.ok === true && json?.ok === true && Number.isSafeInteger(id) && id > 0;
      return { confirmed, status: res?.status };
    };
    Object.defineProperty(this, '_send', { enumerable: false });
    this.principal = principal; this.service = service; this.errorDir = errorDir;
  }
  toJSON() { return { adapter: 'telegram' }; }

  // Delivers one pending outbox item: claim (-> sending) then send once, then ack.
  async deliverOne(item) {
    const claimed = this.service.claimOutbox(this.principal, item.id);
    if (!claimed) return { id: item.id, status: 'skipped' };
    const body = claimed.type === 'message' ? claimed.payload.text : claimed.type === 'report' ? claimed.payload.text : `Report available (${claimed.payload.count} items)`;
    const r = redactMirrorText(body, 4000);
    if (!r.ok) { this.service.ackOutbox(this.principal, claimed.id, 'unknown'); return { id: claimed.id, status: 'unknown', reason: 'redaction_' + r.reason }; }
    try {
      const res = await this._send(r.text);
      if (res.confirmed) { this.service.ackOutbox(this.principal, claimed.id, 'sent'); return { id: claimed.id, status: 'sent' }; }
      // Anything not proven by Telegram's JSON stays unknown (irreversible, never retried).
      const code = Number.isInteger(res.status) && res.status >= 100 && res.status <= 599 ? res.status : 0;
      throw new Error('Telegram API rejected sendMessage (code ' + String(code).padStart(3, '0') + ')');
    } catch (error) {
      this.service.ackOutbox(this.principal, claimed.id, 'unknown');
      if (this.errorDir) delivery.record(this.errorDir, { event_seq: claimed.event_seq ?? 0, outbox_id: claimed.id, error });
      return { id: claimed.id, status: 'unknown' };
    }
  }

  async deliverPending() {
    const out = [];
    for (const item of this.service.outbox(this.principal)) out.push(await this.deliverOne(item));
    return out;
  }
}

module.exports = { TelegramAdapter };
