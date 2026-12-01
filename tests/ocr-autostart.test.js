'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { startOcrSidecar, resolvePythonBin, isLocalHttpUrl } = require('../server/ocr/autostart');
const { tmpDir, rmDir } = require('./helpers');

function makeDiag() {
  const logs = [];
  return {
    logs,
    log(level, code, subsystem, message, meta) {
      logs.push({ level, code, subsystem, message, meta });
    },
  };
}

async function waitFor(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

describe('OCR sidecar autostart hardening', () => {
  let dir;
  before(() => { dir = tmpDir('irby-autostart-'); });
  after(() => rmDir(dir));

  it('validates local HTTP URLs and resolves Python binary candidates', () => {
    assert.equal(isLocalHttpUrl('http://127.0.0.1:8765/predict'), true);
    assert.equal(isLocalHttpUrl('http://localhost:8765/predict'), true);
    assert.equal(isLocalHttpUrl('https://10.0.0.5:8765/predict'), false);
    assert.equal(isLocalHttpUrl('not-a-url'), false);

    const bins = resolvePythonBin(dir);
    assert.ok(Array.isArray(bins) && bins.length > 0);
  });

  it('returns noop when disabled, non-http provider, remote URL, or missing script', () => {
    const diag = makeDiag();
    const baseCtx = {
      config: { root: dir, ocr: { provider: 'mock', httpUrl: 'http://127.0.0.1:8765/predict' } },
      diagnostics: diag,
    };
    assert.equal(startOcrSidecar(baseCtx).started, false);

    baseCtx.config.ocr = { provider: 'http', httpUrl: 'http://192.168.1.50:8765/predict' };
    assert.equal(startOcrSidecar(baseCtx).started, false);

    baseCtx.config.ocr = { provider: 'http', httpUrl: 'http://127.0.0.1:8765/predict' };
    assert.equal(startOcrSidecar(baseCtx).started, false); // ocr-model/server.py does not exist in dir
  });

  it('catches rejected isReachable() cleanly without unhandledRejection and logs ERR-OCR-007', async () => {
    const script = path.join(dir, 'stub-ok.js');
    fs.writeFileSync(script, 'console.log("OCR model server on http://127.0.0.1:18765");');
    const diag = makeDiag();
    const ctx = {
      config: { root: dir, ocr: { provider: 'http', httpUrl: 'http://127.0.0.1:18765/predict' } },
      diagnostics: diag,
    };

    const handle = startOcrSidecar(ctx, {
      script,
      isReachable: () => Promise.reject(new Error('network glitch')),
    });
    const ok = await waitFor(() => diag.logs.some((l) => l.code === 'ERR-OCR-007' && /startup check failed/.test(l.message)));
    handle.stop();
    assert.equal(ok, true);
    assert.equal(diag.logs.some((l) => l.code === 'ERR-OCR-001'), false);
  });

  it('falls back past missing (ENOENT) and fast-failing binaries to a working candidate, then stops cleanly', async () => {
    const script = path.join(dir, 'stub-ready.js');
    fs.writeFileSync(script, `
      console.log("OCR model server on http://127.0.0.1:18766");
      setInterval(() => {}, 1000);
    `);

    const badBin = path.join(dir, 'fail-fast.sh');
    fs.writeFileSync(badBin, '#!/bin/sh\necho "Traceback: missing rapidocr" >&2\nexit 1\n', { mode: 0o755 });

    const diag = makeDiag();
    const ctx = {
      config: { root: dir, ocr: { provider: 'http', httpUrl: 'http://127.0.0.1:18766/predict' } },
      diagnostics: diag,
    };

    const handle = startOcrSidecar(ctx, {
      script,
      isReachable: async () => false,
      bins: [path.join(dir, 'no-such-python-bin'), badBin, process.execPath],
      fastExitMs: 3000,
    });

    try {
      const ready = await waitFor(() => diag.logs.some((l) => l.message.includes('OCR model server on')));
      assert.equal(ready, true, `expected fallback to succeed; logs=${JSON.stringify(diag.logs)}`);
      assert.equal(handle.started, true);
      assert.ok(diag.logs.some((l) => l.code === 'ERR-OCR-007' && /trying next Python binary/.test(l.message)));
      assert.equal(diag.logs.some((l) => l.code === 'ERR-OCR-001'), false);
    } finally {
      handle.stop();
    }
  });

  it('logs signal/non-zero exits as ERR-OCR-007 and performs bounded auto-restart', async () => {
    const script = path.join(dir, 'stub-crash.js');
    fs.writeFileSync(script, `
      console.log("OCR model server on http://127.0.0.1:18767");
      setTimeout(() => process.kill(process.pid, "SIGKILL"), 40);
    `);

    const diag = makeDiag();
    const ctx = {
      config: { root: dir, ocr: { provider: 'http', httpUrl: 'http://127.0.0.1:18767/predict' } },
      diagnostics: diag,
    };

    const handle = startOcrSidecar(ctx, {
      script,
      isReachable: async () => false,
      bins: [process.execPath],
      backoffMs: [30, 30],
      healthyUptimeMs: 60000,
    });

    try {
      const capped = await waitFor(() => diag.logs.some((l) => /exceeded max auto-restarts/.test(l.message)), 5000);
      assert.equal(capped, true, `expected bounded restart cap; logs=${JSON.stringify(diag.logs)}`);
      assert.equal(handle.restarts, 2);
      assert.ok(diag.logs.some((l) => l.code === 'ERR-OCR-007' && /signal SIGKILL/.test(l.message)));
      assert.equal(diag.logs.some((l) => l.code === 'ERR-OCR-001'), false);
    } finally {
      handle.stop();
    }
  });
});
