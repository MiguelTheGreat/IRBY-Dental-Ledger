'use strict';
// Entry point: `npm start`. Serves the web app on the clinic LAN, runs the
// daily encrypted backup and the trash purge.
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const { createApp } = require('./app');
const { startOcrSidecar } = require('./ocr/autostart');

const HOUR = 60 * 60 * 1000;

function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
}

function main() {
  const { app, ctx, close } = createApp();
  const { config, services } = ctx;
  const servers = [];
  let shuttingDown = false;
  let timer = null;
  let ocrSidecar = { stop: () => {}, started: false };

  const shutdown = (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (timer) { clearInterval(timer); timer = null; }
    try { if (ctx.diagnostics) ctx.diagnostics.stopWatchdog(); } catch { /* ignore */ }
    try { ocrSidecar.stop(); } catch { /* ignore */ }

    const finish = () => {
      try { close(); } catch { /* ignore */ }
      process.exit(exitCode);
    };

    if (servers.length === 0) return finish();

    let remaining = servers.length;
    const forceTimer = setTimeout(finish, 1500);
    if (forceTimer.unref) forceTimer.unref();

    for (const s of servers) {
      try {
        if (typeof s.closeIdleConnections === 'function') s.closeIdleConnections();
        s.close(() => {
          remaining -= 1;
          if (remaining <= 0) {
            clearTimeout(forceTimer);
            finish();
          }
        });
      } catch {
        remaining -= 1;
        if (remaining <= 0) {
          clearTimeout(forceTimer);
          finish();
        }
      }
    }
  };

  const attachServerErrorHandler = (srv, label, port) => {
    srv.on('error', (err) => {
      const msg = `${label} server error on port ${port}: ${err && err.message ? err.message : String(err)}`;
      console.error(`[server] ${msg}`);
      try {
        if (ctx.diagnostics) ctx.diagnostics.log('ERROR', 'ERR-SYS-500', 'runtime', msg, { code: err && err.code });
      } catch { /* ignore */ }
      if (!srv.listening && err && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
        console.error(`  Fatal: ${label} port ${port} cannot be bound (${err.code}).`);
        shutdown(1);
      }
    });
  };

  const httpServer = http.createServer(app);
  attachServerErrorHandler(httpServer, 'HTTP', config.port);
  httpServer.listen(config.port, config.host, () => {
    console.log(`\n  IRBY Dental Ledger v${config.version}`);
    console.log(`  Local:    http://localhost:${config.port}`);
    for (const ip of lanAddresses()) console.log(`  Network:  http://${ip}:${config.port}`);
  });
  servers.push(httpServer);

  if (config.https.enabled) {
    if (!fs.existsSync(config.https.certFile) || !fs.existsSync(config.https.keyFile)) {
      console.error(`\n  HTTPS is enabled but no certificate was found at ${config.https.certFile}. Run: npm run cert\n`);
    } else {
      const tls = { cert: fs.readFileSync(config.https.certFile), key: fs.readFileSync(config.https.keyFile) };
      const httpsServer = https.createServer(tls, app);
      attachServerErrorHandler(httpsServer, 'HTTPS', config.https.port);
      httpsServer.listen(config.https.port, config.host, () => {
        console.log(`  HTTPS:    https://localhost:${config.https.port}`);
        for (const ip of lanAddresses()) console.log(`            https://${ip}:${config.https.port}   (use this on tablets for live camera)`);
      });
      servers.push(httpsServer);
    }
  }

  console.log(`  Data:     ${config.dataDir}`);
  console.log(`  OCR:      ${ctx.ocr.name} - ${ctx.ocr.description}`);
  ocrSidecar = startOcrSidecar(ctx);
  if (ctx.diagnostics) {
    const watchdogMs = Number(process.env.WATCHDOG_INTERVAL_MS) > 0 ? Number(process.env.WATCHDOG_INTERVAL_MS) : 15000;
    ctx.diagnostics.startWatchdog(watchdogMs);
    ctx.diagnostics.log('INFO', 'OK', 'runtime', `Server started on port ${config.port} (watchdog ${watchdogMs}ms)`);
    console.log(`  Diag log: ${ctx.diagnostics.logFile}`);
  }
  if (services.auth.countUsers() === 0) console.log('\n  First run: open the app to create the administrator account (or run `npm run seed:demo`).');

  const housekeeping = () => {
    try {
      services.auth.purgeExpiredSessions();
      services.trash.purgeExpired();
      if (config.backupsEnabled) {
        const made = services.backup.ensureDaily();
        if (made) console.log(`  Backup:   ${made.name} (${Math.round(made.size / 1024)} KB)`);
      }
    } catch (err) {
      console.error('[housekeeping]', err);
    }
  };
  housekeeping();
  timer = setInterval(housekeeping, HOUR);

  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    console.error('[unhandledRejection]', reason);
    try {
      if (ctx.diagnostics) ctx.diagnostics.log('ERROR', 'ERR-SYS-500', 'runtime', `Unhandled promise rejection: ${msg}`);
    } catch { /* ignore */ }
  });

  process.on('uncaughtException', (err) => {
    const msg = err && err.message ? err.message : String(err);
    console.error('[uncaughtException]', err);
    try {
      if (ctx.diagnostics) ctx.diagnostics.log('ERROR', 'ERR-SYS-500', 'runtime', `Uncaught exception: ${msg}`, { code: err && err.code });
    } catch { /* ignore */ }
    if (err && (err.code === 'EADDRINUSE' || err.code === 'EACCES') && !httpServer.listening) {
      shutdown(1);
    }
  });

  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
}

main();
