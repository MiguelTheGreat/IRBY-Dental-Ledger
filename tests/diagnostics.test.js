'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { DiagnosticsService, ERROR_CATALOG } = require('../server/lib/diagnostics');
const { startEnv, setupStaff, buildApp, PNG } = require('./helpers');

describe('DiagnosticsService: checks, ERR-AUDIT-003 vs SQLITE_BUSY, incremental watchdog', () => {
  it('distinguishes real HMAC chain breaks (ERR-AUDIT-003) from transient SQLITE_BUSY locks (warn ERR-DB-001)', () => {
    const built = buildApp();
    try {
      const { ctx } = built;
      ctx.audit.append({ action: 'LOGIN', details: { step: 1 } });
      ctx.audit.append({ action: 'READ', details: { step: 2 } });

      // Boot / full check passes
      const bootSnap = ctx.diagnostics.runChecks({ reason: 'boot', silent: true });
      assert.equal(bootSnap.status, 'HEALTHY');
      assert.equal(bootSnap.checks.db.detail, 'SELECT 1 & quick_check OK');
      assert.equal(bootSnap.checks.audit.status, 'ok');
      assert.equal(bootSnap.checks.audit.detail, 'HMAC-SHA256 chain intact');

      // Periodic watchdog tick uses lightweight DB check + incremental tail verify
      ctx.audit.append({ action: 'READ', details: { step: 3 } });
      const tickSnap = ctx.diagnostics.runChecks({ reason: 'watchdog', silent: false });
      assert.equal(tickSnap.status, 'HEALTHY');
      assert.equal(tickSnap.checks.db.detail, 'SELECT 1 OK');
      assert.equal(tickSnap.checks.audit.detail, 'HMAC-SHA256 tail intact');
      assert.equal(tickSnap.checks.audit.count, 3);

      // Simulate transient SQLITE_BUSY during audit verification -> must NOT report ERR-AUDIT-003
      const origVerifyTail = ctx.audit.verifyTail.bind(ctx.audit);
      ctx.audit.verifyTail = () => {
        const err = new Error('database is locked');
        err.code = 'SQLITE_BUSY';
        throw err;
      };
      const busySnap = ctx.diagnostics.runChecks({ reason: 'watchdog', silent: false });
      assert.equal(busySnap.status, 'DEGRADED');
      assert.equal(busySnap.code, 'ERR-DB-001');
      assert.equal(busySnap.checks.audit.status, 'warn');
      assert.equal(busySnap.checks.audit.code, 'ERR-DB-001');
      assert.notEqual(busySnap.checks.audit.code, 'ERR-AUDIT-003');

      // Restore and verify recovery
      ctx.audit.verifyTail = origVerifyTail;
      const recoveredSnap = ctx.diagnostics.runChecks({ reason: 'watchdog', silent: false });
      assert.equal(recoveredSnap.status, 'HEALTHY');
      assert.equal(recoveredSnap.code, 'OK');

      // Simulate non-busy DB read error -> ERR-DB-001, not tampering ERR-AUDIT-003
      ctx.audit.verifyTail = () => { throw new Error('disk I/O error'); };
      const ioErrSnap = ctx.diagnostics.runChecks({ reason: 'manual', silent: false });
      assert.equal(ioErrSnap.status, 'CRITICAL');
      assert.equal(ioErrSnap.checks.audit.code, 'ERR-DB-001');
      ctx.audit.verifyTail = origVerifyTail;

      // Actual audit tampering -> strictly ERR-AUDIT-003
      ctx.db.exec('DROP TRIGGER audit_log_no_update');
      ctx.db.prepare("UPDATE audit_log SET details = '{\"tampered\":true}' WHERE seq = 1").run();
      const tamperSnap = ctx.diagnostics.runChecks({ reason: 'manual', silent: false });
      assert.equal(tamperSnap.status, 'CRITICAL');
      assert.equal(tamperSnap.code, 'ERR-AUDIT-003');
      assert.equal(tamperSnap.checks.audit.code, 'ERR-AUDIT-003');
      assert.equal(tamperSnap.checks.audit.brokenAtSeq, 1);
    } finally {
      built.cleanup();
    }
  });

  it('covers storage checks, runtime lag warning, log ring buffer & file reload, and watchdog start/stop', () => {
    const built = buildApp({ backupsEnabled: true });
    try {
      const { ctx } = built;
      // Missing backupDir when backups enabled -> warn ERR-BACKUP-006
      const missingSnap = ctx.diagnostics.runChecks({ reason: 'manual', silent: false, actor: { username: 'admin' } });
      assert.equal(missingSnap.checks.storage.status, 'warn');
      assert.equal(missingSnap.checks.storage.code, 'ERR-BACKUP-006');

      // Backup dir is a file -> warn ERR-BACKUP-006
      fs.writeFileSync(ctx.config.backupDir, 'not-a-dir');
      assert.equal(ctx.diagnostics._checkStorage().code, 'ERR-BACKUP-006');
      fs.unlinkSync(ctx.config.backupDir);

      // Valid writable backupDir -> ok
      fs.mkdirSync(ctx.config.backupDir, { recursive: true });
      assert.equal(ctx.diagnostics._checkStorage().status, 'ok');

      // High event-loop lag -> warn ERR-SYS-500
      ctx.diagnostics.loopLagMs = 310;
      const lagCheck = ctx.diagnostics._checkRuntime();
      assert.equal(lagCheck.status, 'warn');
      assert.equal(lagCheck.code, 'ERR-SYS-500');
      ctx.diagnostics.loopLagMs = 0;

      // Logging, filtering, reading file, and reloading existing logs
      ctx.diagnostics.log('WARN', 'ERR-OCR-007', 'ocr', 'test ocr warning');
      const warnLogs = ctx.diagnostics.getLogs({ level: 'WARN', limit: 10 });
      assert.ok(warnLogs.some((e) => e.code === 'ERR-OCR-007'));
      assert.match(ctx.diagnostics.readLogFile(), /ERR-OCR-007/);

      const reloaded = new DiagnosticsService(ctx);
      assert.ok(reloaded.getLogs({ limit: 50 }).some((e) => e.code === 'ERR-OCR-007'));

      // Watchdog start/stop
      ctx.diagnostics.startWatchdog(60000);
      assert.ok(ctx.diagnostics.timer);
      assert.ok(ctx.diagnostics.lagTimer);
      ctx.diagnostics.stopWatchdog();
      assert.equal(ctx.diagnostics.timer, null);
      assert.equal(ctx.diagnostics.lagTimer, null);

      assert.ok(ERROR_CATALOG['ERR-NET-005']);
      assert.ok(ERROR_CATALOG['ERR-AUDIT-003']);
      assert.ok(ERROR_CATALOG['ERR-OCR-007']);
    } finally {
      built.cleanup();
    }
  });
});

describe('API: /api/health, /api/diagnostics, and ERR-OCR-007 logging', () => {
  let env, staff;
  before(async () => {
    env = await startEnv();
    staff = await setupStaff(env);
  });
  after(async () => { await env.close(); });

  it('serves /api/health, /api/diagnostics, /api/diagnostics/selftest, and /api/diagnostics/log', async () => {
    const h = await env.api.get('/api/health');
    assert.equal(h.status, 200);
    assert.equal(h.body.ok, true);
    assert.equal(h.body.status, 'HEALTHY');
    assert.equal(h.body.code, 'OK');

    const d = await env.api.get('/api/diagnostics', { cookie: staff.admin.cookie });
    assert.equal(d.status, 200);
    assert.equal(d.body.status, 'HEALTHY');
    assert.ok(d.body.catalog['ERR-AUDIT-003']);

    const st = await env.api.post('/api/diagnostics/selftest', { cookie: staff.admin.cookie });
    assert.equal(st.status, 200);
    assert.equal(st.body.reason, 'manual');
    assert.equal(st.body.checks.db.detail, 'SELECT 1 & quick_check OK');

    const logRes = await env.api.get('/api/diagnostics/log', { cookie: staff.admin.cookie });
    assert.equal(logRes.status, 200);
    assert.match(String(logRes.body), /Manual self-test finished/);
  });

  it('logs ERR-OCR-007 for OCR_UNAVAILABLE, OCR_BUSY, and OCR_TIMEOUT in Express error middleware', async () => {
    const { OcrError } = require('../server/ocr');
    const origScan = env.ctx.ocr.scan;
    try {
      for (const [status, code] of [[502, 'OCR_UNAVAILABLE'], [503, 'OCR_BUSY'], [504, 'OCR_TIMEOUT']]) {
        env.ctx.ocr.scan = async () => { throw new OcrError(status, code, `simulated ${code}`); };
        const res = await env.api.post('/api/ocr/scan', {
          cookie: staff.admin.cookie,
          raw: PNG,
          type: 'image/png',
        });
        assert.equal(res.status, status);
        assert.equal(res.body.error, code);
      }
      const logs = env.ctx.diagnostics.getLogs({ level: 'WARN', limit: 20 });
      for (const code of ['OCR_UNAVAILABLE', 'OCR_BUSY', 'OCR_TIMEOUT']) {
        assert.ok(
          logs.some((e) => e.code === 'ERR-OCR-007' && e.message.includes(`simulated ${code}`)),
          `expected ERR-OCR-007 log for ${code}`
        );
      }
    } finally {
      env.ctx.ocr.scan = origScan;
    }
  });
});
