"""Windows backend: SendInput for keys/mouse, ShellExecute for launching,
pycaw for per-app volume, WMI (via PowerShell) for laptop screen brightness."""

from __future__ import annotations

import ctypes
import json
import logging
import os
import subprocess
import threading
import time
from ctypes import wintypes

from .keys import EXTENDED, VK

log = logging.getLogger(__name__)

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
shell32 = ctypes.WinDLL("shell32", use_last_error=True)

ULONG_PTR = ctypes.c_size_t

INPUT_MOUSE, INPUT_KEYBOARD = 0, 1
KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE = 0x1, 0x2, 0x4
MOUSEEVENTF_WHEEL, MOUSEEVENTF_HWHEEL = 0x0800, 0x1000
WHEEL_DELTA = 120

CREATE_NO_WINDOW = 0x08000000
CREATE_NEW_CONSOLE = 0x00000010
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [("dx", wintypes.LONG), ("dy", wintypes.LONG), ("mouseData", wintypes.DWORD),
                ("dwFlags", wintypes.DWORD), ("time", wintypes.DWORD), ("dwExtraInfo", ULONG_PTR)]


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [("wVk", wintypes.WORD), ("wScan", wintypes.WORD), ("dwFlags", wintypes.DWORD),
                ("time", wintypes.DWORD), ("dwExtraInfo", ULONG_PTR)]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [("uMsg", wintypes.DWORD), ("wParamL", wintypes.WORD), ("wParamH", wintypes.WORD)]


class _INPUTUNION(ctypes.Union):
    _fields_ = [("ki", KEYBDINPUT), ("mi", MOUSEINPUT), ("hi", HARDWAREINPUT)]


class INPUT(ctypes.Structure):
    _fields_ = [("type", wintypes.DWORD), ("u", _INPUTUNION)]


user32.SendInput.argtypes = (wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int)
user32.SendInput.restype = wintypes.UINT
user32.MapVirtualKeyW.argtypes = (wintypes.UINT, wintypes.UINT)
user32.MapVirtualKeyW.restype = wintypes.UINT
user32.GetForegroundWindow.restype = wintypes.HWND
user32.GetWindowThreadProcessId.argtypes = (wintypes.HWND, ctypes.POINTER(wintypes.DWORD))
kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
kernel32.OpenProcess.restype = wintypes.HANDLE
kernel32.QueryFullProcessImageNameW.argtypes = (wintypes.HANDLE, wintypes.DWORD,
                                                wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD))
kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
shell32.ShellExecuteW.argtypes = (wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR,
                                  wintypes.LPCWSTR, wintypes.LPCWSTR, ctypes.c_int)
shell32.ShellExecuteW.restype = ctypes.c_void_p


def _scan_start_menu() -> list[dict]:
    roots = [os.path.join(os.environ.get("ProgramData", r"C:\ProgramData"), r"Microsoft\Windows\Start Menu\Programs"),
             os.path.join(os.environ.get("APPDATA", ""), r"Microsoft\Windows\Start Menu\Programs")]
    apps = []
    for root in roots:
        for dirpath, _dirs, files in os.walk(root):
            for f in files:
                if f.lower().endswith(".lnk"):
                    apps.append({"name": f[:-4], "target": os.path.join(dirpath, f), "args": ""})
    return apps


def _tidy_apps(apps: list[dict]) -> list[dict]:
    """Drop uninstallers/readmes, dedupe by name, sort."""
    skip = ("uninstall", "readme", "release notes", "documentation", "help", "license")
    seen, out = set(), []
    for a in apps:
        low = a["name"].lower()
        if any(low.startswith(s) for s in skip) or low in seen:
            continue
        seen.add(low)
        out.append(a)
    return sorted(out, key=lambda a: a["name"].lower())


def _key(vk: int, up: bool) -> INPUT:
    flags = KEYEVENTF_KEYUP if up else 0
    if vk in EXTENDED:
        flags |= KEYEVENTF_EXTENDEDKEY
    scan = user32.MapVirtualKeyW(vk, 0) & 0xFFFF
    inp = INPUT(type=INPUT_KEYBOARD)
    inp.u.ki = KEYBDINPUT(wVk=vk, wScan=scan, dwFlags=flags, time=0, dwExtraInfo=0)
    return inp


def _unicode(unit: int, up: bool) -> INPUT:
    inp = INPUT(type=INPUT_KEYBOARD)
    inp.u.ki = KEYBDINPUT(wVk=0, wScan=unit, dwFlags=KEYEVENTF_UNICODE | (KEYEVENTF_KEYUP if up else 0),
                          time=0, dwExtraInfo=0)
    return inp


def _wheel(amount: int, horizontal: bool) -> INPUT:
    inp = INPUT(type=INPUT_MOUSE)
    inp.u.mi = MOUSEINPUT(dx=0, dy=0, mouseData=(amount * WHEEL_DELTA) & 0xFFFFFFFF,
                          dwFlags=MOUSEEVENTF_HWHEEL if horizontal else MOUSEEVENTF_WHEEL,
                          time=0, dwExtraInfo=0)
    return inp


def _send(inputs: list[INPUT]) -> None:
    for i in range(0, len(inputs), 200):
        chunk = inputs[i:i + 200]
        arr = (INPUT * len(chunk))(*chunk)
        sent = user32.SendInput(len(chunk), arr, ctypes.sizeof(INPUT))
        if sent != len(chunk):
            # usually UIPI: the focused window runs as administrator
            raise OSError(f"SendInput blocked (error {ctypes.get_last_error()}). "
                          "If the focused app runs as administrator, run BeatStep Bridge as administrator too.")


class WindowsBackend:
    name = "windows"

    def __init__(self):
        self._fg_cache = ("", 0.0)
        self._com = threading.local()
        self._bright_lock = threading.Lock()
        self._bright_pending = 0
        self._bright_value: tuple[int, float] | None = None
        self._bright_event = threading.Event()
        self._start_apps_lock = threading.Lock()
        threading.Thread(target=self._brightness_worker, name="brightness", daemon=True).start()

    # ----------------------------------------------------------- keyboard
    def hotkey(self, chords: list[list[int]]) -> None:
        for idx, chord in enumerate(chords):
            if idx:
                time.sleep(0.03)
            downs = [_key(vk, False) for vk in chord]
            ups = [_key(vk, True) for vk in reversed(chord)]
            _send(downs + ups)

    def type_text(self, text: str) -> None:
        inputs: list[INPUT] = []
        text = text.replace("\r\n", "\n")
        for ch in text:
            if ch == "\n":
                inputs += [_key(0x0D, False), _key(0x0D, True)]
                continue
            if ch == "\t":
                inputs += [_key(0x09, False), _key(0x09, True)]
                continue
            data = ch.encode("utf-16-le")
            for i in range(0, len(data), 2):
                unit = data[i] | (data[i + 1] << 8)
                inputs += [_unicode(unit, False), _unicode(unit, True)]
        _send(inputs)

    # -------------------------------------------------------------- mouse
    def scroll(self, dy: int, dx: int) -> None:
        inputs = []
        if dy:
            inputs.append(_wheel(dy, False))
        if dx:
            inputs.append(_wheel(dx, True))
        if inputs:
            _send(inputs)

    def zoom(self, ticks: int) -> None:
        ctrl = VK["ctrl"]
        _send([_key(ctrl, False), _wheel(ticks, False), _key(ctrl, True)])

    # ---------------------------------------------------------- launching
    def _shell_execute(self, target: str, args: str = "", cwd: str = "") -> None:
        target = os.path.expandvars(os.path.expanduser(target.strip().strip('"')))
        cwd = os.path.expandvars(cwd) if cwd else None
        rc = shell32.ShellExecuteW(None, "open", target, args or None, cwd, 1)
        if (rc or 0) <= 32:
            raise OSError(f"Windows could not open '{target}' (code {rc})")

    def launch(self, target: str, args: str = "", cwd: str = "") -> None:
        self._shell_execute(target, args, cwd)

    def open(self, target: str) -> None:
        self._shell_execute(target)

    def command(self, cmd: str, show_window: bool = False, cwd: str = "") -> None:
        subprocess.Popen(cmd, shell=True, cwd=os.path.expandvars(cwd) if cwd else None,
                         creationflags=CREATE_NEW_CONSOLE if show_window else CREATE_NO_WINDOW,
                         stdin=subprocess.DEVNULL,
                         stdout=None if show_window else subprocess.DEVNULL,
                         stderr=None if show_window else subprocess.DEVNULL)

    # ------------------------------------------------------- foreground app
    def foreground_exe(self) -> str:
        name, ts = self._fg_cache
        now = time.monotonic()
        if now - ts < 0.15:
            return name
        name = ""
        hwnd = user32.GetForegroundWindow()
        if hwnd:
            pid = wintypes.DWORD()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid.value)
            if h:
                try:
                    buf = ctypes.create_unicode_buffer(1024)
                    size = wintypes.DWORD(len(buf))
                    if kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
                        name = os.path.basename(buf.value).lower()
                finally:
                    kernel32.CloseHandle(h)
        self._fg_cache = (name, now)
        return name

    # -------------------------------------------------------------- audio
    def _ensure_com(self):
        if not getattr(self._com, "ready", False):
            import comtypes
            comtypes.CoInitialize()
            self._com.ready = True

    def _sessions(self):
        self._ensure_com()
        from pycaw.pycaw import AudioUtilities
        return AudioUtilities.GetAllSessions()

    def app_volume_delta(self, exe: str, delta: float) -> None:
        exe = exe.lower()
        found = False
        for s in self._sessions():
            proc = s.Process
            if proc is None:
                continue
            try:
                if proc.name().lower() != exe:
                    continue
            except Exception:
                continue
            vol = s.SimpleAudioVolume
            vol.SetMasterVolume(max(0.0, min(1.0, vol.GetMasterVolume() + delta)), None)
            found = True
        if not found:
            log.info("app volume: %s is not playing audio right now", exe)

    def audio_apps(self) -> list[str]:
        names = set()
        try:
            for s in self._sessions():
                if s.Process is not None:
                    try:
                        names.add(s.Process.name().lower())
                    except Exception:
                        pass
        except Exception as e:  # no audio device etc.
            log.warning("could not list audio sessions: %s", e)
        return sorted(names)

    # --------------------------------------------------------- brightness
    def brightness_delta(self, delta: int) -> None:
        with self._bright_lock:
            self._bright_pending += delta
        self._bright_event.set()

    def _ps(self, script: str, timeout: int = 10) -> str:
        r = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
                           capture_output=True, text=True, encoding="utf-8", errors="replace",
                           timeout=timeout, creationflags=CREATE_NO_WINDOW)
        return r.stdout.strip()

    # ---------------------------------------------------------- start menu
    def start_apps(self, refresh: bool = False) -> list[dict]:
        """Apps from the Start menu as launch targets. Uses Get-StartApps (covers
        Store apps too); falls back to scanning the Start Menu shortcut folders."""
        with self._start_apps_lock:   # one PowerShell run at a time; others reuse its result
            cached = getattr(self, "_start_apps_cache", None)
            if cached and not refresh and time.monotonic() - cached[1] < 300:
                return cached[0]
            return self._load_start_apps()

    def _load_start_apps(self) -> list[dict]:
        apps: list[dict] = []
        try:
            out = self._ps("[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; "
                           "Get-StartApps | Select-Object Name,AppID | ConvertTo-Json -Compress", timeout=30)
            data = json.loads(out) if out else []
            if isinstance(data, dict):
                data = [data]
            for item in data:
                name, app_id = (item.get("Name") or "").strip(), (item.get("AppID") or "").strip()
                if name and app_id:
                    apps.append({"name": name, "target": "explorer.exe",
                                 "args": f"shell:AppsFolder\\{app_id}", "id": app_id})
        except Exception as e:
            log.warning("Get-StartApps failed, scanning Start Menu folders instead: %s", e)
        if not apps:
            apps = _scan_start_menu()
        apps = _tidy_apps(apps)
        self._start_apps_cache = (apps, time.monotonic())
        return apps

    def _brightness_worker(self):
        while True:
            self._bright_event.wait()
            time.sleep(0.08)  # let a fast knob turn accumulate
            with self._bright_lock:
                delta, self._bright_pending = self._bright_pending, 0
                self._bright_event.clear()
            if not delta:
                continue
            try:
                now = time.monotonic()
                if self._bright_value is None or now - self._bright_value[1] > 10:
                    out = self._ps("(Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness "
                                   "| Select-Object -First 1).CurrentBrightness")
                    current = int(out) if out.strip().isdigit() else 50
                else:
                    current = self._bright_value[0]
                new = max(0, min(100, current + delta))
                self._ps("Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods "
                         "| Select-Object -First 1 | Invoke-CimMethod -MethodName WmiSetBrightness "
                         f"-Arguments @{{Timeout=[uint32]0; Brightness=[byte]{new}}} | Out-Null")
                self._bright_value = (new, time.monotonic())
            except Exception as e:
                log.warning("brightness change failed (only built-in laptop screens are supported): %s", e)

    def close(self):
        pass
