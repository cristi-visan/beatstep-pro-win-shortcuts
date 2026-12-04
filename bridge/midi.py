"""MIDI input: open every port whose name matches the device, reconnect on replug."""

from __future__ import annotations

import logging
import threading
import time

log = logging.getLogger(__name__)


class MidiListener:
    def __init__(self, on_message, on_ports, match: str = "beatstep", poll: float = 2.0):
        self.on_message = on_message
        self.on_ports = on_ports
        self.match = match.lower()
        self.poll = poll
        self._open: dict[str, object] = {}
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.error: str | None = None

    def set_match(self, match: str) -> None:
        match = (match or "beatstep").lower()
        if match != self.match:
            self.match = match
            self._close_all()

    def start(self) -> None:
        self._thread = threading.Thread(target=self._loop, name="midi", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._close_all()

    @property
    def ports(self) -> list[str]:
        return sorted(self._open)

    def available_ports(self) -> list[str]:
        try:
            import rtmidi
            probe = rtmidi.MidiIn()
            try:
                return list(probe.get_ports())
            finally:
                probe.delete()
        except Exception as e:
            self.error = f"MIDI unavailable: {e}"
            return []

    def _close_all(self) -> None:
        for name, mi in list(self._open.items()):
            try:
                mi.close_port()
                mi.delete()
            except Exception:
                pass
            self._open.pop(name, None)
        self.on_ports(self.ports)

    def _scan(self) -> None:
        import rtmidi
        names = self.available_ports()
        wanted = {n for n in names if self.match in n.lower()}
        changed = False
        for name in list(self._open):
            if name not in wanted:
                log.info("MIDI port gone: %s", name)
                try:
                    self._open[name].close_port()
                    self._open[name].delete()
                except Exception:
                    pass
                del self._open[name]
                changed = True
        for name in wanted - set(self._open):
            try:
                mi = rtmidi.MidiIn()
                mi.ignore_types(sysex=False, timing=False, active_sense=True)  # clock is relayed to the synth
                mi.open_port(names.index(name))
                mi.set_callback(self._make_cb(name))
                self._open[name] = mi
                log.info("MIDI port opened: %s", name)
                changed = True
            except Exception as e:
                log.warning("could not open %s: %s", name, e)
                self.error = f"Could not open {name}: {e}"
        if changed:
            self.error = None if self._open else self.error
            self.on_ports(self.ports)

    def _make_cb(self, name):
        def cb(event, _data=None):
            msg, _dt = event
            try:
                self.on_message(msg, name)
            except Exception:
                log.exception("error handling MIDI message")
        return cb

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                self._scan()
            except Exception as e:
                self.error = str(e)
                log.warning("MIDI scan failed: %s", e)
            self._stop.wait(self.poll)
