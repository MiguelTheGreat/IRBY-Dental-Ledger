'use strict';
// Automatically starts and stops the local Python OCR model server
// (ocr-model/server.py) alongside IRBY Dental Ledger so clinic staff never
// have to launch a separate process.
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const DEFAULT_BACKOFF_MS = [2000, 4000, 8000, 15000, 30000];
const DEFAULT_FAST_EXIT_MS = 3000;
const DEFAULT_HEALTHY_UPTIME_MS = 60000;

function isLocalHttpUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    return (u.protocol === 'http:' || u.protocol === 'https:')
      && ['127.0.0.1', 'localhost', '::1'].includes(u.hostname);
  } catch {
    return false;
  }
}

async function isReachable(healthUrl) {
  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

function resolvePythonBin(root) {
  const list = [];
  if (process.env.OCR_PYTHON) list.push(process.env.OCR_PYTHON);
  // ocr-model/.venv (made by ocr-model/setup-ocr.ps1 / setup-ocr.sh) has RapidOCR + Keras installed
  const venv = process.platform === 'win32'
    ? path.join(root || '', 'ocr-model', '.venv', 'Scripts', 'python.exe')
    : path.join(root || '', 'ocr-model', '.venv', 'bin', 'python3');
  if (root && fs.existsSync(venv)) list.push(venv);
  // <install folder>\python: the embeddable Python that IRBY Dental Ledger Setup.exe sets up
  const bundled = path.join(root || '', 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3');
  if (root && fs.existsSync(bundled)) list.push(bundled);
  if (process.platform === 'win32') {
    list.push('python', 'py');
    const local = process.env.LOCALAPPDATA || '';
    const roots = [
      local ? path.join(local, 'Programs', 'Python') : '',
      'C:\\Program Files',
      'C:\\',
    ].filter(Boolean);
    for (const r of roots) {
      for (const ver of ['Python312', 'Python311', 'Python313', 'Python310']) {
        const exe = path.join(r, ver, 'python.exe');
        if (fs.existsSync(exe)) list.push(exe);
      }
    }
  } else {
    list.push('python3', 'python', '/usr/local/bin/python3', '/opt/homebrew/bin/python3');
  }
  return [...new Set(list)];
}

function startOcrSidecar(ctx, opts = {}) {
  const { config, diagnostics } = ctx;
  const noop = { stop: () => {}, started: false };

  if (String(process.env.OCR_AUTOSTART || 'true').toLowerCase() === 'false') return noop;
  if (!config || !config.ocr || config.ocr.provider !== 'http') return noop;
  if (!isLocalHttpUrl(config.ocr.httpUrl)) return noop;

  const script = opts.script || path.join(config.root, 'ocr-model', 'server.py');
  if (!fs.existsSync(script)) return noop;

  const parsed = new URL(config.ocr.httpUrl);
  const host = parsed.hostname === 'localhost' ? '127.0.0.1' : parsed.hostname;
  const port = parsed.port || '8765';
  const healthUrl = config.ocr.httpHealthUrl || `http://${host}:${port}/health`;

  const backoffMs = Array.isArray(opts.backoffMs) && opts.backoffMs.length ? opts.backoffMs : DEFAULT_BACKOFF_MS;
  const fastExitMs = Number.isFinite(opts.fastExitMs) ? opts.fastExitMs : DEFAULT_FAST_EXIT_MS;
  const healthyUptimeMs = Number.isFinite(opts.healthyUptimeMs) ? opts.healthyUptimeMs : DEFAULT_HEALTHY_UPTIME_MS;

  let child = null;
  let stopping = false;
  let startedByUs = false;
  let restarts = 0;
  let restartTimer = null;

  const log = (level, msg) => {
    if (diagnostics) diagnostics.log(level, level === 'WARN' ? 'ERR-OCR-007' : 'OK', 'ocr', msg);
  };

  const launch = (bins, idx = 0) => {
    if (stopping || idx >= bins.length) return;
    const bin = bins[idx];
    const args = bin === 'py'
      ? ['-3', script, '--host', host, '--port', String(port)]
      : [script, '--host', host, '--port', String(port)];

    let proc;
    try {
      proc = spawn(bin, args, {
        cwd: config.root,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, TF_CPP_MIN_LOG_LEVEL: '3', TF_ENABLE_ONEDNN_OPTS: '0', PYTHONUNBUFFERED: '1' },
      });
    } catch {
      return launch(bins, idx + 1);
    }

    child = proc;
    startedByUs = true;
    const spawnedAt = Date.now();
    let readySeen = false;
    let spawnFailed = false;

    console.log(`  OCR Auto: starting local model server on http://${host}:${port} (${bin})...`);
    log('INFO', `Auto-starting local OCR model server (${bin}) on ${host}:${port}`);

    if (proc.stdout) {
      proc.stdout.on('error', () => {});
      proc.stdout.on('data', (chunk) => {
        const line = String(chunk).trim();
        if (line.includes('OCR model server on') || line.includes('OCR model loaded')) {
          readySeen = true;
          console.log(`  OCR Auto: ${line}`);
          log('INFO', line);
        }
      });
    }
    // Always drain stderr: the server logs every request there, and an unread pipe fills up
    // (64 KB on Windows) and then blocks the Python process mid-scan.
    if (proc.stderr) {
      proc.stderr.on('error', () => {});
      proc.stderr.on('data', (chunk) => {
        const text = String(chunk);
        if (/Traceback|Error/.test(text)) log('WARN', `OCR sidecar: ${text.trim().slice(0, 300)}`);
      });
    }

    proc.on('error', (err) => {
      if (child === proc) child = null;
      if (err && err.code === 'ENOENT') {
        spawnFailed = true;
        launch(bins, idx + 1);
      } else {
        log('WARN', `OCR sidecar error: ${err ? err.message : String(err)}`);
      }
    });

    proc.on('exit', (code, signal) => {
      if (child === proc) child = null;
      if (stopping || spawnFailed) return;

      const uptime = Date.now() - spawnedAt;
      const abnormal = (code !== null && code !== 0) || Boolean(signal);
      if (abnormal) {
        const reason = signal ? `signal ${signal}` : `code ${code}`;
        log('WARN', `OCR sidecar exited unexpectedly (${reason}, uptime ${uptime}ms)`);
      }

      // If a Python candidate dies rapidly before ever becoming ready, try the next candidate
      if (abnormal && !readySeen && uptime < fastExitMs && idx + 1 < bins.length) {
        log('WARN', `OCR sidecar candidate "${bin}" failed on startup; trying next Python binary`);
        launch(bins, idx + 1);
        return;
      }

      if (!abnormal) return;

      // Reset restart counter after sustained healthy uptime
      if (uptime >= healthyUptimeMs) restarts = 0;

      if (restarts >= backoffMs.length) {
        log('WARN', `OCR sidecar exceeded max auto-restarts (${backoffMs.length}); staying offline until server restart`);
        return;
      }

      const delay = backoffMs[restarts];
      restarts += 1;
      log('INFO', `Scheduling OCR sidecar restart #${restarts}/${backoffMs.length} in ${delay}ms`);
      restartTimer = setTimeout(() => {
        restartTimer = null;
        if (!stopping) launch(bins, idx);
      }, delay);
      if (restartTimer.unref) restartTimer.unref();
    });
  };

  // Start asynchronously so the main clinic web server is available immediately
  const check = typeof opts.isReachable === 'function' ? opts.isReachable : isReachable;
  Promise.resolve(check(healthUrl))
    .then((up) => {
      if (up || stopping) {
        if (up) console.log(`  OCR Auto: already running at http://${host}:${port}`);
        return;
      }
      const bins = Array.isArray(opts.bins) && opts.bins.length ? opts.bins : resolvePythonBin(config.root);
      launch(bins);
    })
    .catch((err) => {
      log('WARN', `OCR sidecar startup check failed: ${err && err.message ? err.message : String(err)}`);
    });

  const stop = () => {
    stopping = true;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (!child || child.killed) {
      child = null;
      return;
    }
    const pid = child.pid;
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 3000,
        });
      } else {
        child.kill('SIGTERM');
      }
    } catch { /* ignore */ }
    child = null;
  };

  return {
    stop,
    get started() { return startedByUs; },
    get restarts() { return restarts; },
  };
}

module.exports = { startOcrSidecar, resolvePythonBin, isLocalHttpUrl };
