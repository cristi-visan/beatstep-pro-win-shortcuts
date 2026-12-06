"use strict";
/*
 * Visualizer. Canvas 2D, eight views:
 *   rings       – radial spectrum around a pulsing core, a ripple for every note,
 *                 notes lit on a 12-step pitch circle
 *   nebula      – particles thrown out by every note, swirling with the music
 *   ridges      – a 3D landscape of the spectrum's recent past
 *   spectrogram – scrolling frequency waterfall; notes marked at their pitch
 *   spectrum    – log-frequency bars with falling peak caps
 *   scope       – stereo waveform with a soft trail
 *   vector      – stereo vectorscope (mid/side Lissajous) with phosphor glow
 *   notes       – a live piano roll of everything that plays
 * Note events come from the engine (timed to when the sound plays).
 * Options: theme (ember, ice, neon, mono), gain (dB sensitivity), hud (info overlay).
 */

const VIZ_THEMES = {
  ember: { bass: [255, 92, 60], melody: [255, 179, 71], hand: [255, 214, 120], drums: [127, 214, 255], kick: [255, 255, 255],
    grad: ["#ff5c3c", "#ff8a3d", "#ffd678"], accent: [255, 138, 61], bg: [14, 15, 19],
    map: [[0, 0, 0], [40, 8, 30], [120, 20, 40], [220, 70, 30], [255, 150, 50], [255, 230, 150], [255, 255, 255]] },
  ice: { bass: [70, 130, 255], melody: [110, 220, 255], hand: [200, 240, 255], drums: [176, 128, 255], kick: [255, 255, 255],
    grad: ["#2f5bff", "#46c8ff", "#d8f8ff"], accent: [70, 200, 255], bg: [8, 12, 20],
    map: [[0, 0, 0], [5, 10, 40], [20, 40, 120], [30, 110, 220], [70, 200, 255], [190, 245, 255], [255, 255, 255]] },
  neon: { bass: [255, 42, 160], melody: [0, 255, 200], hand: [255, 238, 80], drums: [150, 100, 255], kick: [255, 255, 255],
    grad: ["#ff2aa0", "#8a5cff", "#00ffd0"], accent: [0, 255, 200], bg: [8, 6, 16],
    map: [[0, 0, 0], [30, 0, 50], [100, 0, 140], [200, 20, 160], [255, 60, 120], [0, 255, 200], [230, 255, 250]] },
  mono: { bass: [235, 235, 235], melody: [200, 200, 200], hand: [255, 255, 255], drums: [140, 140, 140], kick: [255, 255, 255],
    grad: ["#4a4a4a", "#a0a0a0", "#ffffff"], accent: [220, 220, 220], bg: [10, 10, 10],
    map: [[0, 0, 0], [30, 30, 30], [70, 70, 70], [120, 120, 120], [180, 180, 180], [230, 230, 230], [255, 255, 255]] },
};
const VIZ_COLORS = VIZ_THEMES.ember;
const VIZ_MODES = [["rings", "Rings"], ["nebula", "Nebula"], ["ridges", "Ridges"], ["spectrogram", "Spectrogram"],
  ["spectrum", "Spectrum"], ["scope", "Scope"], ["vector", "Vector"], ["notes", "Notes"]];
const NOTE_LABELS = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "Bb", "B"];
const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

class Visualizer {
  constructor(canvas) {
    this.cv = canvas;
    this.g = canvas.getContext("2d");
    this.mode = "rings";
    this.analyser = null;         // stereo pair set by attach()
    this.ripples = [];
    this.pitch = new Array(12).fill(0);   // glow per pitch class
    this.pitchColor = new Array(12).fill(VIZ_COLORS.melody);
    this.peaks = [];
    this.kick = 0;
    this.particles = [];
    this.ridge = [];
    this.roll = [];               // notes view: {inst, note, row, t0, t1, color}
    this.recent = [];             // hud: last notes
    this.pending = [];            // spectrogram: notes to mark in the next column
    this.info = null;             // hud: { bpm, pos }
    this.opts = { theme: "ember", gain: 0, hud: true };
    this.T = VIZ_THEMES.ember;
    this.t0 = performance.now();
    this.reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    this._resize = this._resize.bind(this);
    new ResizeObserver(this._resize).observe(canvas);
    this._resize();
    this._frame = this._frame.bind(this);
    requestAnimationFrame(this._frame);
  }

  attach(ctx, sourceNode) {
    const split = ctx.createChannelSplitter(2);
    this.aL = ctx.createAnalyser();
    this.aR = ctx.createAnalyser();
    for (const a of [this.aL, this.aR]) { a.fftSize = 4096; a.smoothingTimeConstant = 0.78; }
    sourceNode.connect(split);
    split.connect(this.aL, 0);
    split.connect(this.aR, 1);
    this.sr = ctx.sampleRate;
    this.freq = new Float32Array(this.aL.frequencyBinCount);
    this.freqR = new Float32Array(this.aR.frequencyBinCount);
    this.timeL = new Float32Array(this.aL.fftSize);
    this.timeR = new Float32Array(this.aR.fftSize);
    this.analyser = this.aL;
  }

  setMode(m) {
    this.mode = VIZ_MODES.some(([k]) => k === m) ? m : "rings";
    this.peaks = []; this.ridge = []; this.particles = []; this.spec = null;
    this._clear(1);
  }

  setOptions(o) {
    Object.assign(this.opts, o || {});
    this.T = VIZ_THEMES[this.opts.theme] || VIZ_THEMES.ember;
    this.spec = null;
    this._clear(1);
  }

  _color(inst) { return this.T[inst] || this.T.melody; }

  /* note event from the engine: inst = bass|melody|drums|hand, info = {note|index, vel} */
  event(inst, info) {
    let color = this._color(inst);
    let strength = 1;
    const isKick = inst === "drums" && (info.index === 0 || info.index === 12);
    if (inst === "drums") {
      if (isKick) { this.kick = 1; color = this.T.kick; strength = 1.4; }
      else strength = 0.6;
    }
    const vel = (info.vel || 100) / 127;
    if (info.note !== undefined && inst !== "drums") {
      const pc = ((info.note % 12) + 12) % 12;
      this.pitch[pc] = 1;
      this.pitchColor[pc] = color;
    }
    const now = performance.now();
    // notes view and HUD
    const sustained = inst === "bass" || inst === "melody";
    this.roll.push({ inst, note: info.note, index: info.index, t0: now, t1: sustained ? null : now + (inst === "hand" ? 700 : 120), color, vel });
    if (this.roll.length > 400) this.roll.splice(0, this.roll.length - 400);
    this.recent.push({ inst, label: info.note !== undefined && inst !== "drums" ? NOTE_LABELS[((info.note % 12) + 12) % 12] + (Math.floor(info.note / 12) - 1) : `Pad ${info.index + 1}`, t: now, color });
    if (this.recent.length > 8) this.recent.shift();
    this.pending.push({ inst, note: info.note, color, isKick });
    if (this.pending.length > 32) this.pending.shift();
    // nebula particles
    if (this.mode === "nebula") this._burst(inst, info, color, isKick, vel);
    if (this.reduced && inst === "drums" && strength < 1) return;
    const angle = info.note !== undefined ? ((info.note % 12) / 12) * Math.PI * 2 - Math.PI / 2 : Math.random() * Math.PI * 2;
    this.ripples.push({ color, born: now, strength, angle, inst });
    if (this.ripples.length > 60) this.ripples.shift();
  }

  noteOff(inst, info) {
    const now = performance.now();
    for (let i = this.roll.length - 1; i >= 0; i--) {
      const r = this.roll[i];
      if (r.inst === inst && r.note === info.note && r.t1 === null) { r.t1 = now; break; }
    }
  }

  _resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(this.cv.clientWidth * dpr));
    const h = Math.max(1, Math.round(this.cv.clientHeight * dpr));
    if (this.cv.width !== w || this.cv.height !== h) { this.cv.width = w; this.cv.height = h; this.spec = null; }
    this.dpr = dpr;
  }

  _clear(alpha) {
    const g = this.g;
    g.globalCompositeOperation = "source-over";
    g.fillStyle = rgba(this.T.bg, alpha);
    g.fillRect(0, 0, this.cv.width, this.cv.height);
  }

  /* log-spaced bands in dB-normalised 0..1 */
  _bands(n, data, lo = 30, hi = 16000) {
    const out = new Float32Array(n);
    if (!this.analyser) return out;
    const binHz = this.sr / 2 / data.length, gain = this.opts.gain || 0;
    for (let i = 0; i < n; i++) {
      const f0 = lo * Math.pow(hi / lo, i / n), f1 = lo * Math.pow(hi / lo, (i + 1) / n);
      const a = Math.floor(f0 / binHz), b = Math.max(a + 1, Math.ceil(f1 / binHz));
      let m = -200;
      for (let k = a; k < b && k < data.length; k++) if (data[k] > m) m = data[k];
      // tilt: +3 dB/octave so highs aren't drowned by the bass
      const tilt = 3 * Math.log2(Math.max(f0, 40) / 200);
      out[i] = Math.max(0, Math.min(1, (m + tilt + 78 + gain) / 64));
    }
    return out;
  }

  _energy(lo, hi) {
    if (!this.analyser) return 0;
    const binHz = this.sr / 2 / this.freq.length;
    let s = 0, n = 0;
    for (let k = Math.floor(lo / binHz); k <= Math.ceil(hi / binHz) && k < this.freq.length; k++) { s += Math.pow(10, this.freq[k] / 20); n++; }
    return n ? Math.min(1, (s / n) * 18 * Math.pow(10, (this.opts.gain || 0) / 20)) : 0;
  }

  _frame(now) {
    requestAnimationFrame(this._frame);
    if (document.hidden || !this.cv.clientWidth) return;     // hidden tab or hidden view
    if (this.analyser) {
      this.aL.getFloatFrequencyData(this.freq);
      this.aR.getFloatFrequencyData(this.freqR);
    }
    const dt = Math.min(0.05, (now - (this._last || now)) / 1000);
    this._last = now;
    for (let i = 0; i < 12; i++) this.pitch[i] *= Math.pow(0.12, dt);
    this.kick *= Math.pow(0.02, dt);
    switch (this.mode) {
      case "spectrum": this._spectrum(now); break;
      case "scope": this._scope(now); break;
      case "nebula": this._nebula(now, dt); break;
      case "ridges": this._ridges(now); break;
      case "spectrogram": this._spectrogram(now); break;
      case "vector": this._vector(now); break;
      case "notes": this._notes(now); break;
      default: this._rings(now, dt);
    }
    if (this.opts.hud) this._hud(now);
  }

  /* --------------------------------------------------------------- hud */
  _hud(now) {
    const g = this.g, d = this.dpr;
    g.globalCompositeOperation = "source-over";
    g.font = `${12 * d}px "Cascadia Mono", "Roboto Mono", Consolas, monospace`;
    g.textBaseline = "top";
    let x = 12 * d;
    const y = 10 * d;
    g.fillStyle = rgba(this.T.bg, 1);                      // clean strip so trail modes don't smear the text
    g.fillRect(0, 0, Math.min(this.cv.width, 520 * d), 28 * d);
    if (this.info && this.info.bpm) {
      const txt = `${Math.round(this.info.bpm)} BPM${this.info.pos ? "  " + this.info.pos : ""}`;
      g.fillStyle = "rgba(0,0,0,0.35)";
      g.fillRect(x - 6 * d, y - 4 * d, g.measureText(txt).width + 12 * d, 20 * d);
      g.fillStyle = "rgba(236,237,241,0.85)";
      g.fillText(txt, x, y);
      x += g.measureText(txt).width + 22 * d;
    }
    for (const r of this.recent) {
      const age = (now - r.t) / 2500;
      if (age > 1) continue;
      g.fillStyle = rgba(r.color, (1 - age) * 0.95);
      g.fillText(r.label, x, y);
      x += g.measureText(r.label).width + 12 * d;
    }
    g.textBaseline = "alphabetic";
  }

  /* ------------------------------------------------------------- rings */
  _rings(now) {
    const g = this.g, W = this.cv.width, H = this.cv.height, d = this.dpr, T = this.T;
    this._clear(this.reduced ? 1 : 0.4);
    const cx = W / 2, cy = H / 2;
    const R = Math.min(W, H) * 0.2;
    const maxLen = Math.min(W, H) * 0.26;
    const t = (now - this.t0) / 1000;
    const bass = this._energy(30, 140);
    const idle = !this.analyser;

    // waveform horizon across the full width, behind everything
    if (this.analyser) {
      this.aL.getFloatTimeDomainData(this.timeL);
      g.strokeStyle = rgba(T.accent, 0.28);
      g.lineWidth = 1.5 * d;
      g.beginPath();
      const span = this.timeL.length;
      for (let i = 0; i < span; i += 4) {
        const x = (i / (span - 1)) * W, y = cy - this.timeL[i] * H * 0.35;
        i ? g.lineTo(x, y) : g.moveTo(x, y);
      }
      g.stroke();
    }

    // radial spectrum, mirrored left/right
    const N = 72;
    const smooth = b => b.map((v, i) => (b[Math.max(0, i - 1)] + 2 * v + b[Math.min(b.length - 1, i + 1)]) / 4);
    const L = smooth(this._bands(N, this.freq)), Rr = smooth(this._bands(N, this.freqR || this.freq));
    for (const side of [1, -1]) {
      const band = side === 1 ? Rr : L;
      const pts = [];
      for (let i = 0; i <= N; i++) {
        const k = Math.min(i, N - 1);
        const v = idle ? 0.05 + 0.04 * Math.sin(t * 1.3 + i * 0.3) : band[k];
        const a = -Math.PI / 2 + side * (i / N) * Math.PI;
        const r = R + 6 * d + v * maxLen;
        pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
      }
      g.beginPath();
      pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
      for (let i = N; i >= 0; i--) {
        const a = -Math.PI / 2 + side * (i / N) * Math.PI;
        g.lineTo(cx + Math.cos(a) * (R + 4 * d), cy + Math.sin(a) * (R + 4 * d));
      }
      g.closePath();
      const grad = g.createRadialGradient(cx, cy, R, cx, cy, R + maxLen);
      grad.addColorStop(0, rgba(T.bass, 0.5));
      grad.addColorStop(0.55, rgba(T.accent, 0.32));
      grad.addColorStop(1, rgba(T.hand, 0.12));
      g.fillStyle = grad;
      g.fill();
      g.beginPath();                                   // outline only the outer edge
      pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
      g.strokeStyle = rgba(T.melody, 0.5);
      g.lineWidth = 1 * d;
      g.stroke();
    }
    g.globalCompositeOperation = "lighter";

    // ripples
    const life = 1400;
    this.ripples = this.ripples.filter(r => now - r.born < life);
    for (const rp of this.ripples) {
      const p = Math.max(0, (now - rp.born) / life);
      const ease = 1 - Math.pow(1 - p, 3);
      g.strokeStyle = rgba(rp.color, (1 - p) * 0.45 * Math.min(1, rp.strength));
      g.lineWidth = (rp.inst === "drums" ? 2 : 3) * d * rp.strength * (1 - p * 0.6);
      g.beginPath();
      if (rp.inst === "drums") {
        g.arc(cx, cy, R * (0.9 + ease * 2.4), 0, Math.PI * 2);
      } else {
        // melodic ripples bloom from their spot on the pitch circle
        const px = cx + Math.cos(rp.angle) * R * 0.72, py = cy + Math.sin(rp.angle) * R * 0.72;
        g.arc(px, py, 4 * d + ease * R * 1.1, 0, Math.PI * 2);
      }
      g.stroke();
    }

    // core
    g.globalCompositeOperation = "source-over";
    const pulse = 1 + bass * 0.12 + this.kick * 0.1 + (idle ? 0.02 * Math.sin(t * 1.6) : 0);
    const coreR = R * 0.86 * pulse;
    const core = g.createRadialGradient(cx - coreR * 0.25, cy - coreR * 0.3, coreR * 0.1, cx, cy, coreR);
    core.addColorStop(0, `rgba(70,72,82,1)`);
    core.addColorStop(1, `rgba(32,33,40,1)`);
    g.fillStyle = core;
    g.beginPath(); g.arc(cx, cy, coreR, 0, Math.PI * 2); g.fill();
    g.lineWidth = 1.5 * d;
    g.strokeStyle = rgba(T.accent, 0.25 + this.kick * 0.6);
    g.stroke();

    // pitch circle: 12 tone fields, like the notes on a pan
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2 - Math.PI / 2;
      const x = cx + Math.cos(a) * coreR * 0.72, y = cy + Math.sin(a) * coreR * 0.72;
      const v = this.pitch[i];
      const c = this.pitchColor[i];
      g.fillStyle = v > 0.02 ? rgba(c, 0.25 + v * 0.75) : "rgba(90,93,104,0.55)";
      g.beginPath(); g.arc(x, y, (3 + v * 6) * d, 0, Math.PI * 2); g.fill();
      if (v > 0.3 && !this.reduced) {
        g.fillStyle = rgba(c, v * 0.25);
        g.beginPath(); g.arc(x, y, (10 + v * 10) * d, 0, Math.PI * 2); g.fill();
      }
    }
    // ding
    g.fillStyle = `rgba(255,255,255,${0.08 + this.kick * 0.5})`;
    g.beginPath(); g.arc(cx, cy, coreR * 0.28, 0, Math.PI * 2); g.fill();
  }

  /* ------------------------------------------------------------ nebula */
  _burst(inst, info, color, isKick, vel) {
    const W = this.cv.width, H = this.cv.height, d = this.dpr, R = Math.min(W, H) * 0.16;
    const cx = W / 2, cy = H / 2;
    let n, x, y, speed, size;
    if (inst === "drums") {
      n = isKick ? 70 : 16; x = cx; y = cy; speed = isKick ? 7 : 4; size = isKick ? 2.4 : 1.6;
      if (!isKick) { const a = Math.random() * Math.PI * 2; x = cx + Math.cos(a) * R * 1.8; y = cy + Math.sin(a) * R * 1.8; }
    } else {
      const a = ((info.note % 12) / 12) * Math.PI * 2 - Math.PI / 2;
      const oct = Math.max(0, Math.min(1, (info.note - 28) / 60));
      const r = R * (0.5 + oct * 1.4);
      x = cx + Math.cos(a) * r; y = cy + Math.sin(a) * r;
      n = Math.round((inst === "bass" ? 26 : 34) * (0.5 + vel)); speed = inst === "bass" ? 2.5 : 3.6; size = inst === "bass" ? 2.8 : 2;
    }
    if (this.reduced) n = Math.ceil(n / 3);
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2, s = speed * (0.3 + Math.random()) * d;
      this.particles.push({ x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, life: 0, max: 1.2 + Math.random() * 1.8, color, size: size * (0.6 + Math.random() * 0.8) * d });
    }
    if (this.particles.length > 1600) this.particles.splice(0, this.particles.length - 1600);
  }

  _nebula(now, dt) {
    const g = this.g, W = this.cv.width, H = this.cv.height, d = this.dpr, T = this.T;
    this._clear(this.reduced ? 1 : 0.16);
    const cx = W / 2, cy = H / 2;
    const bass = this._energy(30, 160), mid = this._energy(300, 2500), high = this._energy(4000, 12000);
    // glowing core breathing with the low end
    const R = Math.min(W, H) * (0.08 + bass * 0.06 + this.kick * 0.05);
    const core = g.createRadialGradient(cx, cy, 0, cx, cy, R * 3);
    core.addColorStop(0, rgba(T.hand, 0.35 + this.kick * 0.4));
    core.addColorStop(0.35, rgba(T.bass, 0.12 + bass * 0.2));
    core.addColorStop(1, rgba(T.bg, 0));
    g.fillStyle = core;
    g.fillRect(cx - R * 3, cy - R * 3, R * 6, R * 6);
    // ambient dust that drifts in on its own
    if (Math.random() < 0.6 + high * 2) {
      const a = Math.random() * Math.PI * 2, r = Math.min(W, H) * (0.45 + Math.random() * 0.2);
      this.particles.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r, vx: -Math.cos(a) * 0.3 * d, vy: -Math.sin(a) * 0.3 * d, life: 0, max: 4, color: T.accent, size: 1.2 * d, dust: true });
    }
    g.globalCompositeOperation = "lighter";
    const swirl = (0.6 + mid * 3) * dt, cs = Math.cos(swirl), sn = Math.sin(swirl);
    const keep = [];
    for (const p of this.particles) {
      p.life += dt;
      if (p.life > p.max) continue;
      // swirl around the centre, slow down, get pushed out by the kick
      const rx = p.x - cx, ry = p.y - cy, dist = Math.hypot(rx, ry) || 1;
      const nx = cx + rx * cs - ry * sn, ny = cy + rx * sn + ry * cs;
      p.x = nx + p.vx; p.y = ny + p.vy;
      const push = this.kick * 1.5 * d;
      p.x += (rx / dist) * push; p.y += (ry / dist) * push;
      p.vx *= 0.975; p.vy *= 0.975;
      const k = 1 - p.life / p.max;
      g.fillStyle = rgba(p.color, (p.dust ? 0.35 : 0.85) * k);
      const s = p.size * (0.5 + k);
      g.fillRect(p.x - s / 2, p.y - s / 2, s, s);
      keep.push(p);
    }
    this.particles = keep;
    // a thin spectrum halo
    const N = 96, band = this._bands(N, this.freq), Rh = Math.min(W, H) * 0.34;
    g.strokeStyle = rgba(T.accent, 0.35);
    g.lineWidth = 1.2 * d;
    g.beginPath();
    for (let i = 0; i <= N; i++) {
      const v = band[i % N], a = (i / N) * Math.PI * 2 - Math.PI / 2, r = Rh + v * Rh * 0.35;
      const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
      i ? g.lineTo(x, y) : g.moveTo(x, y);
    }
    g.stroke();
    g.globalCompositeOperation = "source-over";
  }

  /* ------------------------------------------------------------ ridges */
  _ridges() {
    const g = this.g, W = this.cv.width, H = this.cv.height, d = this.dpr, T = this.T;
    this._clear(1);
    const N = 110, LINES = 44;
    const smooth = b => b.map((v, i) => (b[Math.max(0, i - 1)] + 2 * v + b[Math.min(b.length - 1, i + 1)]) / 4);
    this.ridge.unshift(smooth(this._bands(N, this.freq, 30, 14000)));
    if (this.ridge.length > LINES) this.ridge.length = LINES;
    const horizon = H * 0.22, front = H * 0.94;
    for (let li = this.ridge.length - 1; li >= 0; li--) {
      const z = li / LINES;                          // 0 front .. 1 back
      const persp = 1 / (1 + z * 2.2);
      const y0 = horizon + (front - horizon) * persp * (1 - z * 0.05);
      const width = W * (0.35 + 0.6 * persp), x0 = (W - width) / 2;
      const amp = H * 0.32 * persp;
      const band = this.ridge[li];
      g.beginPath();
      g.moveTo(x0, y0);
      for (let i = 0; i < N; i++) {
        const x = x0 + (i / (N - 1)) * width;
        const shape = Math.sin((i / (N - 1)) * Math.PI);       // calmer at the edges
        g.lineTo(x, y0 - band[i] * amp * (0.35 + 0.65 * shape));
      }
      g.lineTo(x0 + width, y0);
      g.closePath();
      g.fillStyle = rgba(T.bg, 1);
      g.fill();
      const fade = 1 - z;
      const c = li === 0 ? T.hand : li < 6 ? T.melody : T.accent;
      g.strokeStyle = rgba(c, 0.15 + fade * 0.85);
      g.lineWidth = (li === 0 ? 2.2 : 1.2) * d * (0.5 + persp);
      g.stroke();
    }
    // kick flash on the horizon
    if (this.kick > 0.05) {
      const grad = g.createLinearGradient(0, horizon - 60 * d, 0, horizon + 20 * d);
      grad.addColorStop(0, rgba(T.bass, 0));
      grad.addColorStop(1, rgba(T.bass, this.kick * 0.35));
      g.fillStyle = grad;
      g.fillRect(0, horizon - 60 * d, W, 80 * d);
    }
  }

  /* -------------------------------------------------------- spectrogram */
  _spectrogram() {
    const g = this.g, W = this.cv.width, H = this.cv.height, d = this.dpr, T = this.T;
    const lo = 30, hi = 16000, colW = Math.max(1, Math.round(2 * d));
    if (!this.spec || this.spec.width !== W || this.spec.height !== H) {
      this.spec = document.createElement("canvas");
      this.spec.width = W; this.spec.height = H;
      this.specG = this.spec.getContext("2d");
      this.specG.fillStyle = rgba(T.bg, 1);
      this.specG.fillRect(0, 0, W, H);
      this.col = this.specG.createImageData(colW, H);
      // colour lookup table
      this.lut = new Uint8Array(256 * 3);
      const m = T.map;
      for (let i = 0; i < 256; i++) {
        const x = (i / 255) * (m.length - 1), k = Math.min(m.length - 2, Math.floor(x)), f = x - k;
        for (let ch = 0; ch < 3; ch++) this.lut[i * 3 + ch] = m[k][ch] + (m[k + 1][ch] - m[k][ch]) * f;
      }
    }
    const sg = this.specG;
    sg.drawImage(this.spec, -colW, 0);                 // scroll left
    const col = this.col.data, binHz = this.analyser ? this.sr / 2 / this.freq.length : 1, gain = this.opts.gain || 0;
    const yToF = y => lo * Math.pow(hi / lo, 1 - y / H);
    for (let y = 0; y < H; y++) {
      let v = 0;
      if (this.analyser) {
        const f0 = yToF(y + 1), f1 = yToF(y);
        const a = Math.floor(f0 / binHz), b = Math.max(a + 1, Math.ceil(f1 / binHz));
        let m = -200;
        for (let k = a; k < b && k < this.freq.length; k++) if (this.freq[k] > m) m = this.freq[k];
        const tilt = 3 * Math.log2(Math.max(f0, 40) / 200);
        v = Math.max(0, Math.min(1, (m + tilt + 84 + gain) / 70));
      }
      const li = Math.round(Math.pow(v, 1.3) * 255) * 3;
      for (let x = 0; x < colW; x++) {
        const o = (y * colW + x) * 4;
        col[o] = this.lut[li]; col[o + 1] = this.lut[li + 1]; col[o + 2] = this.lut[li + 2]; col[o + 3] = 255;
      }
    }
    sg.putImageData(this.col, W - colW, 0);
    // notes marked where their fundamental sits
    for (const p of this.pending) {
      sg.fillStyle = rgba(p.color, 1);
      if (p.note !== undefined && p.inst !== "drums") {
        const f = 440 * Math.pow(2, (p.note - 69) / 12);
        const y = H * (1 - Math.log(f / lo) / Math.log(hi / lo));
        sg.fillRect(W - 7 * d, y - 2 * d, 7 * d, 4 * d);
      } else {
        sg.fillRect(W - 7 * d, H - (p.isKick ? 10 : 5) * d, 7 * d, (p.isKick ? 10 : 5) * d);
      }
    }
    this.pending = [];
    g.globalCompositeOperation = "source-over";
    g.drawImage(this.spec, 0, 0);
    // frequency scale
    g.font = `${11 * d}px "Cascadia Mono", Consolas, monospace`;
    g.fillStyle = "rgba(220,222,230,0.7)";
    for (const f of [50, 100, 250, 500, 1000, 2500, 5000, 10000]) {
      const y = H * (1 - Math.log(f / lo) / Math.log(hi / lo));
      g.fillRect(0, y, 6 * d, 1 * d);
      g.fillText(f >= 1000 ? `${f / 1000}k` : String(f), 9 * d, y + 4 * d);
    }
  }

  /* ---------------------------------------------------------- spectrum */
  _spectrum() {
    const g = this.g, W = this.cv.width, H = this.cv.height, d = this.dpr, T = this.T;
    this._clear(1);
    const N = Math.max(32, Math.min(110, Math.floor(W / (9 * d))));
    const band = this._bands(N, this.freq);
    if (this.peaks.length !== N) this.peaks = new Array(N).fill(0);
    const gap = 2 * d, bw = (W - gap * (N - 1)) / N;
    const base = H - 18 * d;
    const grad = g.createLinearGradient(0, base, 0, 0);
    grad.addColorStop(0, T.grad[0]);
    grad.addColorStop(0.5, T.grad[1]);
    grad.addColorStop(1, T.grad[2]);
    for (let i = 0; i < N; i++) {
      const v = band[i], h = v * (base - 6 * d);
      const x = i * (bw + gap);
      g.fillStyle = grad;
      g.fillRect(x, base - h, bw, h);
      this.peaks[i] = Math.max(v, this.peaks[i] - 0.008);
      g.fillStyle = "rgba(255,255,255,0.75)";
      g.fillRect(x, base - this.peaks[i] * (base - 6 * d) - 2 * d, bw, 2 * d);
    }
    // frequency labels
    g.fillStyle = "rgba(139,143,155,0.9)";
    g.font = `${11 * d}px "Cascadia Mono", Consolas, monospace`;
    for (const f of [50, 100, 250, 500, 1000, 2500, 5000, 10000]) {
      const x = (Math.log(f / 30) / Math.log(16000 / 30)) * W;
      g.fillText(f >= 1000 ? `${f / 1000}k` : String(f), x + 3 * d, H - 4 * d);
    }
    // note flashes along the top
    const now = performance.now();
    this.ripples = this.ripples.filter(r => now - r.born < 500);
    for (const rp of this.ripples) {
      const p = Math.max(0, (now - rp.born) / 500);
      g.fillStyle = rgba(rp.color, (1 - p) * 0.8);
      const x = ((rp.angle + Math.PI / 2) / (Math.PI * 2)) * W;
      g.fillRect(x - 10 * d, 0, 20 * d, 4 * d);
    }
  }

  /* ------------------------------------------------------------- scope */
  _scope() {
    const g = this.g, W = this.cv.width, H = this.cv.height, d = this.dpr, T = this.T;
    this._clear(this.reduced ? 1 : 0.35);
    if (!this.analyser) return;
    this.aL.getFloatTimeDomainData(this.timeL);
    this.aR.getFloatTimeDomainData(this.timeR);
    // trigger on a rising zero crossing so the wave stands still
    let start = 0;
    for (let i = 1; i < this.timeL.length / 2; i++) if (this.timeL[i - 1] < 0 && this.timeL[i] >= 0) { start = i; break; }
    const span = Math.floor(this.timeL.length / 2), k = Math.pow(10, (this.opts.gain || 0) / 20);
    for (const [data, color, off] of [[this.timeL, T.accent, -0.18], [this.timeR, T.hand, 0.18]]) {
      g.strokeStyle = rgba(color, 0.9);
      g.lineWidth = 2 * d;
      g.beginPath();
      for (let i = 0; i < span; i++) {
        const x = (i / (span - 1)) * W;
        const y = H * (0.5 + off) - data[start + i] * H * 0.3 * k;
        i ? g.lineTo(x, y) : g.moveTo(x, y);
      }
      g.stroke();
    }
    g.fillStyle = "rgba(139,143,155,0.9)";
    g.font = `${11 * d}px "Cascadia Mono", Consolas, monospace`;
    g.fillText("L", 8 * d, H * 0.32 - 6 * d);
    g.fillText("R", 8 * d, H * 0.68 - 6 * d);
  }

  /* ------------------------------------------------------------ vector */
  _vector() {
    const g = this.g, W = this.cv.width, H = this.cv.height, d = this.dpr, T = this.T;
    this._clear(this.reduced ? 1 : 0.22);
    const cx = W / 2, cy = H / 2, S = Math.min(W, H) * 0.42 * Math.pow(10, (this.opts.gain || 0) / 20) * 1.6;
    // guides
    g.strokeStyle = "rgba(120,124,136,0.25)";
    g.lineWidth = 1 * d;
    g.beginPath();
    g.moveTo(cx, cy - Math.min(W, H) * 0.45); g.lineTo(cx, cy + Math.min(W, H) * 0.45);
    g.moveTo(cx - Math.min(W, H) * 0.45, cy); g.lineTo(cx + Math.min(W, H) * 0.45, cy);
    g.stroke();
    g.beginPath(); g.arc(cx, cy, Math.min(W, H) * 0.45, 0, Math.PI * 2); g.stroke();
    if (!this.analyser) return;
    this.aL.getFloatTimeDomainData(this.timeL);
    this.aR.getFloatTimeDomainData(this.timeR);
    g.globalCompositeOperation = "lighter";
    const n = this.timeL.length;
    const lit = Math.max(...this.pitch);
    let c = T.accent;
    if (lit > 0.3) c = this.pitchColor[this.pitch.indexOf(lit)];
    g.strokeStyle = rgba(c, 0.55);
    g.lineWidth = 1.4 * d;
    g.beginPath();
    for (let i = 0; i < n; i += 2) {
      const l = this.timeL[i], r = this.timeR[i];
      const x = cx + (r - l) * 0.707 * S, y = cy - (l + r) * 0.707 * S;   // mid up, side across
      i ? g.lineTo(x, y) : g.moveTo(x, y);
    }
    g.stroke();
    g.fillStyle = rgba(T.hand, 0.06 + this.kick * 0.25);
    g.beginPath(); g.arc(cx, cy, 6 * d + this.kick * 30 * d, 0, Math.PI * 2); g.fill();
    g.globalCompositeOperation = "source-over";
    g.fillStyle = "rgba(139,143,155,0.8)";
    g.font = `${11 * d}px "Cascadia Mono", Consolas, monospace`;
    g.fillText("L", cx - Math.min(W, H) * 0.33, cy - Math.min(W, H) * 0.33);
    g.fillText("R", cx + Math.min(W, H) * 0.32, cy - Math.min(W, H) * 0.33);
    g.fillText("M", cx + 5 * d, cy - Math.min(W, H) * 0.45 + 12 * d);
  }

  /* ------------------------------------------------------------- notes */
  _notes(now) {
    const g = this.g, W = this.cv.width, H = this.cv.height, d = this.dpr, T = this.T;
    this._clear(1);
    const secs = 8, pps = W / secs, drumH = H * 0.18, top = 30 * d, pitchH = H - drumH - top - 6 * d;
    const lo = 28, hi = 96, rowH = pitchH / (hi - lo);
    const yOf = n => top + (hi - Math.max(lo, Math.min(hi, n))) * rowH;
    // octave lines
    g.font = `${10 * d}px "Cascadia Mono", Consolas, monospace`;
    for (let n = lo; n <= hi; n++) {
      if (n % 12 !== 0) continue;
      const y = yOf(n) + rowH;
      g.fillStyle = "rgba(255,255,255,0.06)"; g.fillRect(0, y, W, 1 * d);
      g.fillStyle = "rgba(139,143,155,0.8)"; g.fillText(`C${n / 12 - 1}`, 4 * d, y - 3 * d);
    }
    // beat lines when the tempo is known
    if (this.info && this.info.bpm) {
      const beat = 60 / this.info.bpm * 1000;
      const phase = this.info.beatAt ? (now - this.info.beatAt) % beat : now % beat;
      for (let x = W - (phase / 1000) * pps, i = 0; x > 0; x -= (beat / 1000) * pps, i++) {
        g.fillStyle = "rgba(255,255,255,0.05)"; g.fillRect(x, top, 1 * d, H - top);
      }
    }
    g.fillStyle = "rgba(255,255,255,0.04)";
    g.fillRect(0, H - drumH, W, drumH);
    const xOf = t => W - ((now - t) / 1000) * pps;
    this.roll = this.roll.filter(r => (r.t1 === null ? true : xOf(r.t1) > -10) && now - r.t0 < 60000);
    for (const r of this.roll) {
      const x0 = xOf(r.t0), x1 = r.t1 === null ? W : Math.max(x0 + 3 * d, xOf(r.t1));
      const a = 0.45 + 0.55 * ((r.vel || 100) / 127);
      g.fillStyle = rgba(r.color, a);
      if (r.inst === "drums") {
        const y = H - drumH + ((r.index || 0) % 16) * (drumH / 16);
        g.fillRect(x0, y, Math.max(4 * d, x1 - x0), Math.max(2 * d, drumH / 16 - 1 * d));
      } else {
        const y = yOf(r.note), h = Math.max(3 * d, rowH - 1 * d);
        g.fillRect(x0, y, x1 - x0, h);
        if (x1 - x0 > 34 * d && h > 9 * d) {
          g.fillStyle = "rgba(10,10,14,0.85)";
          g.fillText(NOTE_LABELS[((r.note % 12) + 12) % 12] + (Math.floor(r.note / 12) - 1), x0 + 3 * d, y + h - 2 * d);
        }
      }
    }
    // the "now" line
    g.fillStyle = rgba(T.accent, 0.6 + this.kick * 0.4);
    g.fillRect(W - 2 * d, top, 2 * d, H - top);
  }
}

window.Visualizer = Visualizer;
window.VIZ_COLORS = VIZ_COLORS;
window.VIZ_THEMES = VIZ_THEMES;
window.VIZ_MODES = VIZ_MODES;
