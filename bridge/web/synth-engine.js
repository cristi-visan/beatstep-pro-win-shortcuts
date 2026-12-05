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

function defaultState() {
  return {
    v: 1,
    bass:   { preset: "growl", ...BASS_PRESETS.growl.macros },
    melody: { preset: "handpan", ...MELODY_PRESETS.handpan.macros },
    drums:  { kit: "electronic", ...KIT_MACROS.electronic },
    hand:   { scale: "kurd", root: 50, tone: 0.62, shape: 0.6, character: 0.35, space: 0.5 },
    master: { volume: 0.8, reverb: 0.55, delay: 0.35, drive: 0.15 },
    routing: { bass: 1, melody: 2, drums: 10, hand: 0 },   // hand 0 = any other channel
    keyboard: "melody",
    viz: "rings",
  };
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
    this.state = state || defaultState();
    this.bpm = 120;
    this.onNote = null;                 // (inst, info) -> void, for UI lights
    this._noise = this._makeNoise(2);
    this._buildMaster();
    this.bass = this._buildBass();
    this.melody = this._buildInstrumentBus("melody");
    this.melody.voices = new Map();
    this.melody.all = [];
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
    this.masterIn.connect(this.masterDrive).connect(this.driveMakeup).connect(this.comp);
    this.comp.connect(this.masterGain).connect(this.clipper).connect(c.destination);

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
    this.bpm = clamp(bpm, 40, 240);
    const t = this.ctx.currentTime;
    const dotted8 = (60 / this.bpm) * 0.75;
    this.delL.delayTime.setTargetAtTime(dotted8, t, 0.05);
    this.delR.delayTime.setTargetAtTime(dotted8, t, 0.05);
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
    bus.input.connect(bus.filter).connect(bus.out);
    bus.out.connect(this.masterIn);
    bus.out.connect(bus.revSend).connect(this.revIn);
    bus.out.connect(bus.delSend).connect(this.delIn);
    return bus;
  }

  _applySpace(bus, space) {
    const t = this.ctx.currentTime;
    bus.revSend.gain.setTargetAtTime(space * 0.9, t, 0.03);
    bus.delSend.gain.setTargetAtTime(space * space * 0.6, t, 0.03);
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
    const m = this.state.master, t = this.ctx.currentTime;
    this.masterGain.gain.setTargetAtTime(Math.pow(m.volume, 1.6) * 0.75, t, 0.03);
    this.revOut.gain.setTargetAtTime(m.reverb * 0.9, t, 0.03);
    this.delOut.gain.setTargetAtTime(m.delay * 0.7, t, 0.03);
    this.delFb.gain.setTargetAtTime(0.25 + m.delay * 0.4, t, 0.03);
    this.masterDrive.curve = driveCurve(m.drive * 0.6);
    this.driveMakeup.gain.setTargetAtTime(1 / (1 + m.drive * 1.2), t, 0.03);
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
  }

  bassOn(note, vel = 100, t = this.ctx.currentTime) {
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
    this.onNote && this.onNote("bass", { note, t });
  }

  bassOff(note, t = this.ctx.currentTime) {
    const b = this.bass;
    const wasTop = b.held[b.held.length - 1] === note;
    b.held = b.held.filter(n => n !== note);
    if (!wasTop) return;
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
  }

  applyHand() {
    const s = this.state.hand, h = this.hand;
    h.filter.frequency.setTargetAtTime(expMap(s.tone, 500, 18000), this.ctx.currentTime, 0.03);
    this._applySpace(h, s.space);
    h.out.gain.value = 0.95;
  }

  melodyOn(note, vel = 100, t = this.ctx.currentTime) {
    const m = this.melody, s = this.state.melody;
    const engine = m.preset.engine;
    const voice = this._voice(engine, m.input, mtof(note), vel / 127, t, s);
    if (m.voices.has(note)) m.voices.get(note).release(t);
    m.voices.set(note, voice);
    m.all.push(voice);
    if (m.all.length > 14) m.all.shift().kill(t);
    this.onNote && this.onNote("melody", { note, t });
  }

  melodyOff(note, t = this.ctx.currentTime) {
    const v = this.melody.voices.get(note);
    if (v) { v.release(t); this.melody.voices.delete(note); }
  }

  handHit(index, vel = 100, t = this.ctx.currentTime) {
    const s = this.state.hand, h = this.hand;
    const note = handpanNote(index, s.scale, s.root);
    const v = this._voice("handpan", h.input, mtof(note), vel / 127, t, s, index === 0 ? 1.35 : 1);
    h.voices.push(v);
    if (h.voices.length > 18) h.voices.shift().kill(t);
    this.onNote && this.onNote("hand", { note, index, t });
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
  }

  drumHit(index, vel = 100, t = this.ctx.currentTime) {
    const kit = DRUM_KITS[this.state.drums.kit] || DRUM_KITS.electronic;
    const pad = kit[((index % 16) + 16) % 16];
    const v = 0.35 + (vel / 127) * 0.65;
    pad.fn(this, t, v, this.drums.decayMul, pad.p || {});
    this.onNote && this.onNote("drums", { index, t });
  }

  /* drum primitives: (engine, t, vel, decayMul, params) */
  _dOut(gain) {
    const g = this.ctx.createGain();
    g.gain.value = gain;
    g.connect(this.drums.hitIn);
    return g;
  }

  _tone(t, vel, dm, p) {
    const c = this.ctx;
    const o = c.createOscillator(), a = c.createGain();
    o.type = p.type || "sine";
    const f0 = p.f0, f1 = p.f1 || p.f0;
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
    flt.frequency.value = p.f || 6000;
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
    const base = p.base || 100;
    const sum = c.createGain(), flt = c.createBiquadFilter(), hp = c.createBiquadFilter(), a = c.createGain();
    sum.gain.value = 0.25;
    flt.type = p.type || "bandpass";
    flt.frequency.value = p.f || 10000;
    flt.Q.value = p.q || 1;
    hp.type = "highpass";
    hp.frequency.value = p.hp || 7000;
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
    e._handpan(e.drums.hitIn, mtof(p.n), v * 0.55, t, { character: 0.45, shape: 0.25 + dm * 0.15 });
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
  for (const v of this.melody.all) v.kill(t);
  this.melody.all = [];
  this.melody.voices.clear();
  for (const v of this.hand.voices) v.kill(t);
  this.hand.voices = [];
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
  handpanNote, scheduleDemoBar, DEMO, renderOffline, mtof };
if (typeof window !== "undefined") window.SynthLib = SynthLib;
