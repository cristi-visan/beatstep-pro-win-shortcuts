"""Headless end-to-end check of the editor against a dev server.

    python -m bridge --no-tray --no-midi --dev --background   (in another shell)
    python tools/ui_smoke.py [outdir]
"""

import json
import sys
import time
import urllib.request

from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:8765"
OUT = sys.argv[1] if len(sys.argv) > 1 else "."


def inject(*msg):
    req = urllib.request.Request(f"{BASE}/api/inject", data=json.dumps({"data": list(msg)}).encode(),
                                 headers={"Content-Type": "application/json", "X-BSB": "1"}, method="POST")
    urllib.request.urlopen(req).read()


def state():
    return json.load(urllib.request.urlopen(f"{BASE}/api/state"))


with sync_playwright() as p:
    browser = p.chromium.launch()
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: m.type == "error" and errors.append(m.text))
    page.goto(BASE)
    page.wait_for_selector(".ctl.pad")
    page.screenshot(path=f"{OUT}/01-empty.png", full_page=True)

    # learn wizard for pads: first three pads, then stop
    page.click("[data-wizard=pads]")
    for i, note in enumerate([36, 37, 38]):
        page.wait_for_selector(f'.ctl.learning[data-slot="p{i + 1}"]', timeout=3000)
        inject(0x99, note, 100)
        inject(0x89, note, 0)
    page.wait_for_selector('.ctl.learning[data-slot="p4"]', timeout=3000)
    page.screenshot(path=f"{OUT}/02-wizard.png")
    page.click("#banner >> text=Stop")
    time.sleep(0.3)
    b = state()["config"]["bindings"]
    assert b["p1"]["midi"] == "note:10:36" and b["p3"]["midi"] == "note:10:38", b

    # assign a shortcut to pad 1
    page.click('.ctl[data-slot="p1"]')
    page.select_option('select[aria-label="Action type"]', "hotkey")
    page.select_option('select[aria-label="Shortcut presets"]', "media_play_pause")
    page.fill('input[placeholder="Play/Pause"]', "Play")
    # pad 2: launch app
    page.click('.ctl[data-slot="p2"]')
    page.select_option('select[aria-label="Action type"]', "launch")
    page.wait_for_selector(".app-list button")
    page.fill('input[type=search]', "spot")
    page.keyboard.press("Enter")
    page.wait_for_selector(".picker .picked")
    page.screenshot(path=f"{OUT}/05-picker.png")

    # learn knob 1 with relative #1 values
    page.click('.ctl[data-slot="k1"]')
    page.click(".inspector button:text-is(\"Learn\")")
    page.wait_for_selector('.ctl.learning[data-slot="k1"]')
    for v in (65, 65, 66, 65, 63, 63):
        inject(0xB0, 10, v)
        time.sleep(0.05)
    page.wait_for_function("() => !document.querySelector('.ctl.learning')", timeout=4000)
    time.sleep(0.4)
    assert state()["config"]["bindings"]["k1"]["encoder_mode"] == "relative_64"
    page.select_option('select[aria-label="Action type"]', "volume")

    # record a shortcut via keyboard on pad 3
    page.click('.ctl[data-slot="p3"]')
    page.select_option('select[aria-label="Action type"]', "hotkey")
    page.click(".inspector button:text-is(\"Record\")")
    page.keyboard.press("Control+Shift+KeyM")
    time.sleep(0.6)

    # app profile overriding pad 1
    page.click("#addProfileBtn")
    page.fill("#profileForm input[name=name]", "VS Code")
    page.fill("#profileForm input[name=apps]", "code.exe")
    page.click("#profileForm >> text=Save")
    page.click('.ctl[data-slot="p1"]')
    page.click("text=Override for this app")
    page.select_option('select[aria-label="Action type"]', "hotkey")
    page.fill('.inspector input[placeholder="ctrl+shift+m"]', "ctrl+shift+p")
    time.sleep(0.8)

    # live MIDI flashes + monitor
    inject(0x99, 36, 100)
    inject(0xB0, 10, 66)
    inject(0xB0, 99, 5)   # unlearned control shows in monitor
    time.sleep(0.4)
    page.screenshot(path=f"{OUT}/03-profile.png", full_page=True)

    cfg = state()["config"]
    default, code = cfg["profiles"]
    assert default["actions"]["p1"] == {"type": "hotkey", "keys": "media_play_pause", "label": "Play"}, default
    assert default["actions"]["p2"]["target"] == "explorer.exe", default["actions"]["p2"]
    assert default["actions"]["p2"]["args"].startswith("shell:AppsFolder\\SpotifyAB"), default["actions"]["p2"]
    assert default["actions"]["p2"]["label"] == "Spotify"
    assert default["actions"]["p3"]["keys"] == "ctrl+shift+m", default["actions"]["p3"]
    assert default["actions"]["k1"]["type"] == "volume"
    assert code["apps"] == ["code.exe"] and code["actions"]["p1"]["keys"] == "ctrl+shift+p", code

    page.click('.tab:has-text("Default")')
    page.click('.ctl[data-slot="k1"]')
    page.screenshot(path=f"{OUT}/04-knob.png", full_page=True)
    browser.close()

assert not errors, errors
print("UI smoke OK")
