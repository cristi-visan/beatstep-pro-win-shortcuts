"use strict";
/*
 * Visualizer for the Synth screen. Canvas 2D, three views:
 *   rings    – radial spectrum around a pulsing core, a ripple for every note,
 *              melody notes lit on a 12-step pitch circle
 *   spectrum – log-frequency bars with falling peak caps
 *   scope    – stereo waveform with a soft trail
 * Note events come from the engine (timed to when the sound plays).
 */

const VIZ_COLORS = {
  bass: [255, 92, 60],      // red-orange
  melody: [255, 179, 71],   // amber
  hand: [255, 214, 120],    // gold
  drums: [127, 214, 255],   // cool blue
  kick: [255, 255, 255],
};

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

  setMode(m) { this.mode = m; this.peaks = []; this._clear(1); }

  /* note event from the engine: inst = bass|melody|drums|hand, info = {note|index} */
  event(inst, info) {
    let color = VIZ_COLORS[inst] || VIZ_COLORS.melody;
    let strength = 1;
    if (inst === "drums") {
      if (info.index === 0 || info.index === 12) { this.kick = 1; color = VIZ_COLORS.kick; strength = 1.4; }
      else strength = 0.6;
    }
    if (info.note !== undefined && inst !== "drums") {
      const pc = ((info.note % 12) + 12) % 12;
      this.pitch[pc] = 1;
      this.pitchColor[pc] = color;
    }
    if (this.reduced && inst === "drums" && strength < 1) return;
    const angle = info.note !== undefined ? ((info.note % 12) / 12) * Math.PI * 2 - Math.PI / 2 : Math.random() * Math.PI * 2;
    this.ripples.push({ color, born: performance.now(), strength, angle, inst });
    if (this.ripples.length > 60) this.ripples.shift();
  }

  _resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(this.cv.clientWidth * dpr));
    const h = Math.max(1, Math.round(this.cv.clientHeight * dpr));
    if (this.cv.width !== w || this.cv.height !== h) { this.cv.width = w; this.cv.height = h; }
    this.dpr = dpr;
  }

  _clear(alpha) {
    const g = this.g;
    g.globalCompositeOperation = "source-over";
    g.fillStyle = `rgba(14, 15, 19, ${alpha})`;
    g.fillRect(0, 0, this.cv.width, this.cv.height);
  }

  /* log-spaced bands in dB-normalised 0..1 */
  _bands(n, data, lo = 30, hi = 16000) {
    const out = new Float32Array(n);
    if (!this.analyser) return out;
    const binHz = this.sr / 2 / data.length;
    for (let i = 0; i < n; i++) {
      const f0 = lo * Math.pow(hi / lo, i / n), f1 = lo * Math.pow(hi / lo, (i + 1) / n);
      let a = Math.floor(f0 / binHz), b = Math.max(a + 1, Math.ceil(f1 / binHz));
      let m = -200;
      for (let k = a; k < b && k < data.length; k++) if (data[k] > m) m = data[k];
      // tilt: +3 dB/octave so highs aren't drowned by the bass
      const tilt = 3 * Math.log2(Math.max(f0, 40) / 200);
      out[i] = Math.max(0, Math.min(1, (m + tilt + 78) / 64));
    }
    return out;
  }

  _energy(lo, hi) {
    if (!this.analyser) return 0;
    const binHz = this.sr / 2 / this.freq.length;
    let s = 0, n = 0;
    for (let k = Math.floor(lo / binHz); k <= Math.ceil(hi / binHz) && k < this.freq.length; k++) { s += Math.pow(10, this.freq[k] / 20); n++; }
    return n ? Math.min(1, (s / n) * 18) : 0;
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
    if (this.mode === "spectrum") this._spectrum(now);
    else if (this.mode === "scope") this._scope(now);
    else this._rings(now, dt);
  }

  /* ------------------------------------------------------------- rings */
  _rings(now) {
    const g = this.g, W = this.cv.width, H = this.cv.height, d = this.dpr;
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
      g.strokeStyle = "rgba(255,138,61,0.28)";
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
      grad.addColorStop(0, "rgba(255,92,60,0.5)");
      grad.addColorStop(0.55, "rgba(255,138,61,0.32)");
      grad.addColorStop(1, "rgba(255,214,120,0.12)");
      g.fillStyle = grad;
      g.fill();
      g.beginPath();                                   // outline only the outer edge
      pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
      g.strokeStyle = "rgba(255,179,71,0.5)";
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
      const [r_, g_, b_] = rp.color;
      g.strokeStyle = `rgba(${r_},${g_},${b_},${(1 - p) * 0.45 * Math.min(1, rp.strength)})`;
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
    g.strokeStyle = `rgba(255,138,61,${0.25 + this.kick * 0.6})`;
    g.stroke();

    // pitch circle: 12 tone fields, like the notes on a pan
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2 - Math.PI / 2;
      const x = cx + Math.cos(a) * coreR * 0.72, y = cy + Math.sin(a) * coreR * 0.72;
      const v = this.pitch[i];
      const [r_, g_, b_] = this.pitchColor[i];
      g.fillStyle = v > 0.02 ? `rgba(${r_},${g_},${b_},${0.25 + v * 0.75})` : "rgba(90,93,104,0.55)";
      g.beginPath(); g.arc(x, y, (3 + v * 6) * d, 0, Math.PI * 2); g.fill();
      if (v > 0.3 && !this.reduced) {
        g.fillStyle = `rgba(${r_},${g_},${b_},${v * 0.25})`;
        g.beginPath(); g.arc(x, y, (10 + v * 10) * d, 0, Math.PI * 2); g.fill();
      }
    }
    // ding
    g.fillStyle = `rgba(255,255,255,${0.08 + this.kick * 0.5})`;
    g.beginPath(); g.arc(cx, cy, coreR * 0.28, 0, Math.PI * 2); g.fill();
  }

  /* ---------------------------------------------------------- spectrum */
  _spectrum() {
    const g = this.g, W = this.cv.width, H = this.cv.height, d = this.dpr;
    this._clear(1);
    const N = Math.max(32, Math.min(110, Math.floor(W / (9 * d))));
    const band = this._bands(N, this.freq);
    if (this.peaks.length !== N) this.peaks = new Array(N).fill(0);
    const gap = 2 * d, bw = (W - gap * (N - 1)) / N;
    const base = H - 18 * d;
    const grad = g.createLinearGradient(0, base, 0, 0);
    grad.addColorStop(0, "#ff5c3c");
    grad.addColorStop(0.5, "#ff8a3d");
    grad.addColorStop(1, "#ffd678");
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
      const [r_, g_, b_] = rp.color;
      g.fillStyle = `rgba(${r_},${g_},${b_},${(1 - p) * 0.8})`;
      const x = ((rp.angle + Math.PI / 2) / (Math.PI * 2)) * W;
      g.fillRect(x - 10 * d, 0, 20 * d, 4 * d);
    }
  }

  /* ------------------------------------------------------------- scope */
  _scope() {
    const g = this.g, W = this.cv.width, H = this.cv.height, d = this.dpr;
    this._clear(this.reduced ? 1 : 0.35);
    if (!this.analyser) return;
    this.aL.getFloatTimeDomainData(this.timeL);
    this.aR.getFloatTimeDomainData(this.timeR);
    // trigger on a rising zero crossing so the wave stands still
    let start = 0;
    for (let i = 1; i < this.timeL.length / 2; i++) if (this.timeL[i - 1] < 0 && this.timeL[i] >= 0) { start = i; break; }
    const span = Math.floor(this.timeL.length / 2);
    for (const [data, color, off] of [[this.timeL, "255,138,61", -0.18], [this.timeR, "255,214,120", 0.18]]) {
      g.strokeStyle = `rgba(${color},0.9)`;
      g.lineWidth = 2 * d;
      g.beginPath();
      for (let i = 0; i < span; i++) {
        const x = (i / (span - 1)) * W;
        const y = H * (0.5 + off) - data[start + i] * H * 0.3;
        i ? g.lineTo(x, y) : g.moveTo(x, y);
      }
      g.stroke();
    }
    g.fillStyle = "rgba(139,143,155,0.9)";
    g.font = `${11 * d}px "Cascadia Mono", Consolas, monospace`;
    g.fillText("L", 8 * d, H * 0.32 - 6 * d);
    g.fillText("R", 8 * d, H * 0.68 - 6 * d);
  }
}

window.Visualizer = Visualizer;
window.VIZ_COLORS = VIZ_COLORS;
