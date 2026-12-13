'use strict';
// Onboarding availability probe for the local Codex install. It only stats paths: it never launches
// the executable, never opens or reads config contents, and never touches conversations/sessions.
// Filesystem access and candidate paths are injected; callers pass explicit absolute paths.
const nodePath = require('node:path');

function probeCodexAvailability({ fs, executableCandidates = [], configCandidates = [], pathModule = nodePath } = {}) {
  if (!fs || typeof fs.statSync !== 'function') throw new Error('codex_probe_fs_required');
  const stat = p => {
    if (typeof p !== 'string' || !pathModule.isAbsolute(p) || p.includes('\0')) return 'invalid';
    try {
      const s = fs.statSync(p);
      return s.isFile() ? 'file' : s.isDirectory() ? 'directory' : 'other';
    } catch { return 'missing'; }
  };
  const find = (list, kind) => {
    const list2 = Array.isArray(list) ? list.slice(0, 16) : [];
    for (let i = 0; i < list2.length; i++) if (stat(list2[i]) === kind) return i;
    return -1;
  };
  // Report candidate indexes, not paths, so no local path (user name) leaks into status output.
  const exe = find(executableCandidates, 'file');
  const cfg = find(configCandidates, 'file');
  return {
    executable: { available: exe >= 0, candidateIndex: exe >= 0 ? exe : null },
    config: { available: cfg >= 0, candidateIndex: cfg >= 0 ? cfg : null }
  };
}

module.exports = { probeCodexAvailability };
