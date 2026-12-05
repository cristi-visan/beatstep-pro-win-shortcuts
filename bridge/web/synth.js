"use strict";
/* Synth screen: UI, MIDI input (Web MIDI or relayed by the app), knobs, keyboard. */

const L = window.SynthLib;
const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") n.className = v;
    else if (k === "text") n.textContent = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null) n.append(kid.nodeType ? kid : document.createTextNode(kid));
  return n;
};

const S = {
  bridge: null,          // /api/state
  state: L.defaultState(),
  ctx: null,
  engine: null,
  knobs: {},             // "bass.tone" -> knob widget
  ccMap: new Map(),      // "cc:1:10" -> {target, mode, invert, sens}
  padIndex: new Map(),   // "note:10:36" -> pad index 0..15 (from the Shortcuts learning)
  midiMode: "none",      // direct | relay | none
  demo: null,
  octave: 4,
  keysDown: new Map(),
};

/* knob layout: BeatStep knob K1..K16 -> parameter */
const HW = [
  "bass.tone", "bass.shape", "bass.character", "bass.space",
  "melody.tone", "melody.shape", "melody.character", "melody.space",
  "drums.tone", "drums.shape", "drums.character", "drums.space",
  "master.volume", "master.reverb", "master.delay", "master.drive",
];
const LABELS = { tone: "Tone", shape: "Shape", character: "Character", space: "Space", volume: "Volume", reverb: "Reverb", delay: "Delay", drive: "Drive" };
const TIPS = {
  tone: "Brightness: dark ↔ bright",
  shape: "Short and plucky ↔ long and swelling",
  character: "The sound's grit: clean ↔ heavy. On the handpan: soft ↔ hard strike",
  space: "How much reverb and delay this voice gets",
  volume: "Master volume", reverb: "Reverb amount (all voices)", delay: "Echo amount, synced to the BeatStep's tempo",
  drive: "Saturation on the whole mix",
};
const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "Bb", "B"];
const noteName = n => NOTE_NAMES[n % 12] + (Math.floor(n / 12) - 1);

/* ================================================================ state */
function mergeState(saved) {
  const d = L.defaultState();
  if (!saved || typeof saved !== "object") return d;
  for (const k of Object.keys(d)) {
    if (typeof d[k] === "object" && saved[k] && typeof saved[k] === "object") Object.assign(d[k], saved[k]);
    else if (saved[k] !== undefined && typeof d[k] !== "object") d[k] = saved[k];
  }
  if (!L.BASS_PRESETS[d.bass.preset]) d.bass.preset = "growl";
  if (!L.MELODY_PRESETS[d.melody.preset]) d.melody.preset = "handpan";
  if (!L.DRUM_KITS[d.drums.kit]) d.drums.kit = "electronic";
  if (!L.SCALES[d.hand.scale]) d.hand.scale = "kurd";
  return d;
}

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fetch("/api/synth", { method: "PUT", headers: { "Content-Type": "application/json", "X-BSB": "1" }, body: JSON.stringify(S.state) })
      .catch(() => {});
  }, 600);
}

function apply(inst) {
  if (!S.engine) return;
  ({ bass: () => S.engine.applyBass(), melody: () => S.engine.applyMelody(), drums: () => S.engine.applyDrums(),
     hand: () => S.engine.applyHand(), master: () => S.engine.applyMaster() })[inst]();
}

/* ================================================================ knobs */
function makeKnob(path, hwIndex) {
  const [inst, key] = path.split(".");
  const R = 22, C = 29, START = 225, SWEEP = 270;    // 7 o'clock -> 5 o'clock
  const polar = deg => { const r = (deg - 90) * Math.PI / 180; return [C + R * Math.cos(r), C + R * Math.sin(r)]; };
  const arcPath = (a0, a1) => {
    const [x0, y0] = polar(a0), [x1, y1] = polar(a1);
    return `M ${x0} ${y0} A ${R} ${R} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1} ${y1}`;
  };
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 58 58");
  svg.setAttribute("aria-hidden", "true");
  const mk = (tag, attrs) => { const n = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); svg.append(n); return n; };
  mk("path", { class: "track", d: arcPath(START, START + SWEEP), fill: "none", "stroke-width": 4, "stroke-linecap": "round" });
  const arc = mk("path", { class: "arc", fill: "none", "stroke-width": 4, "stroke-linecap": "round" });
  mk("circle", { class: "cap-dial", cx: C, cy: C, r: 15, "stroke-width": 1 });
  const tick = mk("line", { class: "tick", "stroke-width": 2.5, "stroke-linecap": "round" });

  const dial = el("div", { class: "dialw", role: "slider", tabindex: "0", "aria-label": `${cap(inst)} ${LABELS[key]}`,
    "aria-valuemin": "0", "aria-valuemax": "100", title: TIPS[key] });
  dial.append(svg);
  const val = el("span", { class: "val" });
  const hw = hwIndex >= 0 ? el("span", { class: "hw", text: `K${hwIndex + 1}` }) : null;
  const root = el("div", { class: "kn" }, dial, el("span", { class: "lbl", text: LABELS[key] }), val, hw);

  const get = () => S.state[inst][key];
  const render = () => {
    const v = get();
    const a = START + SWEEP * v;
    arc.setAttribute("d", v > 0.004 ? arcPath(START, a) : "");
    const r1 = (a - 90) * Math.PI / 180;
    tick.setAttribute("x1", C + 6 * Math.cos(r1)); tick.setAttribute("y1", C + 6 * Math.sin(r1));
    tick.setAttribute("x2", C + 13 * Math.cos(r1)); tick.setAttribute("y2", C + 13 * Math.sin(r1));
    val.textContent = Math.round(v * 100);
    dial.setAttribute("aria-valuenow", String(Math.round(v * 100)));
  };
  const set = (v, fromHw) => {
    S.state[inst][key] = Math.max(0, Math.min(1, v));
    render();
    apply(inst);
    save();
    if (fromHw) { root.classList.add("moved"); clearTimeout(root._t); root._t = setTimeout(() => root.classList.remove("moved"), 300); }
  };

  let drag = null;
  dial.addEventListener("pointerdown", e => {
    dial.setPointerCapture(e.pointerId);
    drag = { y: e.clientY, v: get() };
    dial.focus();
  });
  dial.addEventListener("pointermove", e => {
    if (!drag) return;
    const fine = e.shiftKey ? 0.25 : 1;
    set(drag.v + (drag.y - e.clientY) * 0.005 * fine);
  });
  const end = () => { drag = null; };
  dial.addEventListener("pointerup", end);
  dial.addEventListener("pointercancel", end);
  dial.addEventListener("wheel", e => { e.preventDefault(); set(get() - Math.sign(e.deltaY) * 0.03); }, { passive: false });
  dial.addEventListener("dblclick", () => set(presetDefault(inst, key)));
  dial.addEventListener("keydown", e => {
    const step = { ArrowUp: 0.02, ArrowRight: 0.02, ArrowDown: -0.02, ArrowLeft: -0.02, PageUp: 0.1, PageDown: -0.1 }[e.key];
    if (step !== undefined) { e.preventDefault(); set(get() + step); }
    if (e.key === "Home") { e.preventDefault(); set(0); }
    if (e.key === "End") { e.preventDefault(); set(1); }
  });
  render();
  const w = { root, render, set, hw, inst, key };
  S.knobs[path] = w;
  return root;
}

function presetDefault(inst, key) {
  if (inst === "bass") return L.BASS_PRESETS[S.state.bass.preset].macros[key];
  if (inst === "melody") return L.MELODY_PRESETS[S.state.melody.preset].macros[key];
  if (inst === "drums") return L.KIT_MACROS[S.state.drums.kit][key];
  return L.defaultState()[inst][key];
}
const cap = s => s[0].toUpperCase() + s.slice(1);

/* ================================================================ build */
function buildUI() {
  for (const inst of ["bass", "melody", "drums", "master"]) {
    const card = $(`#card-${inst}`);
    const keys = inst === "master" ? ["volume", "reverb", "delay", "drive"] : ["tone", "shape", "character", "space"];
    const box = $(".knobs4", card);
    for (const k of keys) box.append(makeKnob(`${inst}.${k}`, HW.indexOf(`${inst}.${k}`)));
  }
  const hbox = $(".knobs4", $("#card-hand"));
  for (const k of ["tone", "shape", "character", "space"]) hbox.append(makeKnob(`hand.${k}`, -1));

  buildPresets("bass", L.BASS_PRESETS, "preset");
  buildPresets("melody", L.MELODY_PRESETS, "preset");
  buildPresets("drums", Object.fromEntries(Object.entries(L.KIT_NAMES).map(([k, n]) => [k, { name: n }])), "kit");
  buildDrumGrid();

  for (const sel of document.querySelectorAll("select[data-route]")) {
    const inst = sel.dataset.route;
    if (inst === "hand") sel.append(el("option", { value: "0" }, "other"));
    for (let ch = 1; ch <= 16; ch++) sel.append(el("option", { value: String(ch) }, String(ch)));
    sel.value = String(S.state.routing[inst]);
    sel.addEventListener("change", () => { S.state.routing[inst] = +sel.value; save(); });
  }

  const scaleSel = $("#scaleSel");
  for (const [k, sc] of Object.entries(L.SCALES)) scaleSel.append(el("option", { value: k }, sc.name));
  scaleSel.value = S.state.hand.scale;
  scaleSel.addEventListener("change", () => { S.state.hand.scale = scaleSel.value; buildHandpan(); save(); });
  const rootSel = $("#rootSel");
  for (let n = 45; n <= 57; n++) rootSel.append(el("option", { value: String(n) }, noteName(n)));
  rootSel.value = String(S.state.hand.root);
  rootSel.addEventListener("change", () => { S.state.hand.root = +rootSel.value; buildHandpan(); save(); });
  buildHandpan();

  const kb = $("#kbTarget");
  kb.value = S.state.keyboard || "melody";
  kb.addEventListener("change", () => { S.state.keyboard = kb.value; save(); });

  $("#startBtn").addEventListener("click", startAudio);
  $("#demoBtn").addEventListener("click", toggleDemo);
  $("#panicBtn").addEventListener("click", () => { stopDemo(); S.engine && S.engine.panic(); });
}

function buildPresets(inst, presets, field) {
  const box = $(".presets", $(`#card-${inst}`));
  box.replaceChildren();
  for (const [key, p] of Object.entries(presets)) {
    box.append(el("button", { type: "button", role: "radio", "aria-checked": String(S.state[inst][field] === key),
      onclick: () => choosePreset(inst, field, key) }, p.name));
  }
}

function choosePreset(inst, field, key) {
  const macros = inst === "bass" ? L.BASS_PRESETS[key].macros : inst === "melody" ? L.MELODY_PRESETS[key].macros : L.KIT_MACROS[key];
  Object.assign(S.state[inst], { [field]: key, ...macros });
  apply(inst);
  save();
  for (const b of $(".presets", $(`#card-${inst}`)).children) b.setAttribute("aria-checked", String(b.textContent === (inst === "drums" ? L.KIT_NAMES[key] : (inst === "bass" ? L.BASS_PRESETS : L.MELODY_PRESETS)[key].name)));
  for (const w of Object.values(S.knobs)) if (w.inst === inst) w.render();
  if (inst === "drums") buildDrumGrid();
  if (S.engine) audition(inst);
}

function audition(inst) {
  const e = S.engine, t = S.ctx.currentTime + 0.01;
  if (inst === "bass") { e.bassOn(38, 110, t); e.bassOff(38, t + 0.35); }
  if (inst === "melody") { e.melodyOn(62, 100, t); e.melodyOff(62, t + 0.5); e.melodyOn(69, 90, t + 0.25); e.melodyOff(69, t + 0.75); }
  if (inst === "drums") { e.drumHit(0, 110, t); e.drumHit(3, 80, t + 0.16); e.drumHit(1, 110, t + 0.32); }
}

function buildDrumGrid() {
  const grid = $(".drum-grid");
  grid.replaceChildren();
  const kit = L.DRUM_KITS[S.state.drums.kit];
  kit.forEach((pad, i) => grid.append(el("button", { type: "button", title: `Pad ${i + 1}: ${pad.name}`, "data-i": i,
    onpointerdown: e => { e.preventDefault(); hit("drums", i, 105); } }, pad.name)));
}

function buildHandpan() {
  const box = $("#handpan");
  box.replaceChildren();
  const steps = L.SCALES[S.state.hand.scale].steps;
  const order = [0, 1, 7, 2, 6, 3, 5, 4];           // zig-zag around the pan, like a real one
  steps.forEach((_, i) => {
    const note = L.handpanNote(i, S.state.hand.scale, S.state.hand.root);
    let x = 150, y = 150;
    if (i > 0) {
      const a = (order[(i - 1) % 8] / 8) * Math.PI * 2 + Math.PI / 2;
      x = 150 + Math.cos(a) * 107; y = 150 + Math.sin(a) * 107;
    }
    const b = el("button", { type: "button", class: i === 0 ? "ding" : "", "data-i": i, style: `left:${x}px;top:${y}px`,
      "aria-label": `Play ${noteName(note)}`, title: `Pad ${i + 1} · key ${(i + 1) % 10}`,
      onpointerdown: e => { e.preventDefault(); hit("hand", i, 70 + Math.round(Math.random() * 30)); } }, noteName(note));
    box.append(b);
  });
}

/* ================================================================ audio */
async function startAudio() {
  if (!S.ctx) {
    S.ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: "interactive" });
    S.engine = new L.SynthEngine(S.ctx, S.state);
    S.engine.onNote = onEngineNote;
    S.viz.attach(S.ctx, S.engine.clipper);
  }
  if (S.ctx.state !== "running") await S.ctx.resume();
  $("#startCard").hidden = S.ctx.state === "running";
}

function ensureAudio() {
  if (!S.ctx) return false;
  if (S.ctx.state !== "running") { S.ctx.resume(); return S.ctx.state === "running"; }
  return true;
}

function hit(inst, idx, vel, note) {
  if (!S.engine) { startAudio(); if (!S.engine) return; }
  ensureAudio();
  const t = S.ctx.currentTime;
  if (inst === "drums") S.engine.drumHit(idx, vel, t);
  else if (inst === "hand") S.engine.handHit(idx, vel, t);
  else if (inst === "bass") S.engine.bassOn(note, vel, t);
  else if (inst === "melody") S.engine.melodyOn(note, vel, t);
}

/* lights, scheduled to when the sound actually plays */
function onEngineNote(inst, info) {
  const delay = Math.max(0, (info.t - S.ctx.currentTime) * 1000);
  setTimeout(() => {
    S.viz && S.viz.event(inst, info);
    flashLed(inst);
    if (inst === "drums") flashEl($(`.drum-grid button[data-i="${info.index}"]`));
    if (inst === "hand") flashEl($(`#handpan button[data-i="${info.index}"]`));
    if (inst === "bass" || inst === "melody") $(".note-readout", $(`#card-${inst}`)).textContent = noteName(info.note);
  }, delay);
}
function flashLed(inst) { flashEl($(".led", $(`#card-${inst}`))); }
function flashEl(n, ms = 110) {
  if (!n) return;
  n.classList.add("on");
  clearTimeout(n._t);
  n._t = setTimeout(() => n.classList.remove("on"), ms);
}

/* ================================================================= MIDI */
const clock = { ticks: [], bpm: 0, last: 0 };

function handleMidi(d) {
  if (!d || !d.length) return;
  const st = d[0];
  if (st === 0xF8) return onClock();
  if (st === 0xFA || st === 0xFB) { clock.ticks = []; return; }
  if (st === 0xFC) { S.engine && S.engine.releaseAll(); return; }
  if (st >= 0xF0) return;
  const type = st & 0xF0, ch = (st & 0x0F) + 1;
  if (type === 0xB0) return onCC(ch, d[1], d[2]);
  if (type !== 0x90 && type !== 0x80) return;
  const note = d[1], vel = type === 0x90 ? d[2] : 0;
  if (!S.engine) { if (vel) nudgeStart(); return; }
  ensureAudio();
  const r = S.state.routing, t = S.ctx.currentTime;
  if (ch === r.bass) return vel ? S.engine.bassOn(note, vel, t) : S.engine.bassOff(note, t);
  if (ch === r.melody) return vel ? S.engine.melodyOn(note, vel, t) : S.engine.melodyOff(note, t);
  if (ch === r.drums) { if (vel) S.engine.drumHit(note - 36, vel, t); return; }
  if (r.hand === 0 || ch === r.hand) {
    if (!vel) return;
    const id = `note:${ch}:${note}`;
    const idx = S.padIndex.has(id) ? S.padIndex.get(id) : ((note - 36) % 16 + 16) % 16;
    S.engine.handHit(idx, vel, t);
  }
}

function onCC(ch, num, val) {
  if (num === 123 || num === 120) { S.engine && S.engine.panic(); return; }
  const m = S.ccMap.get(`cc:${ch}:${num}`);
  if (!m) return;
  const w = S.knobs[m.target];
  if (!w) return;
  if (m.mode === "absolute") return w.set(val / 127, true);
  let delta = m.mode === "relative_64" ? val - 64 : m.mode === "relative_2c" ? (val < 64 ? val : val - 128) : ((val & 64) ? -(val & 63) : (val & 63));
  if (m.invert) delta = -delta;
  w.set(S.state[w.inst][w.key] + delta * 0.01 * (m.sens || 1), true);
}

function onClock() {
  const now = performance.now();
  if (now - clock.last > 1000) clock.ticks = [];
  clock.last = now;
  clock.ticks.push(now);
  if (clock.ticks.length > 49) clock.ticks.shift();
  if (clock.ticks.length >= 25) {
    const span = clock.ticks[clock.ticks.length - 1] - clock.ticks[0];
    const bpm = 60000 / (span / (clock.ticks.length - 1) * 24);
    if (Math.abs(bpm - clock.bpm) > 0.6) {
      clock.bpm = Math.round(bpm * 10) / 10;
      $("#tempoChip").textContent = `${Math.round(clock.bpm)} BPM`;
      S.engine && S.engine.setTempo(clock.bpm);
    }
  }
}

let nudged = false;
function nudgeStart() {
  if (nudged) return;
  nudged = true;
  toast("The BeatStep is talking. Click “Start sound” to hear it.");
}

/* MIDI straight into the browser when possible; otherwise relayed by the app. */
let relay = null;
async function connectMidi() {
  const match = (S.bridge?.config?.settings?.device_match || "beatstep").toLowerCase();
  if (navigator.requestMIDIAccess) {
    try {
      const access = await navigator.requestMIDIAccess({ sysex: false });
      const scan = () => {
        let found = 0;
        for (const input of access.inputs.values()) {
          if ((input.name || "").toLowerCase().includes(match)) {
            input.onmidimessage = e => handleMidi(e.data);
            found++;
          } else {
            input.onmidimessage = null;
          }
        }
        if (found) { closeRelay(); setMidiMode("direct", found); }
        else openRelay();
      };
      access.onstatechange = scan;
      scan();
      return;
    } catch (e) {
      console.warn("Web MIDI unavailable, using the app's relay", e);
    }
  }
  openRelay();
}

function openRelay() {
  if (relay) return;
  relay = new EventSource("/api/midi-raw");
  relay.onmessage = e => { try { const m = JSON.parse(e.data); if (m.d) handleMidi(m.d); } catch (err) { /* ignore */ } };
  setMidiMode("relay");
}
function closeRelay() { if (relay) { relay.close(); relay = null; } }

function setMidiMode(mode, n) {
  S.midiMode = mode;
  renderMidiChip(n);
}
function renderMidiChip(n) {
  const chip = $("#midiChip");
  const ports = S.bridge?.status?.ports || [];
  if (S.midiMode === "direct") {
    chip.className = "chip ok";
    chip.textContent = "BeatStep connected";
    chip.title = `MIDI goes straight to this page (${n} port${n === 1 ? "" : "s"}).`;
  } else if (ports.length) {
    chip.className = "chip ok";
    chip.textContent = "BeatStep connected · via app";
    chip.title = "MIDI is relayed by BeatStep Bridge. Works the same, a few milliseconds later.";
  } else {
    chip.className = "chip err";
    chip.textContent = "BeatStep not found";
    chip.title = "Plug it in via USB. You can still play with the mouse and keyboard.";
  }
}

/* ============================================================ hardware map */
function buildMaps() {
  S.ccMap.clear();
  S.padIndex.clear();
  const b = S.bridge?.config?.bindings || {};
  HW.forEach((target, i) => {
    const bind = b[`k${i + 1}`];
    const w = S.knobs[target];
    if (w && w.hw) {
      w.hw.classList.toggle("unbound", !(bind && bind.midi.startsWith("cc:")));
      w.hw.title = bind ? `BeatStep knob ${i + 1} (${bind.midi})` : `BeatStep knob ${i + 1}: not taught yet (Shortcuts screen → Learn all knobs)`;
    }
    if (bind && bind.midi.startsWith("cc:")) {
      S.ccMap.set(bind.midi, { target, mode: bind.encoder_mode, invert: bind.invert, sens: bind.sensitivity || 1 });
    }
  });
  for (let i = 0; i < 16; i++) {
    const bind = b[`p${i + 1}`];
    if (bind && bind.midi.startsWith("note:")) S.padIndex.set(bind.midi, i);
  }
}

/* ============================================================ demo loop */
function toggleDemo() { S.demo ? stopDemo() : startDemo(); }

async function startDemo() {
  await startAudio();
  const bpm = clock.bpm || L.DEMO.bpm;
  S.engine.setTempo(bpm);
  const stepDur = 60 / bpm / 4;
  const d = { step: 0, next: S.ctx.currentTime + 0.08, timer: null };
  d.timer = setInterval(() => {
    while (d.next < S.ctx.currentTime + 0.12) {
      const i = d.step % L.DEMO.steps, t = d.next, e = S.engine;
      for (const pad of L.DEMO.drums[i] || []) e.drumHit(pad, pad === 3 ? (i % 4 === 0 ? 95 : 72) : 110, t);
      const bn = L.DEMO.bass[i]; if (bn !== undefined) { e.bassOn(bn, 105, t); e.bassOff(bn, t + stepDur * 1.6); }
      const mn = L.DEMO.melody[i]; if (mn !== undefined) { e.melodyOn(mn, 90, t); e.melodyOff(mn, t + stepDur * 1.8); }
      d.step++;
      d.next += stepDur;
    }
  }, 25);
  S.demo = d;
  const btn = $("#demoBtn");
  btn.textContent = "Stop demo";
  btn.setAttribute("aria-pressed", "true");
  btn.classList.add("active");
}

function stopDemo() {
  if (!S.demo) return;
  clearInterval(S.demo.timer);
  S.demo = null;
  S.engine && S.engine.releaseAll();
  const btn = $("#demoBtn");
  btn.textContent = "Play demo loop";
  btn.setAttribute("aria-pressed", "false");
  btn.classList.remove("active");
}

/* ============================================================== keyboard */
const PIANO = "awsedftgyhujkolp;".split("");          // C .. E (+1 octave)
const DRUMKEYS = "zxcvbnm,".split("");
window.addEventListener("keydown", e => {
  if (e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
  const tag = (e.target.tagName || "").toLowerCase();
  if (tag === "input" || tag === "select" || tag === "textarea") return;
  const k = e.key.toLowerCase();
  if (k === "[" || k === "]") { S.octave = Math.max(1, Math.min(6, S.octave + (k === "]" ? 1 : -1))); $("#octLabel").textContent = S.octave; return; }
  const di = DRUMKEYS.indexOf(k);
  if (di >= 0) { e.preventDefault(); hit("drums", di, 110); return; }
  if (/^[0-9]$/.test(k)) { e.preventDefault(); hit("hand", (+k + 9) % 10, 95); return; }
  const pi = PIANO.indexOf(k);
  if (pi >= 0) {
    e.preventDefault();
    const target = S.state.keyboard || "melody";
    const note = (S.octave + 1) * 12 + pi - (target === "bass" ? 24 : 0);
    S.keysDown.set(k, { target, note });
    hit(target, 0, 100, note);
  }
});
window.addEventListener("keyup", e => {
  const k = e.key.toLowerCase();
  const held = S.keysDown.get(k);
  if (!held || !S.engine) return;
  S.keysDown.delete(k);
  const t = S.ctx.currentTime;
  held.target === "bass" ? S.engine.bassOff(held.note, t) : S.engine.melodyOff(held.note, t);
});

/* ============================================================ visualizer */
function setupViz() {
  S.viz = new Visualizer($("#viz"));
  const card = $("#vizCard"), btn = $("#vizFull");
  const setMode = m => {
    S.viz.setMode(m);
    S.state.viz = m;
    for (const b of document.querySelectorAll(".viz-modes button")) b.setAttribute("aria-checked", String(b.dataset.mode === m));
  };
  for (const b of document.querySelectorAll(".viz-modes button")) b.addEventListener("click", () => { setMode(b.dataset.mode); save(); });
  setMode(S.state.viz || "rings");
  const toggleFull = () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else if (card.requestFullscreen) card.requestFullscreen().catch(() => toast("Full screen isn't available here."));
  };
  btn.addEventListener("click", toggleFull);
  $("#viz").addEventListener("dblclick", toggleFull);
  document.addEventListener("fullscreenchange", () => {
    btn.textContent = document.fullscreenElement ? "Exit full screen" : "Full screen";
  });
}

/* ================================================================= misc */
function toast(msg, kind = "") {
  const t = el("div", { class: `toast ${kind}`, role: kind === "err" ? "alert" : "status", text: msg });
  $("#toasts").append(t);
  setTimeout(() => t.remove(), 4500);
}

function heartbeat() {
  fetch("/api/synth/heartbeat", { method: "POST", headers: { "Content-Type": "application/json", "X-BSB": "1" }, body: "{}" }).catch(() => {});
}

function listenBridge() {
  const es = new EventSource("/api/events");
  es.onmessage = e => {
    let ev; try { ev = JSON.parse(e.data); } catch { return; }
    if (ev.kind === "ports" && S.bridge) { S.bridge.status.ports = ev.ports; renderMidiChip(); }
  };
}

async function init() {
  try {
    S.bridge = await (await fetch("/api/state", { cache: "no-store" })).json();
    S.state = mergeState(S.bridge.config.synth);
  } catch (e) {
    toast("Couldn't reach BeatStep Bridge. Is the app running?", "err");
  }
  buildUI();
  setupViz();
  buildMaps();
  connectMidi();
  listenBridge();
  heartbeat();
  setInterval(heartbeat, 2000);
  // any click or key on the page can start audio
  const kick = () => { if (!S.ctx) startAudio(); };
  document.addEventListener("click", kick, { once: true });   // after the click, so hiding the start card cannot move the target mid-click
  document.addEventListener("keydown", kick, { once: true });
}

window.__synth = S;     // for tests
init();
