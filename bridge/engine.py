"""The engine: MIDI event -> slot -> profile -> action, plus learn mode."""

from __future__ import annotations

import logging
import threading
import time
from collections import deque

from .actions import Executor
from .config import ConfigStore
from .controls import (SLOTS, describe_identity, encoder_delta, guess_encoder_mode,
                       is_encoder_slot, parse_message)

log = logging.getLogger(__name__)

LEARN_TIMEOUT = 20.0
KNOB_LEARN_WINDOW = 1.5
OWN_PROCESSES = {"beatstepbridge.exe", "python.exe", "pythonw.exe", ""}


class Engine:
    def __init__(self, store: ConfigStore, executor: Executor, foreground=None, emit=None):
        self.store = store
        self.executor = executor
        self.foreground = foreground or executor.backend.foreground_exe
        self.emit = emit or (lambda kind, data: None)
        self.paused = False
        self.suppressed = lambda: False   # True while the Synth screen is open
        self.ports: list[str] = []
        self.recent_apps: deque[str] = deque(maxlen=15)
        self.current_app = ""

        self._lock = threading.RLock()
        self._cfg = store.get()
        self._index: dict[str, str] = {}
        self._abs_last: dict[str, int] = {}
        self._learn: dict | None = None
        self._rebuild()
        store.on_change(self._on_config)

        self._jobs: deque = deque()
        self._jobs_cv = threading.Condition()
        self._stop = False
        threading.Thread(target=self._worker, name="actions", daemon=True).start()

    # ------------------------------------------------------------- config
    def _on_config(self, cfg: dict) -> None:
        with self._lock:
            self._cfg = cfg
            self._rebuild()

    def _rebuild(self) -> None:
        self._index = {b["midi"]: slot for slot, b in self._cfg.get("bindings", {}).items()}

    def set_paused(self, paused: bool) -> None:
        self.paused = bool(paused)
        self.emit("paused", {"paused": self.paused})

    def set_ports(self, ports: list[str]) -> None:
        self.ports = list(ports)
        self.emit("ports", {"ports": self.ports})

    # --------------------------------------------------------------- MIDI
    def handle_raw(self, data, port: str = "") -> None:
        ev = parse_message(data)
        if ev is None:
            return
        with self._lock:
            if self._learn is not None:
                self._handle_learn(ev)
                return
            slot = self._index.get(ev.identity)
            binding = self._cfg["bindings"].get(slot) if slot else None

            self.emit("midi", {"identity": ev.identity, "label": describe_identity(ev.identity),
                               "value": ev.value, "press": ev.press, "slot": slot, "port": port})
            if self.paused or not slot or self.suppressed():
                return

            if is_encoder_slot(slot) and ev.kind == "cc":
                mode = binding.get("encoder_mode", "absolute")
                last = self._abs_last.get(ev.identity)
                self._abs_last[ev.identity] = ev.value
                delta = encoder_delta(mode, ev.value, last)
                if binding.get("invert"):
                    delta = -delta
                delta *= int(binding.get("sensitivity", 1) or 1)
                if delta:
                    self._enqueue(slot, delta)
            elif ev.press:
                self._enqueue(slot, None if not is_encoder_slot(slot) else 1)

    # -------------------------------------------------------------- learn
    def start_learn(self, slot: str) -> None:
        if slot not in SLOTS:
            raise ValueError(f"unknown slot {slot}")
        with self._lock:
            token = object()
            self._learn = {"slot": slot, "identity": None, "values": [], "token": token}
        self.emit("learn", {"slot": slot, "state": "waiting"})

        def timeout():
            with self._lock:
                if self._learn and self._learn["token"] is token and self._learn["identity"] is None:
                    self._learn = None
                    self.emit("learn", {"slot": slot, "state": "timeout"})
        t = threading.Timer(LEARN_TIMEOUT, timeout)
        t.daemon = True
        t.start()

    def cancel_learn(self) -> None:
        with self._lock:
            if self._learn:
                slot = self._learn["slot"]
                self._learn = None
                self.emit("learn", {"slot": slot, "state": "cancelled"})

    def _handle_learn(self, ev) -> None:
        L = self._learn
        if L["identity"] is None:
            if not (ev.press or ev.kind == "cc"):
                return  # ignore note-offs while waiting
            L["identity"] = ev.identity
            if ev.kind == "cc":
                L["values"].append(ev.value)
            self.emit("midi", {"identity": ev.identity, "label": describe_identity(ev.identity),
                               "value": ev.value, "press": ev.press, "slot": L["slot"], "learning": True})
            if is_encoder_slot(L["slot"]) and ev.kind == "cc":
                self.emit("learn", {"slot": L["slot"], "state": "keep_turning",
                                    "midi": ev.identity, "label": describe_identity(ev.identity)})
                token = L["token"]
                t = threading.Timer(KNOB_LEARN_WINDOW, lambda: self._finish_learn(token))
                t.daemon = True
                t.start()
            else:
                # finish off-thread: never take the config lock while holding ours
                threading.Thread(target=self._finish_learn, args=(L["token"],), daemon=True).start()
        elif ev.identity == L["identity"] and ev.kind == "cc":
            L["values"].append(ev.value)

    def _finish_learn(self, token) -> None:
        with self._lock:
            L = self._learn
            if not L or L["token"] is not token or not L["identity"]:
                return
            self._learn = None
            # map it right away so messages arriving before the save are recognised
            self._index = {k: v for k, v in self._index.items() if v != L["slot"]}
            self._index[L["identity"]] = L["slot"]
        slot, identity = L["slot"], L["identity"]
        mode = guess_encoder_mode(L["values"]) if is_encoder_slot(slot) else "absolute"
        self.bind(slot, identity, mode)
        self.emit("learn", {"slot": slot, "state": "done", "midi": identity,
                            "label": describe_identity(identity), "encoder_mode": mode,
                            "values": L["values"][-12:]})

    def bind(self, slot: str, identity: str, mode: str = "absolute") -> None:
        if slot not in SLOTS or not identity:
            raise ValueError("bad slot or MIDI identity")

        def apply(cfg):
            bindings = cfg["bindings"]
            for other in [s for s, b in bindings.items() if b.get("midi") == identity and s != slot]:
                del bindings[other]
            old = bindings.get(slot, {})
            bindings[slot] = {"midi": identity, "encoder_mode": mode,
                              "invert": False, "sensitivity": old.get("sensitivity", 1)}
        self.store.update(apply)
        self._abs_last.pop(identity, None)

    def unbind(self, slot: str) -> None:
        def apply(cfg):
            cfg["bindings"].pop(slot, None)
        self.store.update(apply)

    # ----------------------------------------------------------- resolve
    def resolve(self, slot: str, app: str | None = None):
        """Return (action, profile_name) for a slot given the focused app."""
        cfg = self._cfg
        profiles = cfg["profiles"]
        default = profiles[0]
        app = (app if app is not None else self.foreground() or "").lower()
        prof = next((p for p in profiles[1:] if app and app in p["apps"]), None)
        if prof:
            action = prof["actions"].get(slot)
            if action:
                return action, prof["name"]
            if not prof.get("inherit", True):
                return None, prof["name"]
        return default["actions"].get(slot), default["name"]

    # ------------------------------------------------------------ worker
    def _enqueue(self, slot: str, delta) -> None:
        with self._jobs_cv:
            # merge consecutive knob ticks so a fast turn doesn't lag behind
            if delta is not None and self._jobs and self._jobs[-1][0] == slot and self._jobs[-1][1] is not None:
                s, d = self._jobs.pop()
                delta += d
            self._jobs.append((slot, delta))
            self._jobs_cv.notify()

    def _worker(self) -> None:
        while not self._stop:
            with self._jobs_cv:
                while not self._jobs and not self._stop:
                    self._jobs_cv.wait(timeout=1.0)
                if self._stop:
                    return
                slot, delta = self._jobs.popleft()
            self._run(slot, delta)

    def _run(self, slot: str, delta) -> None:
        try:
            action, profile = self.resolve(slot)
        except Exception as e:  # pragma: no cover
            log.exception("resolve failed")
            self.emit("error", {"slot": slot, "message": str(e)})
            return
        if not action:
            return
        try:
            if delta is None:
                self.executor.run_button(action)
            else:
                self.executor.run_encoder(action, delta)
            self.emit("fired", {"slot": slot, "profile": profile, "type": action.get("type"),
                                "delta": delta})
        except Exception as e:
            log.warning("action failed on %s: %s", slot, e)
            self.emit("error", {"slot": slot, "profile": profile, "message": str(e)})

    def test_action(self, action: dict, delta=None) -> None:
        """Run an action from the editor's Test button (on the worker thread)."""
        def job():
            try:
                if delta is None:
                    self.executor.run_button(action)
                else:
                    self.executor.run_encoder(action, int(delta))
                self.emit("fired", {"slot": None, "profile": "test", "type": action.get("type")})
            except Exception as e:
                self.emit("error", {"slot": None, "message": str(e)})
        threading.Thread(target=job, daemon=True).start()

    # ------------------------------------------------- foreground tracker
    def start_foreground_tracker(self, interval: float = 0.5) -> None:
        def loop():
            while not self._stop:
                try:
                    app = (self.foreground() or "").lower()
                except Exception:
                    app = ""
                if app != self.current_app:
                    self.current_app = app
                    if app not in OWN_PROCESSES:
                        if app in self.recent_apps:
                            self.recent_apps.remove(app)
                        self.recent_apps.appendleft(app)
                    self.emit("foreground", {"app": app})
                time.sleep(interval)
        threading.Thread(target=loop, name="foreground", daemon=True).start()

    def stop(self) -> None:
        self._stop = True
        with self._jobs_cv:
            self._jobs_cv.notify_all()
