"""Config storage: %APPDATA%/BeatStepBridge/config.json (atomic writes)."""

from __future__ import annotations

import copy
import json
import os
import threading
from pathlib import Path

from .controls import ENCODER_MODES, SLOTS

CONFIG_VERSION = 1


def config_dir() -> Path:
    override = os.environ.get("BSB_CONFIG_DIR")
    if override:
        return Path(override)
    appdata = os.environ.get("APPDATA")
    if appdata:
        return Path(appdata) / "BeatStepBridge"
    return Path.home() / ".beatstep-bridge"


def default_config() -> dict:
    return {
        "version": CONFIG_VERSION,
        "settings": {
            "device_match": "beatstep",
            "port": 8765,
            "open_editor_on_start": True,
        },
        # slot id -> {"midi": identity, "encoder_mode": str, "invert": bool, "sensitivity": int}
        "bindings": {},
        "profiles": [
            {"id": "default", "name": "Default", "apps": [], "inherit": True, "actions": {}},
        ],
    }


def _clean_action(action) -> dict | None:
    if not isinstance(action, dict) or not isinstance(action.get("type"), str):
        return None
    if action["type"] in ("", "none"):
        return None
    # keep only JSON-scalar fields; actions are small flat dicts
    out = {}
    for k, v in action.items():
        if isinstance(k, str) and isinstance(v, (str, int, float, bool)) and len(str(v)) < 4000:
            out[k] = v
    return out


def normalize(cfg: dict) -> dict:
    """Validate/repair a config coming from disk or from the editor."""
    base = default_config()
    if not isinstance(cfg, dict):
        return base
    out = copy.deepcopy(base)

    settings = cfg.get("settings") or {}
    if isinstance(settings, dict):
        if isinstance(settings.get("device_match"), str) and settings["device_match"].strip():
            out["settings"]["device_match"] = settings["device_match"].strip()
        try:
            port = int(settings.get("port", out["settings"]["port"]))
            if 1024 <= port <= 65535:
                out["settings"]["port"] = port
        except (TypeError, ValueError):
            pass
        if "open_editor_on_start" in settings:
            out["settings"]["open_editor_on_start"] = bool(settings["open_editor_on_start"])

    seen_midi: set[str] = set()
    for slot_id, b in (cfg.get("bindings") or {}).items():
        if slot_id not in SLOTS or not isinstance(b, dict):
            continue
        midi = b.get("midi")
        if not isinstance(midi, str) or not midi or midi in seen_midi:
            continue
        seen_midi.add(midi)
        mode = b.get("encoder_mode", "absolute")
        try:
            sens = max(1, min(10, int(b.get("sensitivity", 1))))
        except (TypeError, ValueError):
            sens = 1
        out["bindings"][slot_id] = {
            "midi": midi,
            "encoder_mode": mode if mode in ENCODER_MODES else "absolute",
            "invert": bool(b.get("invert", False)),
            "sensitivity": sens,
        }

    profiles = []
    ids = set()
    for p in cfg.get("profiles") or []:
        if not isinstance(p, dict):
            continue
        pid = str(p.get("id") or "").strip()
        if not pid or pid in ids:
            continue
        ids.add(pid)
        actions = {}
        for slot_id, a in (p.get("actions") or {}).items():
            if slot_id in SLOTS:
                ca = _clean_action(a)
                if ca:
                    actions[slot_id] = ca
        apps = [str(x).strip().lower() for x in (p.get("apps") or []) if str(x).strip()]
        profiles.append({
            "id": pid,
            "name": str(p.get("name") or pid)[:60],
            "apps": [] if pid == "default" else apps,
            "inherit": bool(p.get("inherit", True)),
            "actions": actions,
        })
    if "default" not in ids:
        profiles.insert(0, copy.deepcopy(base["profiles"][0]))
    else:  # keep Default first
        profiles.sort(key=lambda p: p["id"] != "default")
    out["profiles"] = profiles

    synth = cfg.get("synth")
    if isinstance(synth, dict):
        try:
            if len(json.dumps(synth)) < 50_000:
                out["synth"] = synth
        except (TypeError, ValueError):
            pass
    return out


class ConfigStore:
    def __init__(self, path: Path | None = None):
        self.path = path or (config_dir() / "config.json")
        self._lock = threading.RLock()
        self._cfg = self._load()
        self._listeners = []

    def _load(self) -> dict:
        try:
            with open(self.path, "r", encoding="utf-8") as f:
                return normalize(json.load(f))
        except FileNotFoundError:
            return default_config()
        except (OSError, json.JSONDecodeError):
            # keep the broken file for the user, start fresh
            try:
                self.path.replace(self.path.with_suffix(".broken.json"))
            except OSError:
                pass
            return default_config()

    def get(self) -> dict:
        with self._lock:
            return copy.deepcopy(self._cfg)

    def on_change(self, fn) -> None:
        self._listeners.append(fn)

    def replace(self, cfg: dict) -> dict:
        with self._lock:
            self._cfg = normalize(cfg)
            self._save()
            snapshot = copy.deepcopy(self._cfg)
        for fn in self._listeners:
            fn(snapshot)
        return snapshot

    def update(self, fn) -> dict:
        """Apply fn(cfg_copy) -> None and save."""
        with self._lock:
            cfg = copy.deepcopy(self._cfg)
            fn(cfg)
            return self.replace(cfg)

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(self._cfg, f, indent=2, ensure_ascii=False)
        os.replace(tmp, self.path)
