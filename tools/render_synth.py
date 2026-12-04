"""Render the synth offline in headless Chromium: checks every sound, writes a WAV demo.

    python tools/render_synth.py [out.wav] [seconds]
"""

import base64
import json
import os
import struct
import sys
import wave

from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ENGINE = os.path.join(ROOT, "bridge", "web", "synth-engine.js")
OUT = sys.argv[1] if len(sys.argv) > 1 else None
SECONDS = float(sys.argv[2]) if len(sys.argv) > 2 else 26

CHECK_JS = r"""
async () => {
  const L = window.SynthLib;
  const stats = (r) => {
    let peak = 0, sum = 0, bad = 0;
    for (const ch of [r.left, r.right]) for (let i = 0; i < ch.length; i++) {
      const v = ch[i]; if (!isFinite(v)) { bad++; continue; }
      const a = Math.abs(v); if (a > peak) peak = a; sum += v * v;
    }
    return { peak: +peak.toFixed(3), rms: +Math.sqrt(sum / (r.left.length * 2)).toFixed(4), bad };
  };
  const out = {};
  for (const p of Object.keys(L.BASS_PRESETS)) {
    const st = L.defaultState(); Object.assign(st.bass, { preset: p, ...L.BASS_PRESETS[p].macros });
    out["bass:" + p] = stats(await L.renderOffline(st, 1.5, e => { e.bassOn(38, 110, 0.05); e.bassOn(41, 110, 0.3); e.bassOff(38, 0.5); e.bassOff(41, 0.7); }));
  }
  for (const p of Object.keys(L.MELODY_PRESETS)) {
    const st = L.defaultState(); Object.assign(st.melody, { preset: p, ...L.MELODY_PRESETS[p].macros });
    out["melody:" + p] = stats(await L.renderOffline(st, 2.5, e => { e.melodyOn(62, 100, 0.05); e.melodyOn(69, 100, 0.4); e.melodyOff(62, 0.6); e.melodyOff(69, 1.0); }));
  }
  for (const kit of Object.keys(L.DRUM_KITS)) {
    for (let i = 0; i < 16; i++) {
      const st = L.defaultState(); Object.assign(st.drums, { kit, ...L.KIT_MACROS[kit] });
      out[`drum:${kit}:${i}:${L.DRUM_KITS[kit][i].name}`] = stats(await L.renderOffline(st, 1.2, e => e.drumHit(i, 110, 0.02)));
    }
  }
  for (const sc of Object.keys(L.SCALES)) {
    const st = L.defaultState(); st.hand.scale = sc;
    out["hand:" + sc] = stats(await L.renderOffline(st, 2, e => { for (let i = 0; i < 16; i++) e.handHit(i, 100, 0.02 + i * 0.08); }));
  }
  // extremes of every macro
  for (const v of [0, 1]) {
    const st = L.defaultState();
    for (const k of ["bass", "melody", "drums", "hand"]) Object.assign(st[k], { tone: v, shape: v, character: v, space: v });
    Object.assign(st.master, { volume: v ? 1 : 0.5, reverb: v, delay: v, drive: v });
    out["extreme:" + v] = stats(await L.renderOffline(st, 3, e => L.scheduleDemoBar(e, 0.05)));
  }
  return out;
}
"""

DEMO_JS = r"""
async (seconds) => {
  const L = window.SynthLib;
  const toB64 = (f32a, f32b) => {
    const n = f32a.length, buf = new Int16Array(n * 2);
    for (let i = 0; i < n; i++) {
      buf[2 * i] = Math.max(-1, Math.min(1, f32a[i])) * 32767;
      buf[2 * i + 1] = Math.max(-1, Math.min(1, f32b[i])) * 32767;
    }
    const bytes = new Uint8Array(buf.buffer); let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };
  // 1) the groove with the three sequencer voices
  const st = L.defaultState();
  const bar = 60 / L.DEMO.bpm / 4 * L.DEMO.steps;
  const groove = await L.renderOffline(st, seconds, e => {
    e.setTempo(L.DEMO.bpm);
    let t = 0.1, n = 0;
    while (t < seconds - bar - 1.5) {
      // bar 3+: switch kits/sounds to show the range
      if (n === 2) { e.state.drums = { kit: "industrial", ...L.KIT_MACROS.industrial }; e.applyDrums(); }
      if (n === 4) { e.state.melody = { preset: "pad", ...L.MELODY_PRESETS.pad.macros }; e.applyMelody();
                     e.state.drums = { kit: "organic", ...L.KIT_MACROS.organic }; e.applyDrums();
                     e.state.bass = { preset: "sub", ...L.BASS_PRESETS.sub.macros }; e.applyBass(); }
      t = L.scheduleDemoBar(e, t); n++;
    }
  });
  return { b64: toB64(groove.left, groove.right), sr: groove.sampleRate };
}
"""

HAND_JS = r"""
async () => {
  const L = window.SynthLib;
  const st = L.defaultState();
  const r = await L.renderOffline(st, 9, e => {
    const seq = [0, 2, 4, 3, 5, 1, 6, 4, 0, 7, 8, 6, 9, 0, 3, 11];
    seq.forEach((p, i) => e.handHit(p, 70 + (i % 3) * 20, 0.1 + i * 0.42 + (i % 2 ? 0.05 : 0)));
  });
  const n = r.left.length, buf = new Int16Array(n * 2);
  for (let i = 0; i < n; i++) { buf[2*i] = Math.max(-1, Math.min(1, r.left[i])) * 32767; buf[2*i+1] = Math.max(-1, Math.min(1, r.right[i])) * 32767; }
  const bytes = new Uint8Array(buf.buffer); let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return { b64: btoa(s), sr: r.sampleRate };
}
"""


def write_wav(path, b64, sr):
    data = base64.b64decode(b64)
    with wave.open(path, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(data)


with sync_playwright() as p:
    browser = p.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"])
    page = browser.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto("about:blank")
    page.add_script_tag(path=ENGINE)
    results = page.evaluate(CHECK_JS)
    problems = []
    for k, v in results.items():
        flag = ""
        if v["bad"] or v["peak"] > 1.0 or v["rms"] < 0.002:
            flag = "  <-- CHECK"
            problems.append(k)
        print(f"{k:42s} peak {v['peak']:<6} rms {v['rms']:<7}{flag}")
    if OUT:
        d = page.evaluate(DEMO_JS, SECONDS)
        write_wav(OUT, d["b64"], d["sr"])
        h = page.evaluate(HAND_JS)
        write_wav(OUT.replace(".wav", "-handpan.wav"), h["b64"], h["sr"])
        print("wrote", OUT)
    browser.close()

if errors:
    print("page errors:", errors)
print("problems:", problems or "none")
sys.exit(1 if problems or errors else 0)
