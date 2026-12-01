"""BeatStep Pro layout and MIDI message normalisation.

The layout is a list of *slots*: the physical controls drawn in the editor.
A slot gets a MIDI identity by "learning" (press/turn the control), so the
app works no matter how the BeatStep Pro's Control Mode is configured.
"""

from __future__ import annotations

from dataclasses import dataclass

KNOB = "knob"
PAD = "pad"
STEP = "step"
BUTTON = "button"


def _build_layout() -> list[dict]:
    slots: list[dict] = []
    for i in range(16):
        slots.append({"id": f"k{i + 1}", "type": KNOB, "label": f"Knob {i + 1}",
                      "group": "knobs", "row": i // 8, "col": i % 8})
    for i in range(16):
        slots.append({"id": f"s{i + 1}", "type": STEP, "label": f"Step {i + 1}",
                      "group": "steps", "row": 0, "col": i})
    for i in range(16):
        slots.append({"id": f"p{i + 1}", "type": PAD, "label": f"Pad {i + 1}",
                      "group": "pads", "row": i // 8, "col": i % 8})
    for i, (sid, label) in enumerate([("t_stop", "Stop"), ("t_play", "Play"), ("t_rec", "Record")]):
        slots.append({"id": sid, "type": BUTTON, "label": label,
                      "group": "transport", "row": 0, "col": i})
    return slots


LAYOUT: list[dict] = _build_layout()
SLOTS: dict[str, dict] = {s["id"]: s for s in LAYOUT}


def is_encoder_slot(slot_id: str) -> bool:
    slot = SLOTS.get(slot_id)
    return bool(slot and slot["type"] == KNOB)


MMC_COMMANDS = {
    0x01: "stop", 0x02: "play", 0x03: "deferred_play", 0x04: "fast_forward",
    0x05: "rewind", 0x06: "record", 0x07: "record_exit", 0x09: "pause",
}

REALTIME = {0xFA: "start", 0xFB: "continue", 0xFC: "stop"}


@dataclass
class MidiEvent:
    identity: str        # e.g. "note:10:36", "cc:1:20", "pc:1:3", "mmc:play"
    kind: str            # note | cc | pc | mmc | rt
    value: int           # velocity / cc value / program number
    press: bool          # True on a button-down style event
    raw: list[int]

    def describe(self) -> str:
        return describe_identity(self.identity)


def parse_message(data: list[int] | tuple[int, ...] | bytes) -> MidiEvent | None:
    """Normalise a raw MIDI message. Returns None for messages we never act on
    (clock, aftertouch/pressure from the pads, active sensing...)."""
    if not data:
        return None
    msg = list(data)
    status = msg[0]

    if status == 0xF0:  # SysEx: we only understand MMC (F0 7F <dev> 06 <cmd> F7)
        if len(msg) >= 6 and msg[1] == 0x7F and msg[3] == 0x06:
            name = MMC_COMMANDS.get(msg[4], f"cmd{msg[4]}")
            return MidiEvent(f"mmc:{name}", "mmc", 127, True, msg)
        return None
    if status in REALTIME:
        return MidiEvent(f"rt:{REALTIME[status]}", "rt", 127, True, msg)
    if status >= 0xF0:
        return None

    kind = status & 0xF0
    ch = (status & 0x0F) + 1
    d1 = msg[1] if len(msg) > 1 else 0
    d2 = msg[2] if len(msg) > 2 else 0

    if kind == 0x90:
        return MidiEvent(f"note:{ch}:{d1}", "note", d2, d2 > 0, msg)
    if kind == 0x80:
        return MidiEvent(f"note:{ch}:{d1}", "note", 0, False, msg)
    if kind == 0xB0:
        return MidiEvent(f"cc:{ch}:{d1}", "cc", d2, d2 > 0, msg)
    if kind == 0xC0:
        return MidiEvent(f"pc:{ch}:{d1}", "pc", d1, True, msg)
    # 0xA0 poly pressure, 0xD0 channel pressure, 0xE0 pitch bend: ignored on purpose
    return None


NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]


def describe_identity(identity: str | None) -> str:
    if not identity:
        return "Not learned"
    parts = identity.split(":")
    try:
        if parts[0] == "note":
            n = int(parts[2])
            return f"Note {NOTE_NAMES[n % 12]}{n // 12 - 2} ({n}) · ch {parts[1]}"
        if parts[0] == "cc":
            return f"CC {parts[2]} · ch {parts[1]}"
        if parts[0] == "pc":
            return f"Program {parts[2]} · ch {parts[1]}"
        if parts[0] == "mmc":
            return f"MMC {parts[1].replace('_', ' ')}"
        if parts[0] == "rt":
            return f"Transport {parts[1]}"
    except (IndexError, ValueError):
        pass
    return identity


# ---------------------------------------------------------------- encoders

ENCODER_MODES = {
    "absolute": "Absolute (0–127)",
    "relative_64": "Relative #1 · binary offset (64 = no change)",
    "relative_2c": "Relative #2 · two's complement (1 = +1, 127 = −1)",
    "relative_sb": "Relative #3 · sign bit (1 = +1, 65 = −1)",
}


def encoder_delta(mode: str, value: int, last: int | None) -> int:
    if mode == "relative_64":
        return value - 64
    if mode == "relative_2c":
        return value if value < 64 else value - 128
    if mode == "relative_sb":
        mag = value & 0x3F
        return -mag if value & 0x40 else mag
    # absolute
    if last is None:
        return 0
    return value - last


def guess_encoder_mode(values: list[int]) -> str:
    """Best guess of the encoder mode from values seen while turning a knob."""
    vals = [v for v in values if v is not None]
    if len(vals) < 2:
        return "absolute"
    # An absolute knob never repeats the same value twice in a row; relative
    # knobs turned at a steady speed repeat the same "+1"/"-1" value a lot.
    repeats = sum(1 for a, b in zip(vals, vals[1:]) if a == b)
    if repeats == 0 and len(vals) >= 4:
        return "absolute"
    if all(56 <= v <= 72 for v in vals) and any(v != 64 for v in vals):
        return "relative_64"
    if all(v <= 16 or v >= 112 for v in vals):
        return "relative_2c"
    if all(v <= 16 or 64 < v <= 80 for v in vals):
        return "relative_sb"
    return "absolute"
