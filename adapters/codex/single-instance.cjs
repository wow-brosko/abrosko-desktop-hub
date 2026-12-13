'use strict';
// Per-install single-instance guard for the Windows Connector.
// The lock is an OS-lifetime object: a listening local IPC endpoint (Windows named pipe,
// created with FILE_FLAG_FIRST_PIPE_INSTANCE by libuv; abstract Unix socket on Linux).
// The kernel removes it when the owner dies for any reason, so there is no stale state,
// no pid/mtime heuristics and no takeover race. The endpoint accepts no commands: every
// connection is closed immediately. Anything other than a clean bind fails closed.
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function failure(code) {
    const error = new Error(code);
    error.code = code;
    return error;
}

// Canonical per-install scope: real path of the install directory, case-folded on Windows.
function endpointFor(dir) {
    let real;
    try { real = fs.realpathSync.native(dir); } catch { real = path.resolve(dir); }
    if (process.platform === 'win32') real = real.toLowerCase();
    const id = crypto.createHash('sha256').update('student-connector:' + real).digest('hex').slice(0, 32);
    return process.platform === 'win32' ? `\\\\.\\pipe\\student-connector-${id}` : `\0student-connector-${id}`;
}

// Resolves to { release() } only after the endpoint is bound and listening.
// Rejects CONNECTOR_ALREADY_RUNNING on EADDRINUSE/EACCES, CONNECTOR_LOCK_UNAVAILABLE otherwise.
function acquire(endpoint) {
    return new Promise((resolve, reject) => {
        const server = net.createServer(socket => socket.destroy());
        server.once('error', error => {
            reject(failure(error.code === 'EADDRINUSE' || error.code === 'EACCES' ? 'CONNECTOR_ALREADY_RUNNING' : 'CONNECTOR_LOCK_UNAVAILABLE'));
        });
        server.listen({ path: endpoint, exclusive: true }, () => {
            server.removeAllListeners('error');
            // After acquisition a server error must not silently drop the guard.
            server.on('error', () => process.exit(1));
            resolve({ release() { return new Promise(done => { try { server.close(() => done()); } catch { done(); /* process exit frees it anyway */ } }); } });
        });
    });
}

// Parses the supported OpenSSH destination forms: host, user@host, with an optional bracketed IPv6 literal
// ([v6] / user@[v6]) or a bare IPv6 literal. Returns the lower-cased host (IPv6 without brackets) or '' if malformed.
// The user is validated but deliberately not part of the scope. No DNS: distinct aliases/addresses of one
// machine (short name vs FQDN, trailing dot, IPv4 vs name) remain distinct targets.
function sshHostOf(value) {
    if (typeof value !== 'string') return '';
    const text = value.trim().toLowerCase();
    if (text.length === 0 || text.length > 255) return '';
    const parts = text.split('@');
    if (parts.length > 2) return '';
    if (parts.length === 2 && !/^[a-z0-9._-]+$/.test(parts[0])) return '';
    let host = parts[parts.length - 1];
    const bracketed = /^\[([^\[\]]*)\]$/.exec(host);
    if (bracketed) {
        host = bracketed[1];
        return /^[0-9a-f:.]*:[0-9a-f:.]*:[0-9a-f:.]*$/.test(host) ? host : '';
    }
    if (host.includes(':')) return /^[0-9a-f:.]*:[0-9a-f:.]*:[0-9a-f:.]*$/.test(host) ? host : '';
    return /^[a-z0-9._-]+$/.test(host) ? host : '';
}

// Stable scope for the validated connector target: SSH host + SSH port (the real upstream is always the local
// Hub at 127.0.0.1:8790 behind it), independent of where the install is copied, the local forward port and the
// SSH username. The local port is still validated. Only non-secret coordinates are hashed; the identifier is opaque.
function targetEndpointFor(config) {
    const host = sshHostOf(config?.sshHost);
    const port = value => Number.isInteger(value) && value > 0 && value < 65536 ? value : 0;
    const ssh = port(config?.sshPort), local = port(config?.localPort);
    if (!host || !ssh || !local) throw failure('CONNECTOR_TARGET_INVALID');
    const id = crypto.createHash('sha256').update(`student-connector-target:v2:${host}:${ssh}:127.0.0.1:8790`).digest('hex').slice(0, 32);
    return process.platform === 'win32' ? `\\\\.\\pipe\\student-connector-target-${id}` : `\0student-connector-target-${id}`;
}

// Acquires the shared-target lock, then the per-install lock. Any failure releases what was taken and rejects,
// so the caller never proceeds to state or tunnel.
async function acquireConnector(dir, config) {
    const held = [];
    try {
        for (const endpoint of [targetEndpointFor(config), endpointFor(dir)]) held.push(await acquire(endpoint));
    } catch (error) {
        await Promise.all(held.map(h => h.release()));
        throw error;
    }
    return { release: () => Promise.all(held.map(h => h.release())).then(() => undefined) };
}

module.exports = { acquire, endpointFor, targetEndpointFor, acquireConnector };
