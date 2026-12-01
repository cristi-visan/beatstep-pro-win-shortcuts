"""Action execution. The platform backend does the OS work; this module holds
the semantics (what a knob turn of +3 means for "scroll", etc.)."""

from __future__ import annotations

import logging
import sys

from .keys import KeyParseError, parse_combo

log = logging.getLogger(__name__)

BUTTON_ACTIONS = ("hotkey", "text", "launch", "open", "command")
ENCODER_ACTIONS = ("volume", "app_volume", "scroll", "hscroll", "zoom", "keys", "brightness")

MAX_TICKS = 20


class ActionError(Exception):
    pass


def get_backend():
    if sys.platform == "win32":
        from .platform_win import WindowsBackend
        return WindowsBackend()
    from .platform_stub import StubBackend
    return StubBackend()


def _int(v, default: int, lo: int, hi: int) -> int:
    try:
        return max(lo, min(hi, int(v)))
    except (TypeError, ValueError):
        return default


class Executor:
    def __init__(self, backend):
        self.backend = backend

    # ------------------------------------------------------------ buttons
    def run_button(self, action: dict) -> None:
        t = action.get("type")
        b = self.backend
        if t == "hotkey":
            try:
                chords = parse_combo(str(action.get("keys", "")))
            except KeyParseError as e:
                raise ActionError(str(e)) from e
            b.hotkey(chords)
        elif t == "text":
            text = str(action.get("text", ""))
            if text:
                b.type_text(text)
        elif t == "launch":
            target = str(action.get("target", "")).strip()
            if not target:
                raise ActionError("launch: no program set")
            b.launch(target, str(action.get("args", "")), str(action.get("cwd", "")))
        elif t == "open":
            target = str(action.get("target", "")).strip()
            if not target:
                raise ActionError("open: nothing to open")
            b.open(target)
        elif t == "command":
            cmd = str(action.get("command", "")).strip()
            if not cmd:
                raise ActionError("command: empty")
            b.command(cmd, bool(action.get("show_window", False)), str(action.get("cwd", "")))
        elif t in ENCODER_ACTIONS:
            # a button bound to a knob-style action: treat a press as one step "up"
            self.run_encoder(action, 1)
        else:
            raise ActionError(f"unknown action type: {t}")

    # ------------------------------------------------------------ encoders
    def run_encoder(self, action: dict, delta: int) -> None:
        if delta == 0:
            return
        t = action.get("type")
        b = self.backend
        ticks = max(-MAX_TICKS, min(MAX_TICKS, delta))
        n = abs(ticks)
        up = ticks > 0
        if t == "volume":
            chords = [[0xAF if up else 0xAE]]
            for _ in range(n):
                b.hotkey(chords)
        elif t == "app_volume":
            step = _int(action.get("step"), 2, 1, 20)
            app = str(action.get("app", "") or "focused").strip().lower()
            if app == "focused":
                app = b.foreground_exe() or ""
            if app:
                b.app_volume_delta(app, ticks * step / 100.0)
        elif t == "scroll":
            amount = _int(action.get("amount"), 1, 1, 10)
            b.scroll(-ticks * amount, 0)       # turn right = scroll down
        elif t == "hscroll":
            amount = _int(action.get("amount"), 1, 1, 10)
            b.scroll(0, ticks * amount)        # turn right = scroll right
        elif t == "zoom":
            b.zoom(ticks)                      # turn right = zoom in
        elif t == "keys":
            combo = action.get("right" if up else "left", "")
            if not combo:
                return
            try:
                chords = parse_combo(str(combo))
            except KeyParseError as e:
                raise ActionError(str(e)) from e
            for _ in range(n):
                b.hotkey(chords)
        elif t == "brightness":
            step = _int(action.get("step"), 2, 1, 20)
            b.brightness_delta(ticks * step)
        elif t in BUTTON_ACTIONS:
            # knob bound to a button action: fire once per turn burst, only clockwise
            if up:
                self.run_button(action)
        else:
            raise ActionError(f"unknown action type: {t}")
