"""Headless check of the Synth screen against a dev server (see ui_smoke.py)."""
import sys
OUT = sys.argv[1] if len(sys.argv) > 1 else "."
from playwright.sync_api import sync_playwright
import time, json, urllib.request
def inject(*m):
    r=urllib.request.Request("http://127.0.0.1:8765/api/inject",data=json.dumps({"data":list(m)}).encode(),headers={"Content-Type":"application/json","X-BSB":"1"},method="POST"); urllib.request.urlopen(r).read()
with sync_playwright() as p:
    b=p.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"]); pg=b.new_page(viewport={"width":1440,"height":1000})
    errs=[]; pg.on("pageerror",lambda e:errs.append(str(e))); pg.on("console",lambda m: m.type in("error","warning") and errs.append(m.text))
    pg.goto("http://127.0.0.1:8765/synth.html"); pg.wait_for_selector(".kn")
    pg.screenshot(path=OUT + "/s1.png", full_page=True)
    pg.click("#startBtn"); time.sleep(0.5)
    assert pg.evaluate("__synth.ctx.state") == "running"
    pg.click("#demoBtn"); time.sleep(2.5)
    # relay path: inject notes
    for n,ch in [(38,0),(62,1),(36,9),(40,2)]:
        inject(0x90|ch,n,100); time.sleep(0.15); inject(0x80|ch,n,0)
    for i in range(30): inject(0xF8); time.sleep(0.02)
    pg.keyboard.press("z"); pg.keyboard.press("a"); pg.keyboard.press("1")
    pg.click('#card-melody .presets button:has-text("Pad")'); time.sleep(0.3)
    # drag knob
    k=pg.locator('#card-bass .dialw').first; bb=k.bounding_box()
    pg.mouse.move(bb["x"]+29,bb["y"]+29); pg.mouse.down(); pg.mouse.move(bb["x"]+29,bb["y"]-40); pg.mouse.up()
    time.sleep(1.0)
    pg.screenshot(path=OUT + "/s2.png", full_page=True)
    assert "BPM" in pg.inner_text("#tempoChip") and pg.inner_text("#tempoChip")[0].isdigit()
    assert pg.evaluate("__synth.state.bass.tone") > 0.6
    time.sleep(1)
    st=json.load(urllib.request.urlopen("http://127.0.0.1:8765/api/state"))
    assert st["config"]["synth"]["melody"]["preset"] == "pad" and st["status"]["synth_active"]
    pg.goto("http://127.0.0.1:8765/"); time.sleep(0.8)
    assert pg.eval_on_selector("#synthBanner","e=>e.hidden") is False
    pg.screenshot(path=OUT + "/s3.png")
    errs = [e for e in errs if "Web MIDI" not in e]
    assert not errs, errs
print("synth smoke OK")
