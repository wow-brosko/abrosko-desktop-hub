'use strict';
// Windows Connector diagnostics snapshot, contract CONNECTOR-STATUS-V1 (Desktop Hub Issue #6).
// Writes a fixed sibling file `hub-connector-status.json` (UTF-8, <= 8 KiB) by temp + rename, at most once per
// 5 s. Reporting is strictly best effort: no method throws, none touches delivery state or cursors.
// The snapshot is built from scratch from validated scalars only; nothing free-form can reach the file.
const fs = require('node:fs');
const path = require('node:path');

const FILE_NAME = 'hub-connector-status.json';
const MIN_INTERVAL_MS = 5000;
const PING_FRESH_MS = 60000;
const MAX_BYTES = 8 * 1024;

const isMs = value => Number.isSafeInteger(value) && value > 0;
const isCount = value => Number.isSafeInteger(value) && value >= 0;

// `reasons` is the connector's existing allowlist of semantic rejection codes; anything else becomes "server_rejected".
function createStatusReporter({ dir, reasons = new Set(), now = Date.now, write } = {}) {
    const file = dir ? path.join(dir, FILE_NAME) : null;
    let enabled = false, lastWrite = 0, ping = null, routes = null, lastSourceError = null;

    function snapshot(at) {
        const transport = ping && at - ping.time <= PING_FRESH_MS ? (ping.ok ? 'online' : 'offline') : 'unknown';
        return { schema: 1, time: at, transport, routes, lastSourceError };
    }

    function persist(at) {
        const text = JSON.stringify(snapshot(at)) + '\n';
        if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) return;
        const temporary = `${file}.${process.pid}.tmp`;
        try {
            if (write) write(file, temporary, text);
            else { fs.writeFileSync(temporary, text, 'utf8'); fs.renameSync(temporary, file); }
        } catch { try { fs.rmSync(temporary, { force: true }); } catch { /* ignored */ } }
    }

    return {
        file,
        // Only the process that holds the connector locks may enable writing.
        enable() { enabled = Boolean(file); },
        pingOk() { try { ping = { ok: true, time: now() }; } catch { /* ignored */ } },
        pingFailed() { try { ping = { ok: false, time: now() }; } catch { /* ignored */ } },
        clearPing() { ping = null; },
        // configured: validated configured routes; present: routes whose source file is currently discovered.
        setRoutes(configured, present) {
            routes = isCount(configured) && isCount(present) && present <= configured ? { configured, sourceFilesPresent: present } : null;
        },
        clearRoutes() { routes = null; },
        // Typed redacted source HTTP rejection only (see httpRejection); other errors are ignored.
        sourceRejected(error) {
            try {
                if (error?.bridge !== true || error.endpoint !== '/bridge/source') return;
                const status = error.status, time = now();
                if (!Number.isInteger(status) || status < 400 || status > 599 || !isMs(time)) return;
                lastSourceError = { time, status, reason: reasons.has(error.reason) ? error.reason : 'server_rejected' };
            } catch { /* ignored */ }
        },
        // Rate-limited refresh (also when nothing changed). Never throws, never awaits.
        tick() {
            try {
                if (!enabled) return false;
                const at = now();
                if (!isMs(at) || (lastWrite && at - lastWrite < MIN_INTERVAL_MS)) return false;
                lastWrite = at;
                persist(at);
                return true;
            } catch { return false; }
        },
        snapshot: () => snapshot(now())
    };
}

module.exports = { createStatusReporter, FILE_NAME, MIN_INTERVAL_MS, MAX_BYTES };
