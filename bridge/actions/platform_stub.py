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

    def start_apps(self, refresh=False):
        sample = [("Ableton Live 12 Trial", "{6D809377-6AF0-444B-8957-A3773F02200E}\\Ableton\\Live 12 Trial\\Program\\Ableton Live 12 Trial.exe"),
                  ("Calculator", "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"),
                  ("Google Chrome", "Chrome"),
                  ("Notepad", "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App"),
                  ("Slack", "com.squirrel.slack.slack"),
                  ("Spotify", "SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify"),
                  ("Visual Studio Code", "Microsoft.VisualStudioCode"),
                  ("WhatsApp", "5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App")]
        return [{"name": n, "target": "explorer.exe", "args": f"shell:AppsFolder\\{i}", "id": i} for n, i in sample]

    def close(self):
        pass
