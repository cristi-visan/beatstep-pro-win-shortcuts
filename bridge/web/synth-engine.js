"use strict";
/*
 * BeatStep Bridge synth engine (Web Audio).
 * Pure sound: no DOM, no MIDI. Works on a live AudioContext or an
 * OfflineAudioContext (used to render demos and to test the sound).
 *
 * Instruments: bass (mono, SEQ1), melody (poly, SEQ2), drums (16 pads),
 * hand (live handpan on the pads). Each has four macros, 0..1:
 * tone, shape, character, space.
 */

const mtof = n => 440 * Math.pow(2, (n - 69) / 12);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const expMap = (v, lo, hi) => lo * Math.pow(hi / lo, clamp(v, 0, 1));

/* --------------------------------------------------------------- presets */
const BASS_PRESETS = {
  sub:   { name: "Sub",   wave: "sawtooth", res: 1.5, envAmt: 0.4, glide: 0.04, macros: { tone: 0.32, shape: 0.55, character: 0.08, space: 0.05 } },
  acid:  { name: "Acid",  wave: "sawtooth", res: 13,  envAmt: 4.0, glide: 0.07, macros: { tone: 0.38, shape: 0.25, character: 0.45, space: 0.15 } },
  growl: { name: "Growl", wave: "sawtooth", res: 5,   envAmt: 1.6, glide: 0.03, macros: { tone: 0.52, shape: 0.55, character: 0.88, space: 0.08 } },
  pulse: { name: "Pulse", wave: "square",   res: 3,   envAmt: 1.2, glide: 0.0,  macros: { tone: 0.45, shape: 0.35, character: 0.35, space: 0.12 } },
};

const MELODY_PRESETS = {
  handpan: { name: "Handpan", engine: "handpan", macros: { tone: 0.62, shape: 0.55, character: 0.35, space: 0.45 } },
  glass:   { name: "Glass",   engine: "glass",   macros: { tone: 0.7,  shape: 0.5,  character: 0.35, space: 0.5 } },
  pluck:   { name: "Pluck",   engine: "pluck",   macros: { tone: 0.55, shape: 0.3,  character: 0.3,  space: 0.35 } },
  pad:     { name: "Pad",     engine: "pad",     macros: { tone: 0.45, shape: 0.7,  character: 0.5,  space: 0.65 } },
  lead:    { name: "Dark lead", engine: "lead",  macros: { tone: 0.5,  shape: 0.35, character: 0.6,  space: 0.3 } },
};

const KIT_NAMES = { electronic: "Electronic", industrial: "Industrial", organic: "Organic" };
const KIT_MACROS = {
  electronic: { tone: 0.92, shape: 0.5, character: 0.25, space: 0.12 },
  industrial: { tone: 0.82, shape: 0.55, character: 0.75, space: 0.3 },
  organic:    { tone: 0.9,  shape: 0.5, character: 0.15, space: 0.3 },
};

const SCALES = {
  kurd:     { name: "Kurd",     steps: [0, 7, 8, 10, 12, 14, 15, 17, 19] },
  celtic:   { name: "Celtic minor", steps: [0, 7, 10, 12, 14, 15, 17, 19, 22] },
  hijaz:    { name: "Hijaz",    steps: [0, 7, 8, 11, 12, 14, 15, 17, 19] },
  amara:    { name: "Amara",    steps: [0, 7, 10, 12, 14, 15, 19, 22, 24] },
  integral: { name: "Integral", steps: [0, 7, 8, 10, 12, 14, 15, 19, 20] },
  sabye:    { name: "Sabye (major)", steps: [0, 7, 9, 11, 12, 14, 16, 19, 21] },
};

/* Pad index (0..15) -> MIDI note for the live handpan. Pad 1 = the ding. */
function handpanNote(index, scaleKey, root) {
  const steps = (SCALES[scaleKey] || SCALES.kurd).steps;
  const n = steps.length;
  if (index < n) return root + steps[index];
  const k = index - n;
  const ring = n - 1;                                    // notes around the ding
  return root + steps[1 + (k % ring)] + 12 * (1 + Math.floor(k / ring));
}

/* ------------------------------------------------------ advanced layer */
/* Note divisions in beats (quarter notes). */
const DIVS = { "1/1": 4, "1/2": 2, "1/4": 1, "1/8": 0.5, "1/16": 0.25, "1/32": 0.125,
  "1/2d": 3, "1/4d": 1.5, "1/8d": 0.75, "1/16d": 0.375, "1/2t": 4 / 3, "1/4t": 2 / 3, "1/8t": 1 / 3, "1/16t": 1 / 6 };

/* Channel strip on every instrument. Neutral defaults: sounds exactly like the basic mode. */
function stripDefaults() {
  return {
    fltType: "off", cutoff: 2400, res: 0.25, envAmt: 0,
    fA: 0.005, fD: 0.35, fS: 0, fR: 0.3,
    lfoWave: "sine", lfoSync: "off", lfoRate: 2, lfoCut: 0, lfoAmp: 0, lfoPan: 0,
    gateOn: false, gateSteps: [1, 0, 1, 0, 1, 1, 0, 1, 1, 0, 1, 0, 1, 0, 1, 1], gateDiv: "1/16", gateDepth: 1, gateLen: 0.7, gateSmooth: 0.004,
    driveType: "soft", drive: 0, bits: 16,
    modType: "off", modRate: 0.6, modDepth: 0.5, modFb: 0.3, modMix: 0.45,
    eqLow: 0, eqMid: 0, eqMidF: 1000, eqHigh: 0,
    compOn: false, compThr: -20, compRatio: 4, compAtk: 0.01, compRel: 0.2, compGain: 0,
    vol: 0, pan: 0, velSens: 1, rev: null, del: null,
  };
}

/* Full subtractive voice for Bass and Melody (used when voice.on). */
function voiceDefaults(inst) {
  const bass = inst === "bass";
  return {
    on: false,
    w1: "sawtooth", w2: bass ? "square" : "sawtooth", oct: 0, semi2: bass ? 0 : 7, det2: bass ? 6 : 9, mix: 0.4, sub: bass ? 0.55 : 0, noise: 0,
    vfType: "lowpass", vfCut: bass ? 380 : 1600, vfRes: bass ? 0.45 : 0.25, vfKey: 0.5, vfEnv: bass ? 0.55 : 0.35, vfVel: 0.4,
    fa: 0.002, fd: bass ? 0.28 : 0.5, fs: bass ? 0.1 : 0.3, fr: 0.25,
    aa: bass ? 0.002 : 0.01, ad: 0.4, as: bass ? 0.75 : 0.6, ar: bass ? 0.12 : 0.45, ampVel: 0.6,
    vlWave: "sine", vlSync: "off", vlRate: 5.2, vlPitch: 0, vlCut: 0,
    glide: bass ? 0.06 : 0, legato: true,
  };
}

function padDefaults() { return { tune: 0, decay: 1, level: 1, pan: 0, mute: false }; }

/* Master defaults reproduce the basic mode's fixed settings. delFb null = follows the Delay knob. */
function masterAdvDefaults() {
  return {
    eqLow: 0, eqMid: 0, eqMidF: 1200, eqHigh: 0,
    compThr: -14, compRatio: 2.5, compAtk: 0.012, compRel: 0.25,
    revSize: 4.8, revDamp: 5200, revPre: 0.025,
    delDiv: "1/8d", delFb: null, delTone: 3200,
  };
}

function fillDefaults(obj, def) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return def;
  for (const [k, v] of Object.entries(def)) {
    if (obj[k] === undefined) obj[k] = v;
    else if (Array.isArray(v) && (!Array.isArray(obj[k]) || obj[k].length !== v.length)) obj[k] = v;
  }
  return obj;
}

/* Fills in any advanced settings an older saved state doesn't have. Mutates and returns state. */
function ensureAdv(state) {
  for (const inst of ["bass", "melody", "hand", "drums"]) {
    if (!state[inst]) continue;
    state[inst].adv = fillDefaults(state[inst].adv, stripDefaults());
  }
  for (const inst of ["bass", "melody"]) if (state[inst]) state[inst].voice = fillDefaults(state[inst].voice, voiceDefaults(inst));
  if (state.drums) {
    const pads = Array.isArray(state.drums.pads) ? state.drums.pads : [];
    state.drums.pads = Array.from({ length: 16 }, (_, i) => fillDefaults(pads[i], padDefaults()));
  }
  if (state.master) state.master.adv = fillDefaults(state.master.adv, masterAdvDefaults());
  return state;
}

/* UI descriptions of every advanced parameter (shared so any front end can build its panels). */
const K_ = (key, label, min, max, unit = "", curve = "lin", extra = {}) => ({ kind: "knob", key, label, min, max, unit, curve, ...extra });
const SEL_ = (key, label, options) => ({ kind: "select", key, label, options });
const TOG_ = (key, label) => ({ kind: "toggle", key, label });
const WAVES = [["sine", "Sine"], ["triangle", "Triangle"], ["sawtooth", "Saw"], ["square", "Square"]];
const SYNC_OPTS = [["off", "Free (Hz)"], ...["1/1", "1/2", "1/4", "1/8", "1/16", "1/32", "1/4d", "1/8d", "1/16d", "1/4t", "1/8t", "1/16t"].map(k => [k, k])];
const ENV4 = (a, d, s, r) => [K_(a, "Attack", 0.001, 4, "s", "log"), K_(d, "Decay", 0.01, 6, "s", "log"), K_(s, "Sustain", 0, 1, "%"), K_(r, "Release", 0.01, 8, "s", "log")];
const EQ4 = [K_("eqLow", "Low", -15, 15, "dB"), K_("eqMid", "Mid", -15, 15, "dB"), K_("eqMidF", "Mid freq", 150, 8000, "Hz", "log"), K_("eqHigh", "High", -15, 15, "dB")];

const ADV_SPEC = {
  strip: [
    { id: "filter", title: "Filter", items: [
      SEL_("fltType", "Type", [["off", "Off"], ["lp12", "Low-pass 12 dB"], ["lp24", "Low-pass 24 dB"], ["hp12", "High-pass 12 dB"], ["hp24", "High-pass 24 dB"], ["bp", "Band-pass"], ["notch", "Notch"]]),
      K_("cutoff", "Cutoff", 20, 20000, "Hz", "log"), K_("res", "Resonance", 0, 1, "%"), K_("envAmt", "Env amount", -1, 1, "%")] },
    { id: "fenv", title: "Filter envelope", items: ENV4("fA", "fD", "fS", "fR") },
    { id: "lfo", title: "LFO", items: [SEL_("lfoWave", "Wave", WAVES), SEL_("lfoSync", "Sync", SYNC_OPTS),
      K_("lfoRate", "Rate", 0.05, 20, "Hz", "log"), K_("lfoCut", "→ Cutoff", 0, 1, "%"), K_("lfoAmp", "→ Volume", 0, 1, "%"), K_("lfoPan", "→ Pan", 0, 1, "%")] },
    { id: "gate", title: "Gate (rhythmic)", items: [TOG_("gateOn", "On"), { kind: "steps", key: "gateSteps", label: "Pattern" },
      SEL_("gateDiv", "Step", [["1/8", "1/8"], ["1/16", "1/16"], ["1/32", "1/32"], ["1/8t", "1/8t"], ["1/16t", "1/16t"]]),
      K_("gateDepth", "Depth", 0, 1, "%"), K_("gateLen", "Length", 0.05, 1, "%"), K_("gateSmooth", "Smooth", 0.001, 0.05, "ms", "log")] },
    { id: "drive", title: "Drive and bitcrush", items: [SEL_("driveType", "Type", [["soft", "Soft"], ["hard", "Hard clip"], ["fold", "Wavefold"], ["tube", "Tube"]]),
      K_("drive", "Drive", 0, 1, "%"), K_("bits", "Bits", 2, 16, "bit", "lin", { step: 1 })] },
    { id: "mod", title: "Chorus, flanger, phaser", items: [SEL_("modType", "Type", [["off", "Off"], ["chorus", "Chorus"], ["flanger", "Flanger"], ["phaser", "Phaser"]]),
      K_("modRate", "Rate", 0.05, 8, "Hz", "log"), K_("modDepth", "Depth", 0, 1, "%"), K_("modFb", "Feedback", 0, 0.95, "%"), K_("modMix", "Mix", 0, 1, "%")] },
    { id: "eq", title: "EQ", items: EQ4 },
    { id: "comp", title: "Compressor", items: [TOG_("compOn", "On"), K_("compThr", "Threshold", -50, 0, "dB"), K_("compRatio", "Ratio", 1, 20, ":1", "log"),
      K_("compAtk", "Attack", 0.001, 0.2, "ms", "log"), K_("compRel", "Release", 0.02, 1, "ms", "log"), K_("compGain", "Makeup", 0, 18, "dB")] },
    { id: "mix", title: "Mix", items: [K_("vol", "Volume", -40, 6, "dB"), K_("pan", "Pan", -1, 1, "pan"), K_("velSens", "Velocity", 0, 1, "%"),
      K_("rev", "Reverb send", 0, 1, "%", "lin", { auto: "Space" }), K_("del", "Delay send", 0, 1, "%", "lin", { auto: "Space" })] },
  ],
  voice: [
    { id: "osc", title: "Oscillators", items: [SEL_("w1", "Osc 1", WAVES), SEL_("w2", "Osc 2", WAVES), K_("oct", "Octave", -2, 2, "oct", "lin", { step: 1 }),
      K_("semi2", "Osc 2 pitch", -24, 24, "st", "lin", { step: 1 }), K_("det2", "Detune", 0, 50, "ct"), K_("mix", "Osc mix", 0, 1, "%"), K_("sub", "Sub", 0, 1, "%"), K_("noise", "Noise", 0, 1, "%")] },
    { id: "vf", title: "Filter", items: [SEL_("vfType", "Type", [["lowpass", "Low-pass"], ["highpass", "High-pass"], ["bandpass", "Band-pass"]]),
      K_("vfCut", "Cutoff", 30, 16000, "Hz", "log"), K_("vfRes", "Resonance", 0, 1, "%"), K_("vfKey", "Key track", 0, 1, "%"), K_("vfEnv", "Env amount", -1, 1, "%"), K_("vfVel", "Velocity", 0, 1, "%")] },
    { id: "vfenv", title: "Filter envelope", items: ENV4("fa", "fd", "fs", "fr") },
    { id: "aenv", title: "Amp envelope", items: [...ENV4("aa", "ad", "as", "ar"), K_("ampVel", "Velocity", 0, 1, "%")] },
    { id: "vlfo", title: "Vibrato LFO", items: [SEL_("vlWave", "Wave", WAVES), SEL_("vlSync", "Sync", SYNC_OPTS),
      K_("vlRate", "Rate", 0.05, 20, "Hz", "log"), K_("vlPitch", "→ Pitch", 0, 100, "ct"), K_("vlCut", "→ Cutoff", 0, 1, "%")] },
    { id: "glide", title: "Glide", items: [K_("glide", "Glide", 0, 1, "s"), TOG_("legato", "Legato (no retrigger)")] },
  ],
  pad: [K_("tune", "Tune", -24, 24, "st", "lin", { step: 1 }), K_("decay", "Decay", 0.25, 4, "×", "log"), K_("level", "Level", 0, 1.5, "%"), K_("pan", "Pan", -1, 1, "pan"), TOG_("mute", "Mute")],
  master: [
    { id: "meq", title: "Master EQ", items: EQ4 },
    { id: "mcomp", title: "Bus compressor", items: [K_("compThr", "Threshold", -40, 0, "dB"), K_("compRatio", "Ratio", 1, 20, ":1", "log"),
      K_("compAtk", "Attack", 0.001, 0.2, "ms", "log"), K_("compRel", "Release", 0.02, 1, "ms", "log")] },
    { id: "mrev", title: "Reverb", items: [K_("revSize", "Size", 0.5, 10, "s", "log"), K_("revDamp", "Damping", 800, 16000, "Hz", "log"), K_("revPre", "Pre-delay", 0, 0.2, "ms")] },
    { id: "mdel", title: "Delay", items: [SEL_("delDiv", "Time", [["1/4", "1/4"], ["1/8", "1/8"], ["1/16", "1/16"], ["1/4d", "1/4 dotted"], ["1/8d", "1/8 dotted"], ["1/4t", "1/4 triplet"], ["1/8t", "1/8 triplet"]]),
      K_("delFb", "Feedback", 0, 0.95, "%", "lin", { auto: "Delay knob" }), K_("delTone", "Tone", 500, 12000, "Hz", "log")] },
  ],
};

function defaultState() {
  return ensureAdv({
    v: 2,
    bass:   { preset: "growl", ...BASS_PRESETS.growl.macros },
    melody: { preset: "handpan", ...MELODY_PRESETS.handpan.macros },
    drums:  { kit: "electronic", ...KIT_MACROS.electronic },
    hand:   { scale: "kurd", root: 50, tone: 0.62, shape: 0.6, character: 0.35, space: 0.5 },
    master: { volume: 0.8, reverb: 0.55, delay: 0.35, drive: 0.15 },
    routing: { bass: 1, melody: 2, drums: 10, hand: 0 },   // hand 0 = any other channel
    keyboard: "melody",
    viz: "rings",
  });
}

/* -------------------------------------------------------------- helpers */
const curveCache = new Map();
function driveCurve(amount) {
  const k = Math.round(clamp(amount, 0, 1) * 40) / 40;
  if (curveCache.has(k)) return curveCache.get(k);
  const n = 2048, c = new Float32Array(n), g = 0.4 + k * 30;
  const norm = Math.tanh(g);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    c[i] = k === 0 ? x : Math.tanh(g * x) / norm;
  }
  curveCache.set(k, c);
  return c;
}

/* channel drive: four characters, amount 0..1 */
function shapeCurve(type, amount) {
  const k = Math.round(clamp(amount, 0, 1) * 50) / 50, key = `${type}:${k}`;
  if (curveCache.has(key)) return curveCache.get(key);
  const n = 2048, c = new Float32Array(n), g = 1 + k * 24;
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    let y;
    if (type === "hard") y = clamp(x * g, -1, 1);
    else if (type === "fold") y = Math.sin(x * (1 + k * 9) * Math.PI / 2);
    else if (type === "tube") { const z = x * g; y = z >= 0 ? Math.tanh(z) : Math.tanh(z * 0.6) / 0.85; y = clamp(y, -1, 1); }
    else y = Math.tanh(x * g) / Math.tanh(g);
    c[i] = y;
  }
  curveCache.set(key, c);
  return c;
}

/* bit reduction as a staircase curve */
function crushCurve(bits) {
  const b = Math.round(clamp(bits, 1, 16)), key = `crush:${b}`;
  if (curveCache.has(key)) return curveCache.get(key);
  const n = 8192, c = new Float32Array(n), steps = Math.pow(2, b - 1);
  for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * 2 - 1; c[i] = Math.round(x * steps) / steps; }
  curveCache.set(key, c);
  return c;
}

const dbToGain = db => Math.pow(10, db / 20);

function softClipCurve() {
  const n = 4096, c = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    const a = Math.abs(x);
    // linear up to 0.7, then a smooth knee that never exceeds 0.98
    c[i] = Math.sign(x) * (a < 0.7 ? a : 0.7 + 0.28 * Math.tanh((a - 0.7) / 0.28));
  }
  return c;
}

class SynthEngine {
  constructor(ctx, state) {
    this.ctx = ctx;
    this.state = ensureAdv(state || defaultState());
    this.bpm = 120;
    this.gridT0 = 0;                    // audio time of beat 0, keeps gates and synced LFOs on the beat
    this.onNote = null;                 // (inst, info) -> void, for UI lights
    this.onNoteOff = null;              // (inst, info) -> void
    this._noise = this._makeNoise(2);
    this._tune = 1;                     // drum pad tuning, set per hit
    this._drumDest = null;
    this._buildMaster();
    this.bass = this._buildBass();
    this._buildVoiceLfo(this.bass);
    this.melody = this._buildInstrumentBus("melody");
    this.melody.voices = new Map();
    this.melody.all = [];
    this._buildVoiceLfo(this.melody);
    this.hand = this._buildInstrumentBus("hand");
    this.hand.voices = [];
    this.drums = this._buildDrums();
    this.applyAll();
  }

  /* ============================================================ master */
  _buildMaster() {
    const c = this.ctx;
    this.masterIn = c.createGain();
    this.masterIn.gain.value = 0.55;
    this.masterDrive = c.createWaveShaper();
    this.masterDrive.oversample = "2x";
    this.driveMakeup = c.createGain();
    this.comp = c.createDynamicsCompressor();          // gentle glue, not a squash
    this.comp.threshold.value = -14;
    this.comp.knee.value = 12;
    this.comp.ratio.value = 2.5;
    this.comp.attack.value = 0.012;
    this.comp.release.value = 0.25;
    this.masterGain = c.createGain();
    this.clipper = c.createWaveShaper();               // soft safety clip instead of a limiter
    this.clipper.curve = softClipCurve();
    this.clipper.oversample = "4x";
    this.mEqL = c.createBiquadFilter(); this.mEqL.type = "lowshelf"; this.mEqL.frequency.value = 160;
    this.mEqM = c.createBiquadFilter(); this.mEqM.type = "peaking"; this.mEqM.Q.value = 0.8;
    this.mEqH = c.createBiquadFilter(); this.mEqH.type = "highshelf"; this.mEqH.frequency.value = 6000;
    this.masterIn.connect(this.masterDrive).connect(this.driveMakeup).connect(this.comp);
    this.comp.connect(this.mEqL).connect(this.mEqM).connect(this.mEqH).connect(this.masterGain).connect(this.clipper).connect(c.destination);
    this._revSize = 4.8;

    // reverb: long dark hall
    this.revIn = c.createGain();
    this.revPre = c.createDelay(0.2);
    this.revPre.delayTime.value = 0.025;
    this.conv = c.createConvolver();
    this.conv.buffer = this._makeImpulse(4.8);
    this.revDamp = c.createBiquadFilter();
    this.revDamp.type = "lowpass";
    this.revDamp.frequency.value = 5200;
    this.revOut = c.createGain();
    this.revIn.connect(this.revPre).connect(this.conv).connect(this.revDamp).connect(this.revOut).connect(this.comp);

    // tempo-synced ping-pong delay (dotted eighth)
    this.delIn = c.createGain();
    this.delL = c.createDelay(4);
    this.delR = c.createDelay(4);
    this.delFb = c.createGain();
    this.delTone = c.createBiquadFilter();
    this.delTone.type = "lowpass";
    this.delTone.frequency.value = 3200;
    this.delHp = c.createBiquadFilter();
    this.delHp.type = "highpass";
    this.delHp.frequency.value = 180;
    const merge = c.createChannelMerger(2);
    this.delOut = c.createGain();
    this.delIn.connect(this.delHp).connect(this.delL);
    this.delL.connect(this.delR);
    this.delR.connect(this.delTone).connect(this.delFb).connect(this.delL);
    this.delL.connect(merge, 0, 0);
    this.delR.connect(merge, 0, 1);
    merge.connect(this.delOut).connect(this.comp);
    this.delOut.connect(this.revIn);       // a little delay into the reverb = depth
  }

  _makeNoise(seconds) {
    const c = this.ctx, len = Math.floor(c.sampleRate * seconds);
    const buf = c.createBuffer(1, len, c.sampleRate), d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    return buf;
  }

  _makeImpulse(seconds) {
    const c = this.ctx, len = Math.floor(c.sampleRate * seconds);
    const buf = c.createBuffer(2, len, c.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < len; i++) {
        const t = i / len;
        // darker as it decays: one-pole lowpass whose cutoff falls over time
        const a = 0.15 + 0.8 * Math.pow(1 - t, 2);
        lp += a * ((Math.random() * 2 - 1) - lp);
        const early = i < c.sampleRate * 0.08 && Math.random() < 0.004 ? (Math.random() * 2 - 1) * 2 : 0;
        d[i] = (lp * 1.6 + early) * Math.pow(1 - t, 3.2);
      }
    }
    return buf;
  }

  setTempo(bpm) {
    if (!bpm || !isFinite(bpm)) return;
    const changed = Math.abs(clamp(bpm, 40, 240) - this.bpm) > 0.01;
    this.bpm = clamp(bpm, 40, 240);
    const t = this.ctx.currentTime;
    const a = this.state.master.adv;
    const dt = Math.min(3.9, (60 / this.bpm) * (DIVS[a.delDiv] || 0.75));
    this.delL.delayTime.setTargetAtTime(dt, t, 0.05);
    this.delR.delayTime.setTargetAtTime(dt, t, 0.05);
    if (changed || !this._timed) { this._timed = true; this._applyTiming(); }
  }

  /* where beat 0 is (the sequencer calls this when it starts), so gates land on the beat */
  setGrid(t0) {
    this.gridT0 = t0;
    for (const inst of ["bass", "melody", "hand", "drums"]) if (this[inst] && this[inst].strip) this[inst].strip.gateSig = "";
    this._applyTiming();
  }

  _rate(sync, hz) { return sync && sync !== "off" && DIVS[sync] ? this.bpm / 60 / DIVS[sync] : hz; }

  /* everything that depends on tempo: synced LFOs and gates */
  _applyTiming() {
    const t = this.ctx.currentTime;
    for (const inst of ["bass", "melody", "hand", "drums"]) {
      const bus = this[inst];
      if (!bus || !bus.strip) continue;
      const a = this.state[inst].adv;
      bus.strip.lfo.frequency.setTargetAtTime(this._rate(a.lfoSync, a.lfoRate), t, 0.02);
      this._applyGate(bus, a);
      if (bus.vlfo) { const v = this.state[inst].voice; bus.vlfo.frequency.setTargetAtTime(this._rate(v.vlSync, v.vlRate), t, 0.02); }
    }
  }

  /* ================================================ instrument plumbing */
  _buildInstrumentBus(name) {
    const c = this.ctx;
    const bus = { name };
    bus.input = c.createGain();
    bus.filter = c.createBiquadFilter();
    bus.filter.type = "lowpass";
    bus.filter.Q.value = 0.5;
    bus.out = c.createGain();
    bus.revSend = c.createGain();
    bus.delSend = c.createGain();
    bus.input.connect(bus.filter);
    bus.strip = this._buildStrip(bus.filter, bus.out);
    bus.out.connect(this.masterIn);
    bus.out.connect(bus.revSend).connect(this.revIn);
    bus.out.connect(bus.delSend).connect(this.delIn);
    return bus;
  }

  _applySpace(bus, space) {
    const t = this.ctx.currentTime;
    const a = this.state[bus.name] && this.state[bus.name].adv;
    const rev = a && a.rev != null ? a.rev * 0.9 : space * 0.9;
    const del = a && a.del != null ? a.del * 0.6 : space * space * 0.6;
    bus.revSend.gain.setTargetAtTime(rev, t, 0.03);
    bus.delSend.gain.setTargetAtTime(del, t, 0.03);
  }

  /* ===================================================== channel strip */
  /* src -> drive -> crush -> filter (env + LFO) -> mod FX -> gate -> EQ -> comp -> tremolo -> pan -> volume -> dest */
  _buildStrip(src, dest) {
    const c = this.ctx, s = { held: 0, gateSig: "" };
    const G = (v = 1) => { const g = c.createGain(); g.gain.value = v; return g; };
    const BQ = (type, f = 1000) => { const b = c.createBiquadFilter(); b.type = type; b.frequency.value = f; return b; };
    s.drive = c.createWaveShaper(); s.drive.oversample = "2x";
    s.driveMk = G();
    s.crush = c.createWaveShaper();
    s.f1 = BQ("lowpass", 20000); s.f2 = BQ("lowpass", 20000);
    s.f1.Q.value = 0; s.f2.Q.value = 0;
    // filter envelope: a 0..1 control signal scaled to cents on the filters' detune
    s.envSrc = c.createConstantSource(); s.envSrc.offset.value = 0; s.envSrc.start();
    s.envAmt = G(0);
    s.envSrc.connect(s.envAmt); s.envAmt.connect(s.f1.detune); s.envAmt.connect(s.f2.detune);
    // LFO
    s.lfo = c.createOscillator(); s.lfo.start();
    s.lfoCut = G(0); s.lfoAmp = G(0); s.lfoPan = G(0);
    s.lfo.connect(s.lfoCut); s.lfoCut.connect(s.f1.detune); s.lfoCut.connect(s.f2.detune);
    // modulation FX: chorus / flanger share a modulated delay, the phaser is four allpasses
    s.modIn = G(); s.dry = G(1); s.modOut = G();
    s.cfDelay = c.createDelay(0.1); s.cfDelay.delayTime.value = 0.02; s.cfFb = G(0); s.cfWet = G(0);
    s.modLfo = c.createOscillator(); s.modLfo.type = "triangle"; s.modLfo.start();
    s.modLfoD = G(0); s.modLfoP = G(0);
    s.modLfo.connect(s.modLfoD).connect(s.cfDelay.delayTime);
    s.modLfo.connect(s.modLfoP);
    s.aps = [0, 1, 2, 3].map(i => { const ap = BQ("allpass", 500 + i * 400); ap.Q.value = 0.6; s.modLfoP.connect(ap.detune); return ap; });
    s.phFbDelay = c.createDelay(0.01); s.phFbDelay.delayTime.value = 0.0015; s.phFb = G(0); s.phWet = G(0);
    s.modIn.connect(s.dry).connect(s.modOut);
    s.modIn.connect(s.cfDelay); s.cfDelay.connect(s.cfWet).connect(s.modOut); s.cfDelay.connect(s.cfFb).connect(s.cfDelay);
    s.modIn.connect(s.aps[0]); s.aps[0].connect(s.aps[1]).connect(s.aps[2]).connect(s.aps[3]);
    s.aps[3].connect(s.phWet).connect(s.modOut); s.aps[3].connect(s.phFbDelay).connect(s.phFb).connect(s.aps[0]);
    // gate, EQ, compressor, tremolo, pan, volume
    s.gate = G(1);
    s.eqL = BQ("lowshelf", 180); s.eqM = BQ("peaking", 1000); s.eqM.Q.value = 0.9; s.eqH = BQ("highshelf", 5000);
    s.comp = c.createDynamicsCompressor(); s.compMk = G(); s.compDry = G(1); s.compWet = G(0);   // compressor fully bypassed when off
    s.trem = G(1);
    s.lfoAmp.connect(s.trem.gain);
    s.pan = c.createStereoPanner ? c.createStereoPanner() : null;
    if (s.pan) { s.pan.channelCount = 2; s.pan.channelCountMode = "explicit"; }   // centre = unity for mono sources
    s.vol = G(1);
    src.connect(s.drive).connect(s.driveMk).connect(s.crush).connect(s.f1).connect(s.f2).connect(s.modIn);
    s.modOut.connect(s.gate).connect(s.eqL).connect(s.eqM).connect(s.eqH);
    s.eqH.connect(s.compDry).connect(s.trem);
    s.eqH.connect(s.comp).connect(s.compMk).connect(s.compWet).connect(s.trem);
    if (s.pan) { s.lfo.connect(s.lfoPan).connect(s.pan.pan); s.trem.connect(s.pan).connect(s.vol); } else s.trem.connect(s.vol);
    s.vol.connect(dest);
    s._cfOn = s._phOn = s._compOn = true;
    return s;
  }

  applyStrip(inst) {
    const bus = this[inst], s = bus && bus.strip;
    if (!s) return;
    const a = this.state[inst].adv, t = this.ctx.currentTime, ny = this.ctx.sampleRate * 0.45;
    const T = (p, v) => p.setTargetAtTime(v, t, 0.02);
    // drive and crush
    s.drive.curve = a.drive > 0.005 ? shapeCurve(a.driveType, a.drive) : null;
    T(s.driveMk.gain, a.drive > 0.005 ? 1 / (1 + a.drive * (a.driveType === "fold" ? 0.3 : 1.1)) : 1);
    s.crush.curve = a.bits < 15.5 ? crushCurve(a.bits) : null;
    // filter
    const type = a.fltType, on = type !== "off", cut = clamp(a.cutoff, 20, ny);
    const pass = f => { f.type = "lowpass"; T(f.frequency, ny); f.Q.value = 0; };
    if (!on) { pass(s.f1); pass(s.f2); }
    else if (type === "bp" || type === "notch") {
      s.f1.type = type === "bp" ? "bandpass" : "notch"; T(s.f1.frequency, cut); s.f1.Q.value = 0.7 + a.res * (type === "bp" ? 12 : 6);
      pass(s.f2);
    } else {
      const kind = type.startsWith("hp") ? "highpass" : "lowpass", four = type.endsWith("24");
      s.f1.type = kind; T(s.f1.frequency, cut); s.f1.Q.value = a.res * (four ? 18 : 24);
      if (four) { s.f2.type = kind; T(s.f2.frequency, cut); s.f2.Q.value = a.res * 4; } else pass(s.f2);
    }
    T(s.envAmt.gain, on ? a.envAmt * 4800 : 0);
    // LFO
    s.lfo.type = a.lfoWave;
    T(s.lfoCut.gain, on ? a.lfoCut * 3600 : 0);
    T(s.lfoAmp.gain, a.lfoAmp * 0.5);
    T(s.trem.gain, 1 - a.lfoAmp * 0.5);
    T(s.lfoPan.gain, a.lfoPan);
    if (s.pan) T(s.pan.pan, clamp(a.pan, -1, 1));
    // mod FX
    const mt = a.modType;
    T(s.modLfo.frequency, a.modRate);
    T(s.dry.gain, mt === "off" ? 1 : 1 - a.modMix * 0.5);
    T(s.cfWet.gain, mt === "chorus" || mt === "flanger" ? a.modMix : 0);
    T(s.phWet.gain, mt === "phaser" ? a.modMix : 0);
    if (mt === "chorus") { T(s.cfDelay.delayTime, 0.018); T(s.modLfoD.gain, 0.007 * a.modDepth); T(s.cfFb.gain, a.modFb * 0.3); }
    else if (mt === "flanger") { T(s.cfDelay.delayTime, 0.0028); T(s.modLfoD.gain, 0.0024 * a.modDepth); T(s.cfFb.gain, a.modFb * 0.9); }
    else { T(s.modLfoD.gain, 0); T(s.cfFb.gain, 0); }
    T(s.modLfoP.gain, mt === "phaser" ? 2400 * a.modDepth : 0);
    T(s.phFb.gain, mt === "phaser" ? a.modFb * 0.7 : 0);
    // EQ and compressor
    T(s.eqL.gain, a.eqLow); T(s.eqM.gain, a.eqMid); T(s.eqM.frequency, a.eqMidF); T(s.eqH.gain, a.eqHigh);
    if (a.compOn) {
      T(s.comp.threshold, a.compThr); T(s.comp.ratio, a.compRatio); T(s.comp.attack, a.compAtk); T(s.comp.release, a.compRel);
      s.comp.knee.value = 6; T(s.compMk.gain, dbToGain(a.compGain));
    }
    T(s.compDry.gain, a.compOn ? 0 : 1); T(s.compWet.gain, a.compOn ? 1 : 0);
    // effects that are off are unplugged so they cost no CPU on a tablet
    const link = (flag, from, to, on) => { if (s[flag] === on) return; s[flag] = on; if (on) from.connect(to); else from.disconnect(to); };
    link("_cfOn", s.modIn, s.cfDelay, mt === "chorus" || mt === "flanger");
    link("_phOn", s.modIn, s.aps[0], mt === "phaser");
    link("_compOn", s.eqH, s.comp, !!a.compOn);
    T(s.vol.gain, a.vol <= -39.5 ? 0 : dbToGain(a.vol));
    this._applyTiming();
  }

  /* rhythmic gate: a looping control buffer drives the gate gain, phase-locked to the grid */
  _applyGate(bus, a) {
    const s = bus.strip, c = this.ctx;
    const sig = a.gateOn ? [a.gateSteps.join(""), a.gateDiv, a.gateDepth, a.gateLen, a.gateSmooth, this.bpm.toFixed(2), this.gridT0].join("|") : "off";
    if (sig === s.gateSig) return;
    s.gateSig = sig;
    const t = c.currentTime + 0.005;
    if (s.gateSrc) { try { s.gateSrc.stop(t); } catch (e) { /* ok */ } s.gateSrc = null; }
    s.gate.gain.cancelScheduledValues(t);
    if (!a.gateOn) { s.gate.gain.setValueAtTime(1, t); return; }
    const steps = 16, stepDur = (DIVS[a.gateDiv] || 0.25) * 60 / this.bpm, total = stepDur * steps;
    const sr = c.sampleRate, len = Math.max(32, Math.round(total * sr)), buf = c.createBuffer(1, len, sr), d = buf.getChannelData(0);
    const lo = 1 - a.gateDepth, sm = Math.max(1, Math.round(a.gateSmooth * sr)), stepN = len / steps;
    let level = lo;
    for (let i = 0; i < steps; i++) {
      const on = !!a.gateSteps[i], j0 = Math.round(i * stepN), j1 = Math.round((i + 1) * stepN), off = j0 + Math.round(stepN * a.gateLen);
      for (let j = j0; j < j1; j++) {
        const target = on && j < off ? 1 : lo;
        const k = 1 / sm;
        level += (target - level) * Math.min(1, k * 2.2);
        d[j] = level;
      }
    }
    const src = c.createBufferSource();
    src.buffer = buf; src.loop = true;
    s.gate.gain.setValueAtTime(0, t);
    src.connect(s.gate.gain);
    const off = (((t - this.gridT0) % total) + total) % total;
    src.start(t, off);
    s.gateSrc = src;
  }

  _hold(p, t) {
    if (p.cancelAndHoldAtTime) p.cancelAndHoldAtTime(t);
    else p.cancelScheduledValues(t);
  }

  /* filter envelope on the strip: held notes keep it open, last note off releases it */
  _stripOn(inst, t, oneShot, noCount) {
    const bus = this[inst], s = bus && bus.strip;
    if (!s) return;
    const a = this.state[inst].adv;
    if (!oneShot && !noCount) s.held++;
    if (a.fltType === "off" || !a.envAmt) return;
    const p = s.envSrc.offset;
    this._hold(p, t);
    p.linearRampToValueAtTime(1, t + a.fA);
    p.setTargetAtTime(a.fS, t + a.fA, a.fD / 4);
    if (oneShot && s.held === 0) { p.setTargetAtTime(0, t + a.fA + a.fD, a.fR / 4); }
  }

  _stripOff(inst, t) {
    const bus = this[inst], s = bus && bus.strip;
    if (!s) return;
    s.held = Math.max(0, s.held - 1);
    if (s.held) return;
    const a = this.state[inst].adv;
    if (a.fltType === "off" || !a.envAmt) return;
    this._hold(s.envSrc.offset, t);
    s.envSrc.offset.setTargetAtTime(0, t, a.fR / 4);
  }

  _vel(inst, vel) {
    const a = this.state[inst] && this.state[inst].adv;
    const sens = a ? clamp(a.velSens, 0, 1) : 1;
    return 127 - sens * (127 - clamp(vel, 1, 127));
  }

  /* one LFO per instrument for the custom voices: vibrato and filter wobble */
  _buildVoiceLfo(bus) {
    const c = this.ctx;
    bus.vlfo = c.createOscillator();
    bus.vlfoP = c.createGain(); bus.vlfoC = c.createGain();
    bus.vlfoP.gain.value = 0; bus.vlfoC.gain.value = 0;
    bus.vlfo.connect(bus.vlfoP); bus.vlfo.connect(bus.vlfoC);
    bus.vlfo.start();
  }

  _applyVoiceLfo(inst) {
    const bus = this[inst], v = this.state[inst].voice, t = this.ctx.currentTime;
    if (!bus.vlfo || !v) return;
    bus.vlfo.type = v.vlWave;
    bus.vlfo.frequency.setTargetAtTime(this._rate(v.vlSync, v.vlRate), t, 0.02);
    bus.vlfoP.gain.setTargetAtTime(v.vlPitch, t, 0.02);
    bus.vlfoC.gain.setTargetAtTime(v.vlCut * 3600, t, 0.02);
  }

  /* ======================================================= custom voice */
  _customVoice(inst, dest, note, vel, t) {
    const c = this.ctx, p = this.state[inst].voice, bus = this[inst];
    const nodes = [], cleanup = [];
    const out = c.createGain(); out.connect(dest); nodes.push(out);
    const freqs = n => { const f = mtof(n + 12 * Math.round(p.oct)); return [f, f * Math.pow(2, p.semi2 / 12), f / 2]; };
    let [f1, f2, fs] = freqs(note);
    const osc = (type, f) => { const o = c.createOscillator(); o.type = type; o.frequency.value = f; nodes.push(o); return o; };
    const gain = v => { const g = c.createGain(); g.gain.value = v; nodes.push(g); return g; };
    const o1 = osc(p.w1, f1), o2 = osc(p.w2, f2), sub = osc("sine", fs);
    o2.detune.value = p.det2;
    o1.detune.value = -p.det2 * 0.3;
    const vf = c.createBiquadFilter(); nodes.push(vf);
    vf.type = p.vfType;
    const ny = c.sampleRate * 0.45;
    const baseCut = f => clamp(p.vfCut * Math.pow(f / 261.63, p.vfKey), 20, ny);
    vf.frequency.value = baseCut(f1);
    vf.Q.value = p.vfType === "bandpass" ? 0.7 + p.vfRes * 12 : p.vfRes * 26;
    const amp = gain(0);
    o1.connect(gain(0.5 * (1 - p.mix))).connect(vf);
    o2.connect(gain(0.5 * p.mix)).connect(vf);
    if (p.sub > 0.001) sub.connect(gain(0.55 * p.sub)).connect(vf);
    if (p.noise > 0.001) {
      const n = c.createBufferSource(); n.buffer = this._noise; n.loop = true; nodes.push(n);
      n.connect(gain(0.35 * p.noise)).connect(vf);
      n.start(t, Math.random());
    }
    vf.connect(amp).connect(out);
    // shared vibrato LFO
    for (const o of [o1, o2, sub]) { bus.vlfoP.connect(o.detune); cleanup.push(() => bus.vlfoP.disconnect(o.detune)); }
    bus.vlfoC.connect(vf.detune); cleanup.push(() => bus.vlfoC.disconnect(vf.detune));
    for (const o of [o1, o2, sub]) o.start(t);

    const level = v => 0.2 * (1 - p.ampVel + p.ampVel * v);
    const envAmt = v => p.vfEnv * 4800 * (1 - p.vfVel + p.vfVel * v);
    const trigger = (v, at, fromZero) => {
      const ag = amp.gain, fd = vf.detune;
      if (fromZero) { ag.setValueAtTime(0, at); fd.setValueAtTime(0, at); }
      else { this._hold(ag, at); this._hold(fd, at); }
      ag.linearRampToValueAtTime(level(v), at + p.aa);
      ag.setTargetAtTime(level(v) * Math.max(p.as, 0.0001), at + p.aa, p.ad / 4);
      fd.linearRampToValueAtTime(envAmt(v), at + p.fa);
      fd.setTargetAtTime(envAmt(v) * p.fs, at + p.fa, p.fd / 4);
    };
    trigger(vel / 127, t, true);
    let ended = false;
    const finish = end => {
      for (const o of nodes) if (o.stop) { try { o.stop(end); } catch (e) { /* ok */ } }
      o1.onended = () => { cleanup.forEach(fn => { try { fn(); } catch (e) { /* ok */ } }); nodes.forEach(n => { try { n.disconnect(); } catch (e) { /* ok */ } }); };
    };
    finish(t + 300);                      // safety stop for a lost note-off
    return {
      get ended() { return ended; },
      setNote: (n, at, glide) => {
        const [a1, a2, as] = freqs(n);
        for (const [o, f] of [[o1, a1], [o2, a2], [sub, as]]) {
          o.frequency.cancelScheduledValues(at);
          if (glide > 0.001) o.frequency.setTargetAtTime(f, at, glide / 3); else o.frequency.setValueAtTime(f, at);
        }
        vf.frequency.setTargetAtTime(baseCut(a1), at, Math.max(glide, 0.005) / 3);
      },
      retrigger: (v, at) => trigger(v / 127, at, false),
      release: (at = c.currentTime) => {
        if (ended) return;
        ended = true;
        this._hold(amp.gain, at); amp.gain.setTargetAtTime(0, at, p.ar / 4);
        this._hold(vf.detune, at); vf.detune.setTargetAtTime(0, at, p.fr / 4);
        finish(at + p.ar * 1.7 + 0.08);
      },
      kill: (at = c.currentTime) => {
        ended = true;
        this._hold(amp.gain, at); amp.gain.setTargetAtTime(0, at, 0.012);
        finish(at + 0.1);
      },
    };
  }

  applyAll() {
    this.applyMaster();
    this.applyBass();
    this.applyMelody();
    this.applyHand();
    this.applyDrums();
    this.setTempo(this.bpm);
  }

  applyMaster() {
    const m = this.state.master, t = this.ctx.currentTime, a = m.adv;
    const T = (p, v) => p.setTargetAtTime(v, t, 0.03);
    T(this.masterGain.gain, Math.pow(m.volume, 1.6) * 0.75);
    T(this.revOut.gain, m.reverb * 0.9);
    T(this.delOut.gain, m.delay * 0.7);
    T(this.delFb.gain, a.delFb != null ? clamp(a.delFb, 0, 0.95) : 0.25 + m.delay * 0.4);
    this.masterDrive.curve = driveCurve(m.drive * 0.6);
    T(this.driveMakeup.gain, 1 / (1 + m.drive * 1.2));
    T(this.comp.threshold, a.compThr); T(this.comp.ratio, a.compRatio); T(this.comp.attack, a.compAtk); T(this.comp.release, a.compRel);
    T(this.mEqL.gain, a.eqLow); T(this.mEqM.gain, a.eqMid); T(this.mEqM.frequency, a.eqMidF); T(this.mEqH.gain, a.eqHigh);
    T(this.revDamp.frequency, a.revDamp);
    T(this.revPre.delayTime, clamp(a.revPre, 0, 0.2));
    T(this.delTone.frequency, a.delTone);
    if (Math.abs(a.revSize - this._revSize) > 0.05) {     // a new impulse only when the size really changed
      clearTimeout(this._revT);
      const build = () => { this._revSize = a.revSize; this.conv.buffer = this._makeImpulse(clamp(a.revSize, 0.3, 12)); };
      if (typeof OfflineAudioContext !== "undefined" && this.ctx instanceof OfflineAudioContext) build();
      else this._revT = setTimeout(build, 150);
    }
    this.setTempo(this.bpm);
  }

  /* metronome click, straight to the master (no reverb) */
  click(t = this.ctx.currentTime, accent = false) {
    const c = this.ctx, o = c.createOscillator(), g = c.createGain();
    o.frequency.value = accent ? 1760 : 1175;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(accent ? 0.32 : 0.2, t + 0.001);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
    o.connect(g).connect(this.masterGain);
    o.start(t);
    this._finish([o, g], t + 0.07);
  }

  /* ============================================================== bass */
  _buildBass() {
    const c = this.ctx;
    const b = this._buildInstrumentBus("bass");
    b.oscA = c.createOscillator();
    b.oscB = c.createOscillator();
    b.sub = c.createOscillator();
    b.oscB.type = "sawtooth";
    b.sub.type = "sine";
    b.gA = c.createGain();
    b.gB = c.createGain();
    b.gS = c.createGain();
    b.shaper = c.createWaveShaper();
    b.shaper.oversample = "4x";
    b.f1 = c.createBiquadFilter();
    b.f2 = c.createBiquadFilter();
    b.f1.type = b.f2.type = "lowpass";
    b.vca = c.createGain();
    b.vca.gain.value = 0;
    b.post = c.createGain();
    b.oscA.connect(b.gA).connect(b.shaper);
    b.oscB.connect(b.gB).connect(b.shaper);
    b.sub.connect(b.gS).connect(b.shaper);
    b.shaper.connect(b.f1).connect(b.f2).connect(b.vca).connect(b.post).connect(b.input);
    for (const o of [b.oscA, b.oscB, b.sub]) o.start();
    b.held = [];
    return b;
  }

  applyBass() {
    const s = this.state.bass, b = this.bass, p = BASS_PRESETS[s.preset] || BASS_PRESETS.growl;
    const t = this.ctx.currentTime, ch = s.character;
    b.oscA.type = p.wave;
    b.gA.gain.setTargetAtTime(0.15 + ch * 0.35, t, 0.02);
    b.gB.gain.setTargetAtTime(ch * ch * 0.45, t, 0.02);
    b.gS.gain.setTargetAtTime(0.75 - ch * 0.35, t, 0.02);
    b.oscB.detune.setTargetAtTime(6 + ch * 22, t, 0.02);
    b.oscA.detune.setTargetAtTime(-(3 + ch * 8), t, 0.02);
    b.shaper.curve = driveCurve(ch * ch * 0.9);
    b.post.gain.setTargetAtTime(0.9 / (1 + ch * ch * 1.6), t, 0.02);
    b.f1.Q.value = p.res;
    b.f2.Q.value = Math.min(p.res, 2);
    b.baseCut = expMap(s.tone, 70, 9000);
    if (!b.held.length) {
      b.f1.frequency.setTargetAtTime(b.baseCut, t, 0.02);
      b.f2.frequency.setTargetAtTime(b.baseCut * 1.4, t, 0.02);
    }
    b.decay = 0.07 * Math.pow(30, s.shape);                 // 0.07 .. 2.1 s
    b.sustain = s.shape > 0.55 ? (s.shape - 0.55) * 1.6 : 0;
    b.release = 0.04 + s.shape * 0.35;
    b.preset = p;
    this._applySpace(b, s.space);
    b.filter.frequency.value = 18000;
    this.applyStrip("bass");
    this._applyVoiceLfo("bass");
  }

  bassOn(note, vel = 100, t = this.ctx.currentTime) {
    vel = this._vel("bass", vel);
    this._stripOn("bass", t, false, this.bass.held.includes(note));
    if (this.state.bass.voice.on) return this._bassCustomOn(note, vel, t);
    const b = this.bass, f = mtof(note), v = vel / 127;
    const legato = b.held.length > 0 && b.preset.glide > 0;
    b.held = b.held.filter(n => n !== note);
    b.held.push(note);
    for (const [o, mul] of [[b.oscA, 1], [b.oscB, 1], [b.sub, 0.5]]) {
      o.frequency.cancelScheduledValues(t);
      if (legato) o.frequency.setTargetAtTime(f * mul, t, b.preset.glide / 3);
      else o.frequency.setValueAtTime(f * mul, t);
    }
    const peak = 0.35 + v * 0.45;
    b.vca.gain.cancelScheduledValues(t);
    b.vca.gain.setTargetAtTime(peak, t, legato ? 0.01 : 0.0015);
    b.vca.gain.setTargetAtTime(peak * Math.max(b.sustain, 0.0001), t + 0.012, b.decay / 3);
    const top = Math.min(b.baseCut * (1 + b.preset.envAmt * (0.4 + v) * 3), 16000);
    for (const [flt, mul] of [[b.f1, 1], [b.f2, 1.4]]) {
      flt.frequency.cancelScheduledValues(t);
      flt.frequency.setTargetAtTime(Math.min(top * mul, 18000), t, 0.002);
      flt.frequency.setTargetAtTime(Math.min(b.baseCut * mul, 18000), t + 0.006, Math.max(b.decay, 0.06) / 3.5);
    }
    this.onNote && this.onNote("bass", { note, t, vel });
  }

  /* mono custom voice: glides between held notes, retriggers unless legato */
  _bassCustomOn(note, vel, t) {
    const b = this.bass, p = this.state.bass.voice;
    const legato = b.held.length > 0 && b.cv && !b.cv.ended;
    b.held = b.held.filter(n => n !== note);
    b.held.push(note);
    if (legato) {
      b.cv.setNote(note, t, p.glide);
      if (!p.legato) b.cv.retrigger(vel, t);
    } else {
      if (b.cv) b.cv.kill(t);
      b.cv = this._customVoice("bass", b.input, note, vel, t);
    }
    this.onNote && this.onNote("bass", { note, t, vel });
  }

  bassOff(note, t = this.ctx.currentTime) {
    const b = this.bass;
    if (b.held.includes(note)) { this._stripOff("bass", t); this.onNoteOff && this.onNoteOff("bass", { note, t }); }
    const wasTop = b.held[b.held.length - 1] === note;
    b.held = b.held.filter(n => n !== note);
    if (!wasTop) return;
    if (b.cv && !b.cv.ended) {
      if (b.held.length) b.cv.setNote(b.held[b.held.length - 1], t, this.state.bass.voice.glide);
      else b.cv.release(t);
    }
    if (this.state.bass.voice.on) return;
    if (b.held.length) {                                     // glide back to the note still held
      const f = mtof(b.held[b.held.length - 1]);
      for (const [o, mul] of [[b.oscA, 1], [b.oscB, 1], [b.sub, 0.5]]) o.frequency.setTargetAtTime(f * mul, t, 0.02);
      return;
    }
    b.vca.gain.cancelScheduledValues(t);
    b.vca.gain.setTargetAtTime(0, t, b.release / 3);
  }

  /* ============================================================ melody */
  applyMelody() {
    const s = this.state.melody, m = this.melody;
    m.preset = MELODY_PRESETS[s.preset] || MELODY_PRESETS.handpan;
    m.filter.frequency.setTargetAtTime(expMap(s.tone, 400, 18000), this.ctx.currentTime, 0.03);
    this._applySpace(m, s.space);
    m.out.gain.value = 0.9;
    this.applyStrip("melody");
    this._applyVoiceLfo("melody");
  }

  applyHand() {
    const s = this.state.hand, h = this.hand;
    h.filter.frequency.setTargetAtTime(expMap(s.tone, 500, 18000), this.ctx.currentTime, 0.03);
    this._applySpace(h, s.space);
    h.out.gain.value = 0.95;
    this.applyStrip("hand");
  }

  melodyOn(note, vel = 100, t = this.ctx.currentTime) {
    const m = this.melody, s = this.state.melody;
    vel = this._vel("melody", vel);
    const voice = s.voice.on ? this._customVoice("melody", m.input, note, vel, t)
      : this._voice(m.preset.engine, m.input, mtof(note), vel / 127, t, s);
    if (m.voices.has(note)) { m.voices.get(note).release(t); this._stripOff("melody", t); }
    m.voices.set(note, voice);
    m.all.push(voice);
    if (m.all.length > 14) m.all.shift().kill(t);
    this._stripOn("melody", t);
    this.onNote && this.onNote("melody", { note, t, vel });
  }

  melodyOff(note, t = this.ctx.currentTime) {
    const v = this.melody.voices.get(note);
    if (v) {
      v.release(t); this.melody.voices.delete(note);
      this._stripOff("melody", t);
      this.onNoteOff && this.onNoteOff("melody", { note, t });
    }
  }

  handHit(index, vel = 100, t = this.ctx.currentTime) {
    const s = this.state.hand, h = this.hand;
    vel = this._vel("hand", vel);
    const note = handpanNote(index, s.scale, s.root);
    const v = this._voice("handpan", h.input, mtof(note), vel / 127, t, s, index === 0 ? 1.35 : 1);
    h.voices.push(v);
    if (h.voices.length > 18) h.voices.shift().kill(t);
    this._stripOn("hand", t, true);
    this.onNote && this.onNote("hand", { note, index, t, vel });
    return note;
  }

  _voice(engine, dest, f, vel, t, s, extra = 1) {
    switch (engine) {
      case "glass": return this._glass(dest, f, vel, t, s);
      case "pluck": return this._pluck(dest, f, vel, t, s);
      case "pad": return this._pad(dest, f, vel, t, s);
      case "lead": return this._lead(dest, f, vel, t, s);
      default: return this._handpan(dest, f, vel, t, s, extra);
    }
  }

  _env(gainParam, t, peak, attack, decay, sustain = 0.0001) {
    gainParam.setValueAtTime(0, t);
    gainParam.linearRampToValueAtTime(peak, t + attack);
    gainParam.setTargetAtTime(Math.max(sustain, 0.0001), t + attack, decay / 4);
  }

  _finish(nodes, endTime) {
    const oscs = nodes.filter(n => n.stop);
    for (const o of oscs) { try { o.stop(endTime); } catch (e) { /* already stopped */ } }
    if (oscs[0]) oscs[0].onended = () => nodes.forEach(n => { try { n.disconnect(); } catch (e) { /* ok */ } });
  }

  _voiceHandle(out, nodes, releaseTime, endTime) {
    const c = this.ctx;
    let ended = false;
    return {
      release: (t = c.currentTime) => {
        if (ended || !releaseTime) return;
        out.gain.cancelScheduledValues(t);
        out.gain.setTargetAtTime(0, t, releaseTime / 4);
        this._finish(nodes, t + releaseTime * 1.6 + 0.05);
        ended = true;
      },
      kill: (t = c.currentTime) => {
        out.gain.cancelScheduledValues(t);
        out.gain.setTargetAtTime(0, t, 0.015);
        this._finish(nodes, t + 0.1);
        ended = true;
      },
      end: endTime,
    };
  }

  /* modal handpan: fundamental + octave + compound fifth, ringing; soft thump */
  _handpan(dest, f, vel, t, s, lowBoost = 1) {
    const c = this.ctx;
    const out = c.createGain();
    out.gain.value = 1;
    out.connect(dest);
    const nodes = [out];
    const hard = s.character;                                // strike hardness
    const decayMul = (0.45 + s.shape * 2.2) * lowBoost;
    const g = (0.16 + vel * 0.14);
    const atk = 0.006 - hard * 0.0045;
    const partials = [
      [1, 1, 3.4, -2], [1, 0.55, 3.2, 3],
      [2, 0.55 + hard * 0.15, 2.5, 0],
      [3, 0.3 + hard * 0.22, 1.6, 1],
      [4.18, 0.06 + hard * 0.14, 0.4, 0],
      [5.43, 0.02 + hard * 0.08, 0.2, 0],
      [6.9, hard * 0.05, 0.12, 0],
    ];
    let end = t;
    for (const [ratio, amp, dec, det] of partials) {
      if (amp <= 0.001 || f * ratio > 16000) continue;
      const o = c.createOscillator(), v = c.createGain();
      o.frequency.value = f * ratio;
      o.detune.value = det;
      const d = dec * decayMul * (ratio === 1 ? 1 : 0.9);
      v.gain.setValueAtTime(0, t);
      v.gain.linearRampToValueAtTime(g * amp, t + atk);
      v.gain.setTargetAtTime(0.0001, t + atk, d / 4.5);
      o.connect(v).connect(out);
      o.start(t);
      nodes.push(o, v);
      end = Math.max(end, t + d * 1.1 + 0.05);
    }
    // the hand: a short filtered noise thump
    const n = c.createBufferSource(), bp = c.createBiquadFilter(), ng = c.createGain();
    n.buffer = this._noise;
    bp.type = "bandpass";
    bp.frequency.value = Math.min(f * (1.2 + hard * 2), 9000);
    bp.Q.value = 1.5;
    ng.gain.setValueAtTime(g * (0.25 + hard * 0.9), t);
    ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.03 + (1 - hard) * 0.03);
    n.connect(bp).connect(ng).connect(out);
    n.start(t, Math.random(), 0.08);
    nodes.push(n, bp, ng);
    this._finish(nodes, end);
    return this._voiceHandle(out, nodes, 0, end);           // rings out; note-off does nothing
  }

  /* FM bell */
  _glass(dest, f, vel, t, s) {
    const c = this.ctx;
    const out = c.createGain(); out.connect(dest);
    const car = c.createOscillator(), mod = c.createOscillator(), mg = c.createGain(), amp = c.createGain();
    car.frequency.value = f;
    mod.frequency.value = f * 3.5;
    const index = f * (0.6 + s.character * 5) * (0.5 + vel * 0.5);
    const dec = 0.4 + s.shape * 4;
    mg.gain.setValueAtTime(index, t);
    mg.gain.setTargetAtTime(index * 0.1, t, dec / 5);
    this._env(amp.gain, t, 0.12 + vel * 0.1, 0.003, dec);
    mod.connect(mg).connect(car.frequency);
    car.connect(amp).connect(out);
    car.start(t); mod.start(t);
    const end = t + dec * 1.3 + 0.1;
    const nodes = [out, car, mod, mg, amp];
    this._finish(nodes, end);
    return this._voiceHandle(out, nodes, 0, end);
  }

  _pluck(dest, f, vel, t, s) {
    const c = this.ctx;
    const out = c.createGain(); out.connect(dest);
    const o1 = c.createOscillator(), o2 = c.createOscillator(), flt = c.createBiquadFilter(), amp = c.createGain();
    o1.type = "sawtooth";
    o2.type = s.character > 0.5 ? "square" : "sawtooth";
    o1.frequency.value = o2.frequency.value = f;
    o1.detune.value = -(4 + s.character * 18);
    o2.detune.value = 4 + s.character * 18;
    const dec = 0.12 + s.shape * 1.6;
    flt.type = "lowpass";
    flt.Q.value = 2 + s.character * 6;
    flt.frequency.setValueAtTime(Math.min(f * (6 + vel * 14), 16000), t);
    flt.frequency.setTargetAtTime(Math.max(f * 1.2, 200), t, dec / 4);
    this._env(amp.gain, t, 0.09 + vel * 0.07, 0.002, dec);
    o1.connect(flt); o2.connect(flt); flt.connect(amp).connect(out);
    o1.start(t); o2.start(t);
    const end = t + dec * 1.4 + 0.1;
    const nodes = [out, o1, o2, flt, amp];
    this._finish(nodes, end);
    return this._voiceHandle(out, nodes, 0.08, end);
  }

  _pad(dest, f, vel, t, s) {
    const c = this.ctx;
    const out = c.createGain(); out.connect(dest);
    const amp = c.createGain(), flt = c.createBiquadFilter(), lfo = c.createOscillator(), lfoG = c.createGain();
    flt.type = "lowpass";
    flt.frequency.value = Math.min(f * 4 + 600, 12000);
    flt.Q.value = 0.7;
    lfo.frequency.value = 0.15 + Math.random() * 0.1;
    lfoG.gain.value = flt.frequency.value * 0.35;
    lfo.connect(lfoG).connect(flt.frequency);
    const spread = 6 + s.character * 26;
    const nodes = [out, amp, flt, lfo, lfoG];
    for (const [det, type] of [[-spread, "sawtooth"], [0, "triangle"], [spread, "sawtooth"], [-1200, "sine"]]) {
      const o = c.createOscillator(); o.type = type; o.frequency.value = f; o.detune.value = det;
      const og = c.createGain(); og.gain.value = det === -1200 ? 0.5 : 0.33;
      o.connect(og).connect(flt);
      o.start(t);
      nodes.push(o, og);
    }
    lfo.start(t);
    const attack = 0.03 + s.shape * 1.6, release = 0.4 + s.shape * 4.5;
    amp.gain.setValueAtTime(0, t);
    amp.gain.linearRampToValueAtTime(0.06 + vel * 0.05, t + attack);
    flt.connect(amp).connect(out);
    const end = t + 30;                                       // released by note-off
    this._finish(nodes, end);
    return this._voiceHandle(out, nodes, release, end);
  }

  _lead(dest, f, vel, t, s) {
    const c = this.ctx;
    const out = c.createGain(); out.connect(dest);
    const o1 = c.createOscillator(), o2 = c.createOscillator(), sh = c.createWaveShaper(), flt = c.createBiquadFilter(), amp = c.createGain();
    const vib = c.createOscillator(), vibG = c.createGain();
    o1.type = "sawtooth"; o2.type = "square";
    o1.frequency.value = o2.frequency.value = f;
    o2.detune.value = 7;
    vib.frequency.value = 5.2;
    vibG.gain.setValueAtTime(0, t);
    vibG.gain.linearRampToValueAtTime(f * 0.006 * (0.3 + s.character), t + 0.35);
    vib.connect(vibG);
    vibG.connect(o1.frequency); vibG.connect(o2.frequency);
    sh.curve = driveCurve(0.2 + s.character * 0.7);
    flt.type = "lowpass";
    flt.frequency.value = Math.min(f * 8, 9000);
    flt.Q.value = 3;
    const g1 = c.createGain(), g2 = c.createGain();
    g1.gain.value = 0.5; g2.gain.value = 0.3;
    o1.connect(g1).connect(sh); o2.connect(g2).connect(sh);
    sh.connect(flt).connect(amp).connect(out);
    const dec = 0.3 + s.shape * 2;
    this._env(amp.gain, t, 0.05 + vel * 0.04, 0.008, dec, 0.6 * (0.05 + vel * 0.04));
    o1.start(t); o2.start(t); vib.start(t);
    const end = t + 30;
    const nodes = [out, o1, o2, sh, flt, amp, vib, vibG, g1, g2];
    this._finish(nodes, end);
    return this._voiceHandle(out, nodes, 0.08 + s.shape * 0.6, end);
  }

  /* ============================================================= drums */
  _buildDrums() {
    const c = this.ctx;
    const d = this._buildInstrumentBus("drums");
    d.hitIn = c.createGain();
    d.shaper = c.createWaveShaper();
    d.shaper.oversample = "2x";
    d.makeup = c.createGain();
    d.hitIn.connect(d.shaper).connect(d.makeup).connect(d.input);
    d.openHat = null;
    // per-pad level and pan
    d.padNodes = Array.from({ length: 16 }, () => {
      const g = c.createGain(), p = c.createStereoPanner ? c.createStereoPanner() : null;
      if (p) { p.channelCount = 2; p.channelCountMode = "explicit"; }
      if (p) g.connect(p).connect(d.hitIn); else g.connect(d.hitIn);
      return { g, p };
    });
    return d;
  }

  applyDrums() {
    const s = this.state.drums, d = this.drums, t = this.ctx.currentTime;
    d.filter.frequency.setTargetAtTime(expMap(s.tone, 500, 22000), t, 0.03);
    d.filter.Q.value = 0.7;
    d.shaper.curve = driveCurve(s.character * 0.85);
    d.makeup.gain.setTargetAtTime(1 / (1 + s.character * 1.4), t, 0.03);
    d.decayMul = 0.45 + s.shape * 1.4;
    this._applySpace(d, s.space * 0.8);
    d.out.gain.value = 1.0;
    s.pads.forEach((pp, i) => {
      const n = d.padNodes[i];
      n.g.gain.setTargetAtTime(clamp(pp.level, 0, 2), t, 0.02);
      if (n.p) n.p.pan.setTargetAtTime(clamp(pp.pan, -1, 1), t, 0.02);
    });
    this.applyStrip("drums");
  }

  drumHit(index, vel = 100, t = this.ctx.currentTime) {
    const kit = DRUM_KITS[this.state.drums.kit] || DRUM_KITS.electronic;
    const i = ((index % 16) + 16) % 16, pad = kit[i];
    const pp = this.state.drums.pads[i];
    if (pp.mute) return;
    vel = this._vel("drums", vel);
    const v = 0.35 + (vel / 127) * 0.65;
    this._tune = Math.pow(2, clamp(pp.tune, -36, 36) / 12);
    this._drumDest = this.drums.padNodes[i].g;
    try { pad.fn(this, t, v, this.drums.decayMul * clamp(pp.decay, 0.1, 8), pad.p || {}); }
    finally { this._tune = 1; this._drumDest = null; }
    this._stripOn("drums", t, true);
    this.onNote && this.onNote("drums", { index: i, t, vel });
  }

  /* drum primitives: (engine, t, vel, decayMul, params) */
  _dOut(gain) {
    const g = this.ctx.createGain();
    g.gain.value = gain;
    g.connect(this._drumDest || this.drums.hitIn);
    return g;
  }

  _tf(f) { return clamp(f * this._tune, 15, 20000); }

  _tone(t, vel, dm, p) {
    const c = this.ctx;
    const o = c.createOscillator(), a = c.createGain();
    o.type = p.type || "sine";
    const f0 = this._tf(p.f0), f1 = p.f1 ? this._tf(p.f1) : f0;
    o.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(f1, t + (p.pd || 0.05));
    const dec = (p.d || 0.3) * dm;
    a.gain.setValueAtTime(0, t);
    a.gain.linearRampToValueAtTime(vel * (p.g || 1), t + (p.a || 0.002));
    a.gain.exponentialRampToValueAtTime(0.0001, t + dec);
    let last = a;
    const nodes = [o, a];
    if (p.drive) {
      const sh = c.createWaveShaper(); sh.curve = driveCurve(p.drive);
      a.connect(sh); last = sh; nodes.push(sh);
    }
    o.connect(a);
    last.connect(this._dOutFor(nodes, p.out || 1));
    o.start(t);
    this._finish(nodes, t + dec + 0.05);
    return a;
  }

  _dOutFor(nodes, gain) {
    const g = this._dOut(gain);
    nodes.push(g);
    return g;
  }

  _noiseHit(t, vel, dm, p) {
    const c = this.ctx;
    const src = c.createBufferSource(), flt = c.createBiquadFilter(), a = c.createGain();
    src.buffer = this._noise;
    flt.type = p.type || "highpass";
    flt.frequency.value = this._tf(p.f || 6000);
    flt.Q.value = p.q || 0.8;
    const dec = (p.d || 0.1) * (p.fixed ? 1 : dm);
    const atk = p.a || 0.001;
    a.gain.setValueAtTime(0, t);
    a.gain.linearRampToValueAtTime(vel * (p.g || 0.5), t + atk);
    a.gain.exponentialRampToValueAtTime(0.0001, t + atk + dec);
    src.connect(flt).connect(a);
    const nodes = [src, flt, a];
    let last = a;
    if (p.drive) { const sh = c.createWaveShaper(); sh.curve = driveCurve(p.drive); a.connect(sh); last = sh; nodes.push(sh); }
    last.connect(this._dOutFor(nodes, 1));
    src.start(t, Math.random() * 1.5, atk + dec + 0.05);
    this._finish(nodes, t + atk + dec + 0.1);
    return a;
  }

  _metal(t, vel, dm, p) {
    const c = this.ctx;
    const ratios = p.ratios || [2.053, 3.044, 3.696, 5.227, 5.4, 8.0];   // the classic 808 cymbal oscillators
    const base = (p.base || 100) * this._tune;
    const sum = c.createGain(), flt = c.createBiquadFilter(), hp = c.createBiquadFilter(), a = c.createGain();
    sum.gain.value = 0.25;
    flt.type = p.type || "bandpass";
    flt.frequency.value = this._tf(p.f || 10000);
    flt.Q.value = p.q || 1;
    hp.type = "highpass";
    hp.frequency.value = this._tf(p.hp || 7000);
    const dec = (p.d || 0.05) * dm;
    a.gain.setValueAtTime(0, t);
    a.gain.linearRampToValueAtTime(vel * (p.g || 0.5), t + 0.001);
    a.gain.exponentialRampToValueAtTime(0.0001, t + dec);
    const nodes = [sum, flt, hp, a];
    for (const r of ratios) {
      const o = c.createOscillator();
      o.type = "square";
      o.frequency.value = base * r;
      o.connect(sum);
      o.start(t);
      nodes.push(o);
    }
    sum.connect(flt).connect(hp).connect(a);
    let last = a;
    if (p.drive) { const sh = c.createWaveShaper(); sh.curve = driveCurve(p.drive); a.connect(sh); last = sh; nodes.push(sh); }
    last.connect(this._dOutFor(nodes, 1));
    this._finish(nodes, t + dec + 0.05);
    return a;
  }
}

/* drum voices built from the primitives */
const D = {
  kick: (e, t, v, dm, p) => {
    e._tone(t, v, dm, { f0: p.f0 || 160, f1: p.f1 || 45, pd: p.pd || 0.07, d: p.d || 0.55, g: 1.1, drive: p.drive || 0 });
    e._noiseHit(t, v, 1, { type: "highpass", f: 3000, d: 0.008, g: p.click ?? 0.35, fixed: true });
  },
  snare: (e, t, v, dm, p) => {
    e._tone(t, v, dm, { f0: p.f || 200, f1: (p.f || 200) * 0.8, pd: 0.05, d: 0.11, g: 0.55, type: "triangle" });
    e._noiseHit(t, v, dm, { type: p.nt || "highpass", f: p.nf || 1600, q: 0.7, d: p.nd || 0.18, g: p.ng || 0.55, drive: p.drive || 0 });
  },
  clap: (e, t, v, dm, p) => {
    for (let i = 0; i < 3; i++) e._noiseHit(t + i * 0.011, v * 0.8, 1, { type: "bandpass", f: p.f || 1200, q: 1.4, d: 0.012, g: 0.6, fixed: true });
    e._noiseHit(t + 0.033, v, dm, { type: "bandpass", f: p.f || 1200, q: 1.2, d: p.d || 0.16, g: 0.65 });
  },
  hat: (e, t, v, dm, p) => {
    const d = e.drums;
    if (!p.open && d.openHat) {                                   // closed hat chokes the open one
      d.openHat.gain.cancelScheduledValues(t);
      d.openHat.gain.setTargetAtTime(0.0001, t, 0.01);
      d.openHat = null;
    }
    const a = e._metal(t, v, dm, { base: p.base || 100, d: p.d || (p.open ? 0.35 : 0.07), g: p.g || (p.open ? 0.7 : 1.1), hp: p.hp || 7000, f: p.f || 10000, drive: p.drive });
    if (p.open) d.openHat = a;
  },
  tom: (e, t, v, dm, p) => e._tone(t, v, dm, { f0: p.f * 1.6, f1: p.f, pd: 0.08, d: p.d || 0.35, g: 0.9, drive: p.drive || 0 }),
  click: (e, t, v, dm, p) => {
    e._tone(t, v, 1, { f0: p.f || 1800, d: p.d || 0.035, g: p.g || 0.5, type: p.type || "sine" });
    e._noiseHit(t, v, 1, { type: "bandpass", f: p.nf || 3500, q: 3, d: 0.01, g: 0.3, fixed: true });
  },
  cowbell: (e, t, v, dm) => e._metal(t, v, dm, { base: 1, ratios: [540, 800], type: "bandpass", f: 900, q: 2, hp: 400, d: 0.25, g: 0.5 }),
  cymbal: (e, t, v, dm, p) => {
    e._metal(t, v, dm, { base: p.base || 130, d: p.d || 1.2, g: p.g || 0.5, hp: p.hp || 5000, f: p.f || 8000, q: 0.5 });
    e._noiseHit(t, v, dm, { type: "highpass", f: 6000, d: (p.d || 1.2) * 0.8, g: 0.25 });
  },
  zap: (e, t, v, dm, p) => e._tone(t, v, dm, { f0: p.f0 || 2400, f1: p.f1 || 60, pd: p.pd || 0.16, d: p.d || 0.22, g: 0.55, type: p.type || "sine", drive: p.drive || 0 }),
  metal: (e, t, v, dm, p) => e._metal(t, v, dm, { base: p.base || 150, ratios: p.ratios || [1, 2.76, 5.4, 8.93, 13.34], type: "bandpass", f: p.f || 2500, q: p.q || 2, hp: p.hp || 300, d: p.d || 0.4, g: p.g || 0.6, drive: p.drive || 0.5 }),
  noise: (e, t, v, dm, p) => e._noiseHit(t, v, dm, { type: p.type || "bandpass", f: p.f || 2000, q: p.q || 1, d: p.d || 0.3, a: p.a || 0.001, g: p.g || 0.6, drive: p.drive || 0 }),
  shaker: (e, t, v, dm) => e._noiseHit(t, v, dm, { type: "bandpass", f: 6500, q: 1.2, a: 0.018, d: 0.07, g: 0.45 }),
  tamb: (e, t, v, dm) => {
    e._metal(t, v, dm, { base: 80, ratios: [61, 77, 93, 113], d: 0.2, g: 0.3, hp: 5000, f: 9000 });
    e._noiseHit(t, v, dm, { type: "highpass", f: 7000, a: 0.004, d: 0.15, g: 0.35 });
  },
  frame: (e, t, v, dm, p) => {       // frame drum / darbuka: pitched body + skin slap
    e._tone(t, v, dm, { f0: p.f * 1.25, f1: p.f, pd: 0.04, d: p.d || 0.5, g: 0.9 });
    e._noiseHit(t, v, 1, { type: "bandpass", f: p.slap || 900, q: 1.5, d: 0.02, g: p.sg || 0.3, fixed: true });
  },
  pan: (e, t, v, dm, p) => {         // a handpan note as a percussion hit
    e._handpan(e._drumDest || e.drums.hitIn, mtof(p.n) * e._tune, v * 0.55, t, { character: 0.45, shape: 0.25 + dm * 0.15 });
  },
  rain: (e, t, v, dm) => {
    for (let i = 0; i < 26; i++) {
      const ti = t + Math.pow(Math.random(), 1.3) * 0.9 * dm;
      e._noiseHit(ti, v * (0.25 + Math.random() * 0.4), 1, { type: "bandpass", f: 3000 + Math.random() * 6000, q: 6, d: 0.02, g: 0.4, fixed: true });
    }
  },
  boom: (e, t, v, dm) => {
    e._tone(t, v, dm, { f0: 90, f1: 32, pd: 0.25, d: 1.6, g: 1.2, drive: 0.25 });
    e._noiseHit(t, v, dm, { type: "lowpass", f: 400, d: 0.6, g: 0.35 });
  },
  gated: (e, t, v, dm) => {
    e._tone(t, v, 1, { f0: 210, f1: 170, pd: 0.03, d: 0.1, g: 0.5, type: "triangle" });
    const a = e._noiseHit(t, v, 1, { type: "highpass", f: 900, a: 0.002, d: 0.45, g: 0.7, fixed: true, drive: 0.4 });
    a.gain.setValueAtTime(a.gain.value, t + 0.16 * dm);
    a.gain.linearRampToValueAtTime(0.0001, t + 0.17 * dm);
  },
  scrape: (e, t, v, dm) => e._noiseHit(t, v, dm, { type: "bandpass", f: 600, q: 8, a: 0.05, d: 0.6, g: 0.9, drive: 0.6 }),
};

const DRUM_KITS = {
  electronic: [
    { name: "Kick", fn: D.kick, p: { f0: 150, f1: 45, d: 0.6 } },
    { name: "Snare", fn: D.snare },
    { name: "Clap", fn: D.clap },
    { name: "Closed hat", fn: D.hat },
    { name: "Open hat", fn: D.hat, p: { open: true } },
    { name: "Low tom", fn: D.tom, p: { f: 80 } },
    { name: "Mid tom", fn: D.tom, p: { f: 120 } },
    { name: "High tom", fn: D.tom, p: { f: 170 } },
    { name: "Rim", fn: D.click, p: { f: 1700, d: 0.03 } },
    { name: "Cowbell", fn: D.cowbell },
    { name: "Ride", fn: D.cymbal, p: { base: 112, d: 1.0, g: 0.25, hp: 4000, f: 6000 } },
    { name: "Crash", fn: D.cymbal, p: { d: 1.8, g: 0.4 } },
    { name: "Punch kick", fn: D.kick, p: { f0: 220, f1: 55, pd: 0.03, d: 0.3, click: 0.6 } },
    { name: "Snap snare", fn: D.snare, p: { f: 240, nf: 2500, nd: 0.12, ng: 0.7 } },
    { name: "Zap", fn: D.zap },
    { name: "Shaker", fn: D.shaker },
  ],
  industrial: [
    { name: "Dist kick", fn: D.kick, p: { f0: 140, f1: 42, d: 0.7, drive: 0.7, click: 0.5 } },
    { name: "Metal snare", fn: D.snare, p: { f: 180, nf: 1200, nd: 0.25, ng: 0.7, drive: 0.6 } },
    { name: "Clank", fn: D.metal },
    { name: "Iron hat", fn: D.hat, p: { base: 78, d: 0.06, g: 0.5, hp: 5000, f: 7000, drive: 0.4 } },
    { name: "Iron open", fn: D.hat, p: { open: true, base: 78, d: 0.45, hp: 5000, f: 7000, drive: 0.4 } },
    { name: "Pipe low", fn: D.metal, p: { base: 70, f: 900, q: 3, d: 0.8, hp: 80 } },
    { name: "Pipe mid", fn: D.metal, p: { base: 110, f: 1400, q: 3, d: 0.6, hp: 120 } },
    { name: "Pipe high", fn: D.metal, p: { base: 180, f: 2200, q: 3, d: 0.5, hp: 200 } },
    { name: "Anvil", fn: D.metal, p: { base: 420, f: 4200, q: 4, d: 0.5, hp: 800, drive: 0.3 } },
    { name: "Noise burst", fn: D.noise, p: { type: "bandpass", f: 1800, q: 0.7, d: 0.12, g: 0.8, drive: 0.7 } },
    { name: "Sheet metal", fn: D.metal, p: { base: 63, ratios: [1, 1.59, 2.14, 2.83, 3.6, 4.47, 5.38], f: 3000, q: 0.8, d: 1.6, g: 0.45, hp: 500, drive: 0.35 } },
    { name: "Dist crash", fn: D.cymbal, p: { base: 95, d: 1.4, g: 0.45, hp: 3000, f: 5000 } },
    { name: "Sub boom", fn: D.boom },
    { name: "Gated snare", fn: D.gated },
    { name: "Laser", fn: D.zap, p: { f0: 4200, f1: 90, pd: 0.25, d: 0.3, type: "sawtooth", drive: 0.4 } },
    { name: "Scrape", fn: D.scrape },
  ],
  organic: [
    { name: "Doum", fn: D.frame, p: { f: 72, d: 0.7, slap: 500, sg: 0.2 } },
    { name: "Tek", fn: D.click, p: { f: 900, d: 0.06, g: 0.6, type: "triangle", nf: 2800 } },
    { name: "Ka", fn: D.noise, p: { type: "bandpass", f: 1500, q: 1.5, d: 0.07, g: 0.7 } },
    { name: "Shaker", fn: D.shaker },
    { name: "Tambourine", fn: D.tamb },
    { name: "Frame low", fn: D.frame, p: { f: 95, d: 0.5 } },
    { name: "Frame mid", fn: D.frame, p: { f: 140, d: 0.4 } },
    { name: "Frame high", fn: D.frame, p: { f: 210, d: 0.3, slap: 1400 } },
    { name: "Clave", fn: D.click, p: { f: 2500, d: 0.05, g: 0.55 } },
    { name: "Woodblock", fn: D.click, p: { f: 820, d: 0.07, g: 0.6, nf: 1500 } },
    { name: "Pan D", fn: D.pan, p: { n: 50 } },
    { name: "Pan A", fn: D.pan, p: { n: 57 } },
    { name: "Pan C", fn: D.pan, p: { n: 60 } },
    { name: "Pan F", fn: D.pan, p: { n: 65 } },
    { name: "Hand clap", fn: D.clap, p: { f: 1500, d: 0.12 } },
    { name: "Rain stick", fn: D.rain },
  ],
};

SynthEngine.prototype.panic = function () {
  const t = this.ctx.currentTime;
  this.bass.held = [];
  this.bass.vca.gain.cancelScheduledValues(t);
  this.bass.vca.gain.setTargetAtTime(0, t, 0.02);
  if (this.bass.cv) { this.bass.cv.kill(t); this.bass.cv = null; }
  for (const v of this.melody.all) v.kill(t);
  this.melody.all = [];
  this.melody.voices.clear();
  for (const v of this.hand.voices) v.kill(t);
  this.hand.voices = [];
  for (const inst of ["bass", "melody", "hand", "drums"]) {
    const s = this[inst].strip;
    s.held = 0;
    s.envSrc.offset.cancelScheduledValues(t);
    s.envSrc.offset.setTargetAtTime(0, t, 0.02);
  }
};

SynthEngine.prototype.releaseAll = function (t = this.ctx.currentTime) {
  for (const n of [...this.bass.held]) this.bassOff(n, t);
  for (const n of [...this.melody.voices.keys()]) this.melodyOff(n, t);
};

/* ------------------------------------------------------------ demo loop */
/* A dark D-minor groove in your three voices. step = 16th note. */
const DEMO = {
  bpm: 92,
  steps: 32,
  drums: { 0: [0], 3: [0], 4: [3], 6: [3], 8: [1, 3], 10: [3], 11: [0], 12: [3], 14: [4], 16: [0], 19: [0], 20: [3], 22: [3], 24: [1, 3], 26: [3], 27: [0], 28: [3], 29: [3], 30: [4], 31: [8] },
  bass: { 0: 38, 3: 38, 6: 41, 8: 38, 11: 36, 13: 43, 14: 41, 16: 38, 19: 38, 22: 45, 24: 46, 27: 45, 29: 43, 30: 41 },
  melody: { 0: 62, 2: 69, 4: 70, 6: 72, 8: 65, 10: 69, 12: 67, 14: 64, 16: 62, 18: 69, 20: 70, 22: 74, 24: 72, 26: 69, 28: 67, 30: 65 },
};

function scheduleDemoBar(engine, start, bpm = DEMO.bpm) {
  const step = 60 / bpm / 4;
  for (let i = 0; i < DEMO.steps; i++) {
    const t = start + i * step;
    for (const pad of DEMO.drums[i] || []) engine.drumHit(pad, pad === 3 ? 70 + (i % 4 === 0 ? 20 : 0) : 110, t);
    if (DEMO.bass[i] !== undefined) { engine.bassOn(DEMO.bass[i], 105, t); engine.bassOff(DEMO.bass[i], t + step * 1.6); }
    if (DEMO.melody[i] !== undefined) { engine.melodyOn(DEMO.melody[i], 90, t); engine.melodyOff(DEMO.melody[i], t + step * 1.8); }
  }
  return start + DEMO.steps * step;
}

/* Render a few seconds offline (tests and the audio demo). Returns {left,right,sampleRate}. */
async function renderOffline(state, seconds, play) {
  const sr = 44100;
  const ctx = new OfflineAudioContext(2, Math.ceil(sr * seconds), sr);
  const engine = new SynthEngine(ctx, JSON.parse(JSON.stringify(state || defaultState())));
  play(engine);
  const buf = await ctx.startRendering();
  return { left: buf.getChannelData(0), right: buf.getChannelData(1), sampleRate: sr };
}

const SynthLib = { SynthEngine, defaultState, BASS_PRESETS, MELODY_PRESETS, KIT_NAMES, KIT_MACROS, DRUM_KITS, SCALES,
  handpanNote, scheduleDemoBar, DEMO, renderOffline, mtof,
  DIVS, ADV_SPEC, ensureAdv, stripDefaults, voiceDefaults, padDefaults, masterAdvDefaults };
if (typeof window !== "undefined") window.SynthLib = SynthLib;
