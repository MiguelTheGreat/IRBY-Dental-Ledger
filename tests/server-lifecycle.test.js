'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const { ROOT } = require('../server/config');
const { tmpDir, rmDir } = require('./helpers');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
    s.on('error', reject);
  });
}

async function waitForHealth(url, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return await res.json();
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

describe('E2E: server/index.js resilience when OCR sidecar crashes and clean SIGTERM shutdown', () => {
  it('stays healthy when the OCR sidecar crashes mid-flight and shuts down cleanly on SIGTERM', async () => {
    const dir = tmpDir('irby-e2e-');
    const port = await freePort();
    const ocrPort = await freePort();
    const pidFile = path.join(dir, 'ocr.pid');

    // Mock Python model module on PYTHONPATH so real ocr-model/server.py runs without heavy ML deps
    const mockPyDir = path.join(dir, 'pymock');
    fs.mkdirSync(mockPyDir, { recursive: true });
    fs.writeFileSync(path.join(mockPyDir, 'model.py'), `
import os
READER = object()
def load():
    with open(${JSON.stringify(pidFile)}, "w") as f:
        f.write(str(os.getpid()))
def ready():
    return True, "mocked rapidocr ready"
def predict(image_bytes):
    return {"fields": {"lastName": "Reyes", "firstName": "Ana"}, "confidence": 0.95}
`);

    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'server', 'index.js')], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(port),
        DATA_DIR: dir,
        BACKUPS: 'false',
        OCR_PROVIDER: 'http',
        OCR_AUTOSTART: 'true',
        OCR_HTTP_URL: `http://127.0.0.1:${ocrPort}/predict`,
        OCR_PYTHON: 'python3',
        PYTHONPATH: mockPyDir,
        WATCHDOG_INTERVAL_MS: '500',
      },
    });

    let stderr = '';
    child.stderr.on('data', (d) => { stderr += String(d); });

    try {
      const healthUrl = `http://127.0.0.1:${port}/api/health`;
      const h1 = await waitForHealth(healthUrl);
      assert.equal(h1.ok, true);
      assert.equal(h1.status, 'HEALTHY');

      // Wait for real ocr-model/server.py sidecar to boot and become reachable
      const ocrHealth = await waitForHealth(`http://127.0.0.1:${ocrPort}/health`, 8000);
      assert.equal(ocrHealth.ready, true);
      assert.ok(fs.existsSync(pidFile));
      const sidecarPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      assert.ok(sidecarPid > 0);

      // Kill the OCR sidecar abruptly with SIGKILL (simulating OOM kill)
      process.kill(sidecarPid, 'SIGKILL');
      await new Promise((r) => setTimeout(r, 400));

      // Main clinic server must remain alive and healthy (no ERR-NET-005, no ERR-AUDIT-003)
      assert.equal(child.exitCode, null, `Node server exited unexpectedly: ${stderr}`);
      const h2 = await waitForHealth(healthUrl, 3000);
      assert.equal(h2.ok, true);
      assert.equal(h2.status, 'HEALTHY');
      assert.equal(h2.code, 'OK');

      // Graceful SIGTERM shutdown
      const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
      child.kill('SIGTERM');
      const { code } = await exitPromise;
      assert.equal(code, 0, `expected clean exit 0 on SIGTERM, got ${code}; stderr=${stderr}`);
    } finally {
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
      rmDir(dir);
    }
  });
});

describe('Python OCR sidecar verification (py_compile + mocked server.py)', () => {
  it('compiles all ocr-model/*.py files cleanly', () => {
    const pyFiles = fs.readdirSync(path.join(ROOT, 'ocr-model'))
      .filter((f) => f.endsWith('.py'))
      .map((f) => path.join(ROOT, 'ocr-model', f));
    assert.ok(pyFiles.length > 0);
    const res = spawnSync('python3', ['-m', 'py_compile', ...pyFiles], { encoding: 'utf8' });
    assert.equal(res.status, 0, `py_compile failed: ${res.stderr}`);
  });

  it('exercises ocr-model/server.py /health, /predict, 400/413 Content-Length, 503 concurrency cap, not-ready 503, and client disconnect', () => {
    const dir = tmpDir('irby-py-srv-');
    try {
      const testScript = path.join(dir, 'test_server.py');
      fs.writeFileSync(testScript, `
import http.client
import json
import os
import socket
import sys
import threading
import time
import types

# Inject mock model before importing server.py
mock_model = types.ModuleType("model")
mock_model.READER = object()
gate = threading.Event()
in_predict = threading.Event()
slow_mode = {"on": False}

def load():
    pass

def ready():
    if mock_model.READER is None:
        return False, "model not loaded"
    return True, "mock ready"

def predict(image_bytes):
    if slow_mode["on"]:
        in_predict.set()
        gate.wait(timeout=5)
    return {"fields": {"lastName": "Cruz"}, "bytes": len(image_bytes)}

mock_model.load = load
mock_model.ready = ready
mock_model.predict = predict
sys.modules["model"] = mock_model

sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'ocr-model'))})
import server

assert server.OcrHTTPServer.daemon_threads is True
assert server.OcrHTTPServer.allow_reuse_address is True

srv = server.OcrHTTPServer(("127.0.0.1", 0), server.Handler)
port = srv.server_address[1]
t = threading.Thread(target=srv.serve_forever, daemon=True)
t.start()

def req(method, path_str, body=None, headers=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request(method, path_str, body=body, headers=headers or {})
    resp = conn.getresponse()
    data = json.loads(resp.read().decode("utf-8"))
    conn.close()
    return resp.status, data

try:
    # 1. Starting health state
    server.LOADING = True
    server.READY_EVENT.clear()
    st, data = req("GET", "/health")
    assert st == 200 and data["ready"] is False and data["starting"] is True, (st, data)

    # 2. Ready health state
    server.LOADING = False
    server.READY_EVENT.set()
    st, data = req("GET", "/health")
    assert st == 200 and data["ready"] is True and data["starting"] is False, (st, data)

    # 3. Malformed / zero / oversized Content-Length
    s = socket.create_connection(("127.0.0.1", port), timeout=5)
    s.sendall(b"POST /predict HTTP/1.1\\r\\nHost: localhost\\r\\nContent-Length: notanumber\\r\\n\\r\\n")
    raw = s.recv(4096).decode("utf-8")
    s.close()
    assert "400" in raw.splitlines()[0], raw

    st, _ = req("POST", "/predict", body=b"", headers={"Content-Length": "0"})
    assert st == 400, st

    s = socket.create_connection(("127.0.0.1", port), timeout=5)
    s.sendall(f"POST /predict HTTP/1.1\\r\\nHost: localhost\\r\\nContent-Length: {server.MAX_BYTES + 1}\\r\\n\\r\\n".encode())
    raw = s.recv(4096).decode("utf-8")
    s.close()
    assert "413" in raw.splitlines()[0], raw

    # 4. Normal /predict
    st, data = req("POST", "/predict", body=b"fake-image-bytes", headers={"Content-Type": "image/png"})
    assert st == 200 and data["fields"]["lastName"] == "Cruz" and data["bytes"] == 16, (st, data)

    # 5. Concurrency cap (2 allowed, 3rd gets 503)
    slow_mode["on"] = True
    gate.clear()
    results = []
    def worker():
        results.append(req("POST", "/predict", body=b"img", headers={"Content-Type": "image/png"}))

    t1 = threading.Thread(target=worker)
    t2 = threading.Thread(target=worker)
    t1.start(); t2.start()
    time.sleep(0.15)
    st3, data3 = req("POST", "/predict", body=b"img", headers={"Content-Type": "image/png"})
    assert st3 == 503 and "busy" in data3["error"].lower(), (st3, data3)
    gate.set()
    t1.join(timeout=5); t2.join(timeout=5)
    assert all(r[0] == 200 for r in results), results

    # 6. Client disconnect mid-response (BrokenPipeError guard)
    gate.clear()
    s = socket.create_connection(("127.0.0.1", port), timeout=5)
    s.sendall(b"POST /predict HTTP/1.1\\r\\nHost: localhost\\r\\nContent-Length: 3\\r\\n\\r\\nabc")
    time.sleep(0.1)
    s.close()  # abort client before response is written
    gate.set()
    time.sleep(0.1)
    slow_mode["on"] = False
    # Server must still be responsive after BrokenPipeError
    st, data = req("GET", "/health")
    assert st == 200 and data["ready"] is True, (st, data)

    # 7. READER is None -> 503
    mock_model.READER = None
    st, data = req("POST", "/predict", body=b"img", headers={"Content-Type": "image/png"})
    assert st == 503, (st, data)
    print("PYTHON_SERVER_TESTS_OK")
finally:
    srv.shutdown()
    srv.server_close()
`);
      const res = spawnSync('python3', [testScript], { encoding: 'utf8', timeout: 15000 });
      assert.equal(res.status, 0, `python server test failed:\nstdout=${res.stdout}\nstderr=${res.stderr}`);
      assert.match(res.stdout, /PYTHON_SERVER_TESTS_OK/);
    } finally {
      rmDir(dir);
    }
  });
});
