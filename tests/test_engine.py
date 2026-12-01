import time

import pytest

from bridge.actions import Executor
from bridge.actions.keys import parse_combo, KeyParseError
from bridge.actions.platform_stub import StubBackend
from bridge.config import ConfigStore, normalize
from bridge.controls import encoder_delta, guess_encoder_mode, parse_message
from bridge.engine import Engine


def wait_for(pred, timeout=3.0):
    end = time.time() + timeout
    while time.time() < end:
        if pred():
            return True
        time.sleep(0.02)
    return False


@pytest.fixture
def setup(tmp_path):
    store = ConfigStore(tmp_path / "config.json")
    backend = StubBackend()
    events = []
    engine = Engine(store, Executor(backend), emit=lambda k, d: events.append((k, d)))
    yield store, backend, engine, events
    engine.stop()


# ------------------------------------------------------------------ parsing
def test_parse_messages():
    assert parse_message([0x99, 36, 100]).identity == "note:10:36"
    assert parse_message([0x99, 36, 100]).press
    assert not parse_message([0x99, 36, 0]).press
    assert not parse_message([0x89, 36, 0]).press
    assert parse_message([0xB0, 20, 65]).identity == "cc:1:20"
    assert parse_message([0xC2, 5]).identity == "pc:3:5"
    assert parse_message([0xF0, 0x7F, 0x7F, 0x06, 0x02, 0xF7]).identity == "mmc:play"
    assert parse_message([0xA9, 36, 50]) is None       # pad pressure ignored
    assert parse_message([0xD9, 50]) is None
    assert parse_message([0xF8]) is None                # clock ignored


def test_encoder_modes():
    assert encoder_delta("relative_64", 66, None) == 2
    assert encoder_delta("relative_64", 61, None) == -3
    assert encoder_delta("relative_2c", 1, None) == 1
    assert encoder_delta("relative_2c", 127, None) == -1
    assert encoder_delta("relative_sb", 1, None) == 1
    assert encoder_delta("relative_sb", 65, None) == -1
    assert encoder_delta("absolute", 70, None) == 0
    assert encoder_delta("absolute", 73, 70) == 3


def test_guess_mode():
    assert guess_encoder_mode([65, 65, 66, 65, 63, 63]) == "relative_64"
    assert guess_encoder_mode([1, 1, 2, 127, 127]) == "relative_2c"
    assert guess_encoder_mode([1, 1, 65, 65]) == "relative_sb"
    assert guess_encoder_mode([40, 41, 42, 43, 44]) == "absolute"
    assert guess_encoder_mode([64, 63, 62, 61]) == "absolute"


def test_parse_combo():
    assert parse_combo("ctrl+shift+m") == [[0x11, 0x10, 0x4D]]
    assert parse_combo("Ctrl+K Ctrl+C") == [[0x11, 0x4B], [0x11, 0x43]]
    assert parse_combo("ctrl++") == [[0x11, 0xBB]]
    assert parse_combo("win+d") == [[0x5B, 0x44]]
    with pytest.raises(KeyParseError):
        parse_combo("ctrl+nosuchkey")


def test_normalize_repairs():
    cfg = normalize({"bindings": {"p1": {"midi": "note:10:36"}, "p2": {"midi": "note:10:36"},
                                  "zz": {"midi": "cc:1:1"}},
                     "profiles": [{"id": "code", "name": "Code", "apps": ["Code.exe"],
                                   "actions": {"p1": {"type": "hotkey", "keys": "f5"},
                                               "p2": {"type": "none"}}}]})
    assert list(cfg["bindings"]) == ["p1"]                  # duplicate + unknown slot dropped
    assert cfg["profiles"][0]["id"] == "default"            # default re-added first
    assert cfg["profiles"][1]["apps"] == ["code.exe"]
    assert cfg["profiles"][1]["actions"] == {"p1": {"type": "hotkey", "keys": "f5"}}


# -------------------------------------------------------------------- engine
def test_learn_and_fire_button(setup):
    store, backend, engine, events = setup
    engine.start_learn("p1")
    engine.handle_raw([0x99, 36, 0])     # note-off ignored while waiting
    engine.handle_raw([0x99, 36, 90])
    assert wait_for(lambda: "p1" in store.get()["bindings"])
    assert store.get()["bindings"]["p1"]["midi"] == "note:10:36"

    store.update(lambda c: c["profiles"][0]["actions"].update(
        {"p1": {"type": "hotkey", "keys": "ctrl+shift+m"}}))
    engine.handle_raw([0x99, 36, 100])
    engine.handle_raw([0x89, 36, 0])     # release does nothing
    assert wait_for(lambda: backend.calls == [("hotkey", [[0x11, 0x10, 0x4D]])])


def test_learn_knob_guesses_mode(setup, monkeypatch):
    import bridge.engine as eng
    monkeypatch.setattr(eng, "KNOB_LEARN_WINDOW", 0.2)
    store, backend, engine, events = setup
    engine.start_learn("k1")
    for v in (65, 65, 66, 65, 65):
        engine.handle_raw([0xB0, 10, v])
    assert wait_for(lambda: "k1" in store.get()["bindings"])
    b = store.get()["bindings"]["k1"]
    assert b["midi"] == "cc:1:10" and b["encoder_mode"] == "relative_64"


def test_relearn_moves_identity(setup):
    store, backend, engine, events = setup
    store.update(lambda c: c["bindings"].update({"p1": {"midi": "note:10:36"}}))
    engine.start_learn("p2")
    engine.handle_raw([0x99, 36, 100])
    assert wait_for(lambda: "p2" in store.get()["bindings"])
    assert "p1" not in store.get()["bindings"]


def test_profiles_and_inherit(setup):
    store, backend, engine, events = setup

    def cfg(c):
        c["bindings"]["p1"] = {"midi": "note:10:36"}
        c["bindings"]["p2"] = {"midi": "note:10:37"}
        c["profiles"][0]["actions"]["p1"] = {"type": "text", "text": "default"}
        c["profiles"][0]["actions"]["p2"] = {"type": "text", "text": "default2"}
        c["profiles"].append({"id": "code", "name": "VS Code", "apps": ["code.exe"], "inherit": True,
                              "actions": {"p1": {"type": "text", "text": "code"}}})
        c["profiles"].append({"id": "ps", "name": "Photoshop", "apps": ["photoshop.exe"], "inherit": False,
                              "actions": {}})
    store.update(cfg)

    assert engine.resolve("p1", "code.exe")[0]["text"] == "code"
    assert engine.resolve("p2", "code.exe")[0]["text"] == "default2"    # inherited
    assert engine.resolve("p1", "photoshop.exe")[0] is None              # no inherit
    assert engine.resolve("p1", "notepad.exe")[0]["text"] == "default"

    backend.fake_foreground = "code.exe"
    engine.handle_raw([0x99, 36, 100])
    assert wait_for(lambda: ("type_text", "code") in backend.calls)


def test_knob_actions(setup):
    store, backend, engine, events = setup

    def cfg(c):
        c["bindings"]["k1"] = {"midi": "cc:1:10", "encoder_mode": "relative_64"}
        c["bindings"]["k2"] = {"midi": "cc:1:11", "encoder_mode": "absolute", "invert": True}
        c["profiles"][0]["actions"]["k1"] = {"type": "scroll", "amount": 2}
        c["profiles"][0]["actions"]["k2"] = {"type": "keys", "left": "ctrl+z", "right": "ctrl+y"}
    store.update(cfg)

    engine.handle_raw([0xB0, 10, 66])          # +2 -> scroll down 4
    assert wait_for(lambda: ("scroll", -4, 0) in backend.calls)

    backend.calls.clear()
    engine.handle_raw([0xB0, 11, 50])          # first absolute value: no delta
    engine.handle_raw([0xB0, 11, 51])          # +1 inverted -> -1 -> left (ctrl+z)
    assert wait_for(lambda: backend.calls == [("hotkey", [[0x11, 0x5A]])])


def test_paused(setup):
    store, backend, engine, events = setup
    store.update(lambda c: (c["bindings"].update({"p1": {"midi": "note:10:36"}}),
                            c["profiles"][0]["actions"].update({"p1": {"type": "open", "target": "x"}})))
    engine.set_paused(True)
    engine.handle_raw([0x99, 36, 100])
    time.sleep(0.2)
    assert backend.calls == []


def test_volume_and_app_volume(setup):
    store, backend, engine, events = setup
    ex = engine.executor
    ex.run_encoder({"type": "volume"}, -2)
    assert backend.calls == [("hotkey", [[0xAE]]), ("hotkey", [[0xAE]])]
    backend.calls.clear()
    backend.fake_foreground = "spotify.exe"
    ex.run_encoder({"type": "app_volume", "app": "focused", "step": 5}, 2)
    assert backend.calls == [("app_volume", "spotify.exe", 0.1)]
