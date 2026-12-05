import json
import sys
import time
import urllib.error
import urllib.request

import pytest

from bridge.app import BridgeApp


@pytest.fixture
def app(tmp_path, monkeypatch):
    monkeypatch.setenv("BSB_CONFIG_DIR", str(tmp_path))
    a = BridgeApp(dev_mode=True, use_tray=False, use_midi=False)
    a.server.port = 18765 + (hash(str(tmp_path)) % 1000)
    a.server.start()
    yield a
    a.quit()


def req(app, path, method="GET", body=None, headers=None, timeout=3):
    h = {"Content-Type": "application/json", "X-BSB": "1"}
    h.update(headers or {})
    r = urllib.request.Request(f"http://127.0.0.1:{app.server.port}{path}", method=method, headers=h,
                               data=None if body is None else json.dumps(body).encode())
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            return resp.status, json.load(resp)
    except urllib.error.HTTPError as e:
        return e.code, json.load(e)


def test_state_and_static(app):
    status, st = req(app, "/api/state")
    assert status == 200 and st["app"] == "BeatStep Bridge"
    with urllib.request.urlopen(f"http://127.0.0.1:{app.server.port}/") as r:
        assert b"BeatStep Bridge" in r.read()


def test_write_needs_custom_header(app):
    status, _ = req(app, "/api/pause", "POST", {"paused": True}, headers={"X-BSB": "0"})
    assert status == 403
    assert not app.engine.paused


def test_bad_host_rejected(app):
    status, _ = req(app, "/api/state", headers={"Host": "attacker.example"})
    assert status == 403


def test_put_config_keeps_bindings(app):
    app.engine.bind("p1", "note:10:36")
    status, r = req(app, "/api/config", "PUT", {
        "profiles": [{"id": "default", "name": "Default", "actions": {"p1": {"type": "hotkey", "keys": "f5"}}}],
        "settings": {"device_match": "beatstep"},
        "bindings": {},   # ignored on purpose
    })
    assert status == 200
    cfg = app.store.get()
    assert cfg["bindings"]["p1"]["midi"] == "note:10:36"
    assert cfg["profiles"][0]["actions"]["p1"]["keys"] == "f5"


def test_inject_and_learn(app):
    req(app, "/api/learn", "POST", {"slot": "p5"})
    req(app, "/api/inject", "POST", {"data": [0x99, 40, 100]})
    for _ in range(50):
        if "p5" in app.store.get()["bindings"]:
            break
        time.sleep(0.02)
    assert app.store.get()["bindings"]["p5"]["midi"] == "note:10:40"


def test_start_apps(app):
    status, r = req(app, "/api/start-apps", timeout=60)  # PowerShell cold start on CI
    assert status == 200 and isinstance(r["apps"], list)
    if r["apps"]:
        a = r["apps"][0]
        assert a["name"] and a["target"]


def test_path_traversal_blocked(app):
    status, _ = req(app, "/../config.py")
    assert status == 404


@pytest.mark.skipif(sys.platform != "win32", reason="Windows only")
def test_windows_structs():
    import ctypes
    from bridge.actions import platform_win
    assert ctypes.sizeof(platform_win.INPUT) == (40 if ctypes.sizeof(ctypes.c_void_p) == 8 else 28)
    assert isinstance(platform_win.WindowsBackend().foreground_exe(), str)


def test_synth_mode_pauses_shortcuts_and_saves_state(app):
    status, _ = req(app, "/api/synth", "PUT", {"bass": {"preset": "acid", "tone": 0.4}})
    assert status == 200
    assert app.store.get()["synth"]["bass"]["preset"] == "acid"
    assert not app.synth_active()
    req(app, "/api/synth/heartbeat", "POST", {})
    assert app.synth_active() and app.engine.suppressed()
    _, st = req(app, "/api/state")
    assert st["status"]["synth_active"] is True


def test_synth_page_served(app):
    for f in ("synth.html", "synth.js", "synth-engine.js", "synth.css", "visualizer.js"):
        with urllib.request.urlopen(f"http://127.0.0.1:{app.server.port}/{f}") as r:
            assert r.status == 200 and len(r.read()) > 500
