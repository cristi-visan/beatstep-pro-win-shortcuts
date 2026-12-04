"""Local web server for the visual editor (127.0.0.1 only).

Security: binds to loopback, checks the Host header (blocks DNS rebinding) and
requires a custom header on writes (blocks cross-site form posts), because
actions can run commands on this PC.
"""

from __future__ import annotations

import json
import logging
import mimetypes
import queue
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from . import APP_NAME, __version__
from .controls import ENCODER_MODES, LAYOUT

log = logging.getLogger(__name__)


def web_root() -> Path:
    base = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent.parent))
    return base / "bridge" / "web"


class EventHub:
    def __init__(self):
        self._clients: list[queue.Queue] = []
        self._lock = threading.Lock()

    def subscribe(self) -> queue.Queue:
        q: queue.Queue = queue.Queue(maxsize=500)
        with self._lock:
            self._clients.append(q)
        return q

    @property
    def has_clients(self) -> bool:
        return bool(self._clients)

    def unsubscribe(self, q) -> None:
        with self._lock:
            if q in self._clients:
                self._clients.remove(q)

    def emit(self, kind: str, data: dict) -> None:
        payload = json.dumps({"kind": kind, **data})
        with self._lock:
            clients = list(self._clients)
        for q in clients:
            try:
                q.put_nowait(payload)
            except queue.Full:
                pass


class BridgeServer:
    def __init__(self, app, port: int):
        self.app = app
        self.port = port
        self.httpd: ThreadingHTTPServer | None = None

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}/"

    def start(self) -> None:
        handler = _make_handler(self.app, self.port)
        self.httpd = ThreadingHTTPServer(("127.0.0.1", self.port), handler)
        self.httpd.daemon_threads = True
        threading.Thread(target=self.httpd.serve_forever, name="http", daemon=True).start()
        log.info("editor at %s", self.url)

    def stop(self) -> None:
        if self.httpd:
            self.httpd.shutdown()
            self.httpd.server_close()


def _make_handler(app, port: int):
    allowed_hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
    root = web_root()

    class Handler(BaseHTTPRequestHandler):
        server_version = f"BeatStepBridge/{__version__}"

        def log_message(self, fmt, *args):  # quiet
            log.debug("http: " + fmt, *args)

        # ---------------------------------------------------- helpers
        def _host_ok(self) -> bool:
            return self.headers.get("Host", "") in allowed_hosts

        def _json(self, obj, status=200):
            body = json.dumps(obj).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _body(self):
            n = int(self.headers.get("Content-Length") or 0)
            if n > 2_000_000:
                raise ValueError("body too large")
            raw = self.rfile.read(n) if n else b"{}"
            return json.loads(raw or b"{}")

        def _state(self):
            e = app.engine
            return {
                "app": APP_NAME, "version": __version__, "platform": sys.platform,
                "config": app.store.get(), "layout": LAYOUT, "encoder_modes": ENCODER_MODES,
                "status": {"ports": e.ports, "paused": e.paused, "foreground": e.current_app,
                           "midi_error": app.midi.error if app.midi else None,
                           "autostart": app.autostart_enabled(),
                           "synth_active": app.synth_active(),
                           "config_path": str(app.store.path)},
                "recent_apps": list(e.recent_apps),
            }

        # ------------------------------------------------------- GET
        def do_GET(self):
            if not self._host_ok():
                return self._json({"error": "bad host"}, 403)
            path = self.path.split("?", 1)[0]
            if path == "/api/state":
                return self._json(self._state())
            if path == "/api/audio-apps":
                try:
                    apps = app.executor.backend.audio_apps()
                except Exception as ex:
                    apps, _ = [], ex
                return self._json({"apps": apps})
            if path == "/api/start-apps":
                try:
                    apps = app.executor.backend.start_apps(refresh="refresh=1" in self.path)
                except Exception as ex:
                    log.warning("start apps failed: %s", ex)
                    apps = []
                return self._json({"apps": apps})
            if path == "/api/events":
                return self._sse(app.hub)
            if path == "/api/midi-raw":
                return self._sse(app.raw_hub)
            if path == "/":
                path = "/index.html"
            f = (root / path.lstrip("/")).resolve()
            if root.resolve() not in f.parents or not f.is_file():
                return self._json({"error": "not found"}, 404)
            data = f.read_bytes()
            self.send_response(200)
            ctype = mimetypes.guess_type(f.name)[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype.endswith("javascript"):
                ctype += "; charset=utf-8"
            self.send_header("Content-Type", ctype)
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _sse(self, hub):
            q = hub.subscribe()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "keep-alive")
            self.end_headers()
            try:
                self.wfile.write(b"retry: 1500\n\n")
                self.wfile.flush()
                while not app.stopping:
                    try:
                        msg = q.get(timeout=15)
                        self.wfile.write(f"data: {msg}\n\n".encode())
                    except queue.Empty:
                        self.wfile.write(b": ping\n\n")
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                pass
            finally:
                hub.unsubscribe(q)

        # ------------------------------------------------------ POST/PUT
        def _write_guard(self) -> bool:
            if not self._host_ok() or self.headers.get("X-BSB") != "1":
                self._json({"error": "forbidden"}, 403)
                return False
            return True

        def do_PUT(self):
            if not self._write_guard():
                return
            if self.path == "/api/config":
                # The editor sends profiles + settings. Bindings are owned by the
                # server (learn mode / /api/binding) so a save can't undo a learn.
                try:
                    body = self._body()

                    def apply(cfg):
                        if isinstance(body.get("profiles"), list):
                            cfg["profiles"] = body["profiles"]
                        if isinstance(body.get("settings"), dict):
                            cfg["settings"].update(body["settings"])
                    cfg = app.store.update(apply)
                except (ValueError, json.JSONDecodeError) as ex:
                    return self._json({"error": str(ex)}, 400)
                app.on_settings_changed(cfg)
                return self._json({"ok": True, "config": cfg})
            if self.path == "/api/synth":
                try:
                    body = self._body()
                    if not isinstance(body, dict):
                        raise ValueError("expected an object")

                    def apply(cfg):
                        cfg["synth"] = body
                    app.store.update(apply)
                except (ValueError, json.JSONDecodeError) as ex:
                    return self._json({"error": str(ex)}, 400)
                return self._json({"ok": True})
            self._json({"error": "not found"}, 404)

        def do_POST(self):
            if not self._write_guard():
                return
            try:
                body = self._body()
            except (ValueError, json.JSONDecodeError) as ex:
                return self._json({"error": str(ex)}, 400)
            e = app.engine
            p = self.path
            try:
                if p == "/api/learn":
                    e.start_learn(str(body.get("slot")))
                elif p == "/api/learn/cancel":
                    e.cancel_learn()
                elif p == "/api/bind":
                    e.bind(str(body.get("slot")), str(body.get("midi") or ""))
                elif p == "/api/unbind":
                    e.unbind(str(body.get("slot")))
                elif p == "/api/binding":
                    slot = str(body.get("slot"))

                    def apply(cfg):
                        b = cfg["bindings"].get(slot)
                        if not b:
                            raise ValueError("control not learned yet")
                        for k in ("encoder_mode", "invert", "sensitivity"):
                            if k in body:
                                b[k] = body[k]
                    app.store.update(apply)
                elif p == "/api/test":
                    action = body.get("action") or {}
                    e.test_action(action, body.get("delta"))
                elif p == "/api/pause":
                    e.set_paused(bool(body.get("paused")))
                elif p == "/api/autostart":
                    app.set_autostart(bool(body.get("enabled")))
                elif p == "/api/synth/heartbeat":
                    app.synth_heartbeat()
                    return self._json({"ok": True})
                elif p == "/api/inject" and app.dev_mode:
                    app.on_midi([int(x) for x in body.get("data", [])], "virtual")
                else:
                    return self._json({"error": "not found"}, 404)
            except ValueError as ex:
                return self._json({"error": str(ex)}, 400)
            return self._json({"ok": True, "state": self._state()})

    return Handler
