# BeatStep Bridge

Turns an **Arturia BeatStep Pro** into a Windows shortcut deck. Pads, step buttons
and transport buttons run keyboard shortcuts, type text, launch apps, open URLs or
run scripts. Knobs control volume, per-app volume, scrolling, zoom, screen
brightness, or repeat a shortcut per click. Profiles switch automatically with the
focused app (e.g. VS Code, Photoshop).

It runs in the system tray and has a visual editor in your browser at
<http://127.0.0.1:8765>.

## Synth

The **Synth** screen (tab at the top of the editor) turns the BeatStep Pro into a
groovebox, with no DAW needed:

- **SEQ1 → Bass** (Sub, Acid, Growl, Pulse), **SEQ2 → Melody** (Handpan, Glass,
  Pluck, Pad, Dark lead), **DRUM → Drums** (Electronic, Industrial, Organic kits).
- Each voice has four controls: **Tone**, **Shape**, **Character**, **Space**, plus
  master Volume, Reverb, Delay (synced to the BeatStep's clock) and Drive.
- In **CNTRL** mode the 16 knobs control the sound (K1–K16, using the knobs you
  taught on the Shortcuts screen) and the pads play a **live handpan** in a
  chosen scale (Kurd, Celtic, Hijaz, Amara, Integral, Sabye).
- Everything is synthesized (no samples). Shortcuts pause while the Synth screen
  is open. No BeatStep at hand? Play with the mouse, the laptop keyboard or the
  demo loop.

## Install

1. Download `BeatStepBridge.exe` from the latest [release](../../releases).
2. Run it. The exe isn't code-signed, so Windows SmartScreen will warn you the
   first time: click **More info → Run anyway**.
3. The editor opens in your browser. The tray icon (bottom-right, maybe under `^`)
   has *Open editor*, *Pause*, *Start with Windows* and *Quit*.

## First-time setup

1. On the BeatStep Pro, press **CNTRL** (Control mode). In the sequencer modes the
   pads play notes, which would trigger your shortcuts while you make music.
2. In the editor, click **Learn all pads** and tap pads 1 → 16. Repeat for the knobs
   (turn each one), the step buttons and the transport buttons if you want them.
3. Click a control and pick what it does. **Test in 3 s** gives you time to switch
   to the target window.
4. Add **app profiles** for apps that should behave differently. Controls without an
   action in a profile fall back to Default (unless you turn that off).

### Knobs

Knobs work best as **relative** encoders. In Arturia **MIDI Control Center** →
Control mode, set each encoder's mode to **Relative #1**. That way they never hit
an end stop. The editor detects the mode automatically when you learn a knob.
If a knob turns the wrong way, choose another mode or tick *Reverse direction*.

## Notes

- Works next to Ableton/your DAW: Windows 11 (24H2/25H2, 2026 updates) lets several
  apps use the same MIDI device.
- Shortcuts can't reach apps running as administrator unless BeatStep Bridge also
  runs as administrator (a Windows security rule).
- Settings live in `%APPDATA%\BeatStepBridge\config.json`; the log is `bridge.log` next to it.
- The editor only listens on 127.0.0.1 and rejects requests from other websites.

## Development

```powershell
pip install -r requirements.txt
python -m bridge            # tray + editor
python -m bridge --no-tray --verbose
python -m pytest
```

`python -m bridge --no-midi --dev` starts without MIDI and enables `/api/inject`
for simulated messages; `tools/ui_smoke.py` drives the editor in a headless
browser against it.

The GitHub Action builds `BeatStepBridge.exe` with PyInstaller on every push and
publishes a release for tags `v*`.
