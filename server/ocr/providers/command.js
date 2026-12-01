'use strict';
// Runs a local program per scan, e.g. OCR_COMMAND="python ocr-model/infer.py {image}".
// The program receives a temporary image path ({image}; appended if absent) and must
// print one JSON object to stdout. The temp file is deleted right after (it is PHI).
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_STDERR_BYTES = 256 * 1024;

function splitArgs(cmd) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(cmd))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

function forceKill(child) {
  if (!child || child.killed) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 2000,
      });
    } else {
      child.kill('SIGKILL');
    }
  } catch { /* ignore */ }
}

function run(argv, cwd, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, windowsHide: true, shell: false });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let killTimer = null;

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };

    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      if (process.platform === 'win32') {
        forceKill(child);
      } else {
        killTimer = setTimeout(() => forceKill(child), 500);
        if (killTimer.unref) killTimer.unref();
      }
      finish(reject, new Error(`timed out after ${timeoutMs} ms`));
    }, timeoutMs);

    if (child.stdout) {
      child.stdout.on('error', () => {});
      child.stdout.on('data', (d) => {
        if (stdout.length < MAX_STDOUT_BYTES) stdout += String(d).slice(0, MAX_STDOUT_BYTES - stdout.length);
      });
    }
    if (child.stderr) {
      child.stderr.on('error', () => {});
      child.stderr.on('data', (d) => {
        if (stderr.length < MAX_STDERR_BYTES) stderr += String(d).slice(0, MAX_STDERR_BYTES - stderr.length);
      });
    }
    child.on('error', (err) => {
      if (killTimer) clearTimeout(killTimer);
      finish(reject, err);
    });
    child.on('close', (code) => {
      if (killTimer) clearTimeout(killTimer);
      if (code !== 0) return finish(reject, new Error(`exited with code ${code}: ${stderr.trim().slice(-400)}`));
      finish(resolve, stdout);
    });
  });
}

function parseJson(stdout) {
  const s = stdout.trim();
  try { return JSON.parse(s); } catch { /* fall through */ }
  const start = s.lastIndexOf('\n{');
  if (start >= 0) return JSON.parse(s.slice(start + 1));
  throw new Error('did not print JSON on stdout');
}

function removeTempFile(file) {
  try {
    fs.rmSync(file, { force: true, maxRetries: 3, retryDelay: 50 });
  } catch (err) {
    if (err && (err.code === 'EBUSY' || err.code === 'EPERM')) {
      const retry = setTimeout(() => {
        try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
      }, 500);
      if (retry.unref) retry.unref();
    }
  }
}

module.exports = (opts) => {
  const argv = splitArgs(opts.command);
  const ext = { 'image/png': '.png', 'image/webp': '.webp' };
  return {
    description: `Local command: ${opts.command}`,
    async status() {
      const args = argv.filter((a) => a !== '{image}').concat('--health');
      try {
        const out = await run(args, opts.root, 8000);
        const body = parseJson(out);
        return { ready: body.ready !== false, detail: body.detail || 'Command responded to --health' };
      } catch (err) {
        return { ready: false, detail: `"${args.join(' ')}" failed: ${err.message}` };
      }
    },
    async recognize(buffer, { mime }) {
      const file = path.join(os.tmpdir(), `irby-scan-${crypto.randomUUID()}${ext[mime] || '.jpg'}`);
      fs.writeFileSync(file, buffer, { mode: 0o600 });
      try {
        const args = argv.includes('{image}') ? argv.map((a) => (a === '{image}' ? file : a)) : [...argv, file];
        return parseJson(await run(args, opts.root, opts.timeoutMs));
      } finally {
        removeTempFile(file);
      }
    },
  };
};

module.exports.splitArgs = splitArgs;
