"""Wires config, MIDI, engine, web editor and tray icon together."""

from __future__ import annotations

import argparse
import json
import logging
import logging.handlers
import os
import sys
import threading
import time
import urllib.request
import webbrowser

from . import APP_NAME, __version__
from .actions import Executor, get_backend
from .config import ConfigStore, config_dir
from .engine import Engine
from .midi import MidiListener
from .server import BridgeServer, EventHub

log = logging.getLogger("bridge")

RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
RUN_NAME = "BeatStepBridge"


def setup_logging(verbose: bool = False) -> None:
    d = config_dir()
    d.mkdir(parents=True, exist_ok=True)
    handlers: list[logging.Handler] = [
        logging.handlers.RotatingFileHandler(d / "bridge.log", maxBytes=512_000, backupCount=2,
                                             encoding="utf-8")]
    if sys.stderr is not None:  # None in the windowed .exe
        handlers.append(logging.StreamHandler())
    logging.basicConfig(level=logging.DEBUG if verbose else logging.INFO, handlers=handlers,
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")


def _launch_command() -> str:
    if getattr(sys, "frozen", False):
        return f'"{sys.executable}"'
    pyw = os.path.join(os.path.dirname(sys.executable), "pythonw.exe")
    exe = pyw if os.path.exists(pyw) else sys.executable
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    return f'"{exe}" "{os.path.join(root, "BeatStepBridge.pyw")}"'


class BridgeApp:
    def __init__(self, dev_mode: bool = False, use_tray: bool = True, use_midi: bool = True):
        self.dev_mode = dev_mode
        self.use_tray = use_tray
        self.stopping = False
        self.store = ConfigStore()
        self.hub = EventHub()
        self.raw_hub = EventHub()          # raw MIDI for the Synth screen (fallback path)
        self.synth_until = 0.0
        self.executor = Executor(get_backend())
        self.engine = Engine(self.store, self.executor, emit=self.hub.emit)
        settings = self.store.get()["settings"]
        self.engine.suppressed = self.synth_active
        self.midi = MidiListener(self.on_midi, self.engine.set_ports,
                                 match=settings["device_match"]) if use_midi else None
        self.server = BridgeServer(self, settings["port"])
        self.tray = None

    # --------------------------------------------------------------- synth
    def on_midi(self, msg, port: str = "") -> None:
        if self.raw_hub.has_clients:
            self.raw_hub.emit("raw", {"d": list(msg)})
        self.engine.handle_raw(msg, port)

    def synth_active(self) -> bool:
        return time.monotonic() < self.synth_until

    def synth_heartbeat(self) -> None:
        was = self.synth_active()
        self.synth_until = time.monotonic() + 6.0
        if not was:
            self.hub.emit("synth", {"active": True})

    def _synth_watch(self) -> None:
        last = False
        while not self.stopping:
            now = self.synth_active()
            if last and not now:
                self.hub.emit("synth", {"active": False})
            last = now
            time.sleep(1.0)

    # ------------------------------------------------------------ settings
    def on_settings_changed(self, cfg: dict) -> None:
        if self.midi:
            self.midi.set_match(cfg["settings"]["device_match"])

    def autostart_enabled(self) -> bool:
        if sys.platform != "win32":
            return False
        import winreg
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as k:
                winreg.QueryValueEx(k, RUN_NAME)
                return True
        except OSError:
            return False

    def set_autostart(self, enabled: bool) -> None:
        if sys.platform != "win32":
            raise ValueError("Start with Windows is only available on Windows")
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE) as k:
            if enabled:
                winreg.SetValueEx(k, RUN_NAME, 0, winreg.REG_SZ, _launch_command() + " --background")
            else:
                try:
                    winreg.DeleteValue(k, RUN_NAME)
                except FileNotFoundError:
                    pass
        self.hub.emit("autostart", {"enabled": self.autostart_enabled()})
        if self.tray:
            self.tray.update_menu()

    # ----------------------------------------------------------------- run
    def open_editor(self) -> None:
        webbrowser.open(self.server.url)

    def toggle_pause(self) -> None:
        self.engine.set_paused(not self.engine.paused)
        if self.tray:
            from .icon import make_icon
            self.tray.icon = make_icon(64, paused=self.engine.paused)
            self.tray.update_menu()

    def start(self) -> None:
        self.server.start()
        if self.midi:
            self.midi.start()
        self.engine.start_foreground_tracker()
        # warm the Start menu app list (PowerShell takes a few seconds the first time)
        threading.Thread(target=self._warm_start_apps, daemon=True).start()
        threading.Thread(target=self._synth_watch, daemon=True).start()

    def _warm_start_apps(self) -> None:
        try:
            self.executor.backend.start_apps()
        except Exception as e:
            log.warning("could not list Start menu apps: %s", e)

    def quit(self) -> None:
        self.stopping = True
        self.engine.stop()
        if self.midi:
            self.midi.stop()
        self.server.stop()
        if self.tray:
            self.tray.stop()

    def run(self, open_editor: bool) -> None:
        self.start()
        if open_editor:
            threading.Timer(0.6, self.open_editor).start()
        if self.use_tray:
            self._run_tray()
        else:
            try:
                while not self.stopping:
                    time.sleep(0.5)
            except KeyboardInterrupt:
                pass
            self.quit()

    def _run_tray(self) -> None:
        import pystray
        from .icon import make_icon

        item = pystray.MenuItem
        menu = pystray.Menu(
            item("Open editor", lambda: self.open_editor(), default=True),
            item("Pause shortcuts", lambda: self.toggle_pause(), checked=lambda _: self.engine.paused),
            item("Start with Windows", lambda: self.set_autostart(not self.autostart_enabled()),
                 checked=lambda _: self.autostart_enabled(), visible=sys.platform == "win32"),
            pystray.Menu.SEPARATOR,
            item(f"{APP_NAME} {__version__}", None, enabled=False),
            item("Quit", lambda: self.quit()),
        )
        self.tray = pystray.Icon("beatstep-bridge", make_icon(64), APP_NAME, menu)
        self.tray.run()


# ------------------------------------------------------------------ helpers
def _already_running(port: int) -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/state", timeout=1.5) as r:
            return json.load(r).get("app") == APP_NAME
    except Exception:
        return False


def _single_instance_mutex():
    if sys.platform != "win32":
        return True
    import ctypes
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    handle = kernel32.CreateMutexW(None, False, "Local\\BeatStepBridgeSingleInstance")
    if ctypes.get_last_error() == 183:  # ERROR_ALREADY_EXISTS
        return None
    return handle


def selftest(out_path: str | None) -> int:
    """Used by CI on the built .exe: import and touch every subsystem."""
    report: dict = {"version": __version__, "platform": sys.platform}
    try:
        import rtmidi
        mi = rtmidi.MidiIn()
        report["midi_ports"] = mi.get_ports()
        mi.delete()
        if sys.platform == "win32":
            from pycaw.pycaw import AudioUtilities  # noqa: F401  (packaging check)
            from .actions import platform_win
            import ctypes
            report["input_size"] = ctypes.sizeof(platform_win.INPUT)
        backend = get_backend()
        report["backend"] = backend.name
        report["foreground"] = backend.foreground_exe()
        report["audio_apps"] = backend.audio_apps()
        start_apps = backend.start_apps()
        report["start_apps_count"] = len(start_apps)
        report["start_apps_sample"] = start_apps[:3]
        from .actions.keys import parse_combo
        report["parse"] = parse_combo("ctrl+shift+m")
        import pystray  # noqa: F401
        from .icon import make_icon
        make_icon(32)
        from .server import web_root
        report["web_ok"] = (web_root() / "index.html").is_file()
        ok = report["web_ok"]
    except Exception as e:  # pragma: no cover
        report["error"] = repr(e)
        ok = False
    report["ok"] = ok
    text = json.dumps(report, indent=2)
    if out_path:
        with open(out_path, "w", encoding="utf-8") as f:
            f.write(text)
    elif sys.stdout:
        print(text)
    return 0 if ok else 1


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="BeatStepBridge")
    ap.add_argument("--background", action="store_true", help="don't open the editor on start")
    ap.add_argument("--no-tray", action="store_true")
    ap.add_argument("--no-midi", action="store_true")
    ap.add_argument("--dev", action="store_true", help="enable /api/inject for simulated MIDI")
    ap.add_argument("--verbose", action="store_true")
    ap.add_argument("--selftest", nargs="?", const="", default=None)
    args = ap.parse_args(argv)

    if args.selftest is not None:
        return selftest(args.selftest or None)

    setup_logging(args.verbose)
    port = ConfigStore().get()["settings"]["port"]
    mutex = _single_instance_mutex()
    if mutex is None or _already_running(port):
        log.info("already running; opening the editor")
        webbrowser.open(f"http://127.0.0.1:{port}/")
        return 0

    app = BridgeApp(dev_mode=args.dev, use_tray=not args.no_tray, use_midi=not args.no_midi)
    open_editor = not args.background and app.store.get()["settings"]["open_editor_on_start"]
    log.info("%s %s starting (config: %s)", APP_NAME, __version__, app.store.path)
    try:
        app.run(open_editor=open_editor)
    except OSError as e:
        log.error("could not start: %s", e)
        if sys.platform == "win32":
            import ctypes
            ctypes.windll.user32.MessageBoxW(None, f"{APP_NAME} could not start:\n\n{e}", APP_NAME, 0x10)
        return 1
    return 0
