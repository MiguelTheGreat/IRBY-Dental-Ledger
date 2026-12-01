"""
Tiny HTTP wrapper around model.py (standard library only - no Flask/FastAPI needed).

    python ocr-model/server.py                # listens on 127.0.0.1:8765
    python ocr-model/server.py --port 9000 --host 0.0.0.0

Then in the web app's .env:
    OCR_PROVIDER=http
    OCR_HTTP_URL=http://127.0.0.1:8765/predict

Endpoints
    GET  /health   -> {"ready": true|false, "starting": true|false, "detail": "..."}
    POST /predict  body = raw image bytes (Content-Type image/jpeg|png|webp)
                   -> JSON returned by model.predict()
"""
import argparse
import json
import os
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import model  # noqa: E402

MAX_BYTES = 15 * 1024 * 1024
SOCKET_TIMEOUT_SEC = 30
READY_WAIT_SEC = 60
READY_EVENT = threading.Event()
LOAD_LOCK = threading.Lock()
SCAN_SEM = threading.BoundedSemaphore(2)
LOADING = True


class OcrHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def _load_in_background():
    global LOADING
    try:
        model.load()
        ok, detail = model.ready()
        print(f"OCR model loaded ({'ready' if ok else 'NOT READY'}: {detail})", flush=True)
    except Exception:
        traceback.print_exc()
    finally:
        LOADING = False
        READY_EVENT.set()


class Handler(BaseHTTPRequestHandler):
    server_version = "IrbyOCR/2.0"

    def setup(self):
        super().setup()
        try:
            self.request.settimeout(SOCKET_TIMEOUT_SEC)
        except OSError:
            pass

    def _send(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass

    def do_GET(self):
        if self.path.rstrip("/") == "/health":
            if LOADING and not READY_EVENT.is_set():
                return self._send(200, {
                    "ready": False,
                    "starting": True,
                    "detail": "Loading RapidOCR + Keras document classifier…",
                })
            ok, detail = model.ready()
            return self._send(200, {"ready": ok, "starting": False, "detail": detail})
        self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.path.rstrip("/") != "/predict":
            return self._send(404, {"error": "not found"})
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            return self._send(400, {"error": "missing Content-Length header"})
        try:
            length = int(raw_len)
        except (TypeError, ValueError):
            return self._send(400, {"error": "invalid Content-Length header"})
        if length <= 0:
            return self._send(400, {"error": "Content-Length must be positive"})
        if length > MAX_BYTES:
            return self._send(413, {"error": "send one image up to 15 MB"})

        if not SCAN_SEM.acquire(blocking=False):
            return self._send(503, {"error": "OCR server busy, please retry in a moment"})

        try:
            try:
                image = self.rfile.read(length)
            except (TimeoutError, OSError):
                return self._send(408, {"error": "timed out reading image upload"})
            if not image:
                return self._send(400, {"error": "empty image body"})
            # If a scan arrives while weights are still warming up, wait for load() to finish
            if not READY_EVENT.wait(timeout=READY_WAIT_SEC):
                return self._send(503, {"error": "OCR model is still warming up, please retry"})
            is_ready, detail = model.ready()
            if not is_ready or getattr(model, "READER", True) is None:
                return self._send(503, {"error": detail or "OCR model not ready"})
            started = time.time()
            try:
                result = model.predict(image)
            except Exception as exc:  # report model errors to the web app
                traceback.print_exc()
                return self._send(500, {"error": str(exc)})
            if not isinstance(result, dict):
                result = {"text": str(result)}
            result.setdefault("tookMs", int((time.time() - started) * 1000))
            self._send(200, result)
        finally:
            SCAN_SEM.release()

    def log_message(self, fmt, *args):  # keep image contents out of logs
        try:
            sys.stderr.write("[ocr] %s %s\n" % (self.command, self.path))
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8765)
    args = ap.parse_args()
    server = OcrHTTPServer((args.host, args.port), Handler)
    print(f"OCR model server on http://{args.host}:{args.port}  (loading model in background...)", flush=True)
    threading.Thread(target=_load_in_background, daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
