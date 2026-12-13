'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const path = require('node:path');
const { probeCodexAvailability } = require('./availability-probe.cjs');

const fakeFs = entries => {
  const calls = [];
  return {
    calls,
    statSync(p) {
      calls.push(p);
      const e = entries[p];
      if (!e) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { isFile: () => e === 'file', isDirectory: () => e === 'dir' };
    }
  };
};
const root = path.resolve(path.sep, 'synthetic');
const exeA = path.join(root, 'a', 'codex.exe'), exeB = path.join(root, 'b', 'codex.exe'), cfg = path.join(root, 'cfg', 'config.toml');

test('reports available executable and config by candidate index only', () => {
  const fs = fakeFs({ [exeB]: 'file', [cfg]: 'file' });
  const r = probeCodexAvailability({ fs, executableCandidates: [exeA, exeB], configCandidates: [cfg] });
  assert.deepEqual(r, { executable: { available: true, candidateIndex: 1 }, config: { available: true, candidateIndex: 0 } });
  assert.equal(JSON.stringify(r).includes('synthetic'), false);
});

test('missing, directory and invalid candidates are unavailable', () => {
  const fs = fakeFs({ [exeA]: 'dir' });
  const r = probeCodexAvailability({ fs, executableCandidates: [exeA, 'relative/codex', 5], configCandidates: [] });
  assert.deepEqual(r, { executable: { available: false, candidateIndex: null }, config: { available: false, candidateIndex: null } });
  assert.deepEqual(fs.calls, [exeA]);
});

test('uses only injected stat; requires fs', () => {
  assert.throws(() => probeCodexAvailability({}), /fs_required/);
  const fs = fakeFs({ [cfg]: 'file' });
  probeCodexAvailability({ fs, executableCandidates: [exeA], configCandidates: [cfg] });
  assert.deepEqual(Object.keys(fs).sort(), ['calls', 'statSync']);
});
