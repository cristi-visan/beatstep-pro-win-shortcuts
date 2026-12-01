"""Non-Windows backend: records calls instead of touching the OS (tests, dev)."""

from __future__ import annotations

import logging

log = logging.getLogger(__name__)


class StubBackend:
    name = "stub"

    def __init__(self):
        self.calls: list[tuple] = []
        self.fake_foreground = "explorer.exe"

    def _rec(self, *call):
        self.calls.append(call)
        log.info("stub action: %r", call)

    def hotkey(self, chords):
        self._rec("hotkey", chords)

    def type_text(self, text):
        self._rec("type_text", text)

    def launch(self, target, args="", cwd=""):
        self._rec("launch", target, args, cwd)

    def open(self, target):
        self._rec("open", target)

    def command(self, cmd, show_window=False, cwd=""):
        self._rec("command", cmd, show_window, cwd)

    def scroll(self, dy, dx):
        self._rec("scroll", dy, dx)

    def zoom(self, ticks):
        self._rec("zoom", ticks)

    def app_volume_delta(self, exe, delta):
        self._rec("app_volume", exe, round(delta, 4))

    def brightness_delta(self, delta):
        self._rec("brightness", delta)

    def foreground_exe(self):
        return self.fake_foreground

    def audio_apps(self):
        return ["spotify.exe", "chrome.exe"]

    def close(self):
        pass
