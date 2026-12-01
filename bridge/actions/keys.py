"""Key-name parsing for shortcuts like "ctrl+shift+m" or chords "ctrl+k ctrl+c"."""

from __future__ import annotations

VK: dict[str, int] = {
    # modifiers
    "ctrl": 0x11, "control": 0x11, "shift": 0x10, "alt": 0x12, "win": 0x5B, "cmd": 0x5B,
    "lctrl": 0xA2, "rctrl": 0xA3, "lshift": 0xA0, "rshift": 0xA1, "lalt": 0xA4, "ralt": 0xA5,
    "altgr": 0xA5, "rwin": 0x5C,
    # editing / navigation
    "enter": 0x0D, "return": 0x0D, "esc": 0x1B, "escape": 0x1B, "tab": 0x09, "space": 0x20,
    "backspace": 0x08, "delete": 0x2E, "del": 0x2E, "insert": 0x2D, "ins": 0x2D,
    "home": 0x24, "end": 0x23, "pageup": 0x21, "pgup": 0x21, "pagedown": 0x22, "pgdn": 0x22,
    "up": 0x26, "down": 0x28, "left": 0x25, "right": 0x27,
    "printscreen": 0x2C, "prtsc": 0x2C, "capslock": 0x14, "numlock": 0x90, "scrolllock": 0x91,
    "pause": 0x13, "menu": 0x5D, "apps": 0x5D,
    # punctuation (US layout positions)
    ";": 0xBA, "semicolon": 0xBA, "=": 0xBB, "equals": 0xBB, "plus": 0xBB, ",": 0xBC, "comma": 0xBC,
    "-": 0xBD, "minus": 0xBD, ".": 0xBE, "period": 0xBE, "/": 0xBF, "slash": 0xBF,
    "`": 0xC0, "backquote": 0xC0, "[": 0xDB, "\\": 0xDC, "backslash": 0xDC, "]": 0xDD, "'": 0xDE,
    "quote": 0xDE,
    # numpad
    "num*": 0x6A, "num+": 0x6B, "num-": 0x6D, "num.": 0x6E, "num/": 0x6F,
    # media / volume / browser
    "volume_mute": 0xAD, "volume_down": 0xAE, "volume_up": 0xAF,
    "media_next": 0xB0, "media_prev": 0xB1, "media_stop": 0xB2, "media_play_pause": 0xB3,
    "browser_back": 0xA6, "browser_forward": 0xA7, "browser_refresh": 0xA8,
    "browser_home": 0xAC, "launch_mail": 0xB4, "launch_calculator": 0xB7,
}
for _c in "abcdefghijklmnopqrstuvwxyz":
    VK[_c] = ord(_c.upper())
for _d in "0123456789":
    VK[_d] = ord(_d)
    VK[f"num{_d}"] = 0x60 + int(_d)
for _i in range(1, 25):
    VK[f"f{_i}"] = 0x6F + _i

MODIFIERS = {0x11, 0x10, 0x12, 0x5B, 0x5C, 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5}

# keys that need KEYEVENTF_EXTENDEDKEY
EXTENDED = {0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B, 0x5C, 0x5D,
            0xA3, 0xA5, 0x6F, 0x90, 0x2C,
            0xA6, 0xA7, 0xA8, 0xAC, 0xAD, 0xAE, 0xAF, 0xB0, 0xB1, 0xB2, 0xB3, 0xB4, 0xB7}

ALIASES = {"ctl": "ctrl", "windows": "win", "super": "win", "meta": "win", "option": "alt",
           "esc": "esc", "arrowup": "up", "arrowdown": "down", "arrowleft": "left",
           "arrowright": "right", "page_up": "pageup", "page_down": "pagedown",
           "spacebar": "space", "bksp": "backspace"}


class KeyParseError(ValueError):
    pass


def parse_combo(text: str) -> list[list[int]]:
    """"ctrl+shift+m" -> [[0x11, 0x10, 0x4D]]; "ctrl+k ctrl+c" -> two chords."""
    if not text or not text.strip():
        raise KeyParseError("empty shortcut")
    chords: list[list[int]] = []
    for chord in text.split():
        names = [n for n in chord.lower().split("+")]
        # "ctrl++" -> ctrl + plus
        cleaned: list[str] = []
        for i, n in enumerate(names):
            if n == "" and i == len(names) - 1 and len(names) > 1:
                cleaned.append("plus")
            elif n:
                cleaned.append(ALIASES.get(n, n))
        if not cleaned:
            raise KeyParseError(f"bad chord: {chord}")
        vks = []
        for n in cleaned:
            if n not in VK:
                raise KeyParseError(f"unknown key: {n}")
            vks.append(VK[n])
        chords.append(vks)
    return chords
