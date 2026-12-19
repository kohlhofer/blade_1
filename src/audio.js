// All-synth WebAudio: engine, wind, SFX and a minimal 132bpm synthwave loop.
import { clamp } from './util.js';

export class AudioSys {
  constructor() {
    this.ctx = null;
    this.muted = false;
    this.musicOn = true;
    this._engines = new Map();
    this._musicTimer = null;
  }

  init() {
    if (this.ctx) { if (this.ctx.state === 'suspended') this.ctx.resume(); return; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ctx = (this.ctx = new AC());
    this.master = ctx.createGain();
    this.master.gain.value = 0.9;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -18; comp.ratio.value = 6;
    this.master.connect(comp).connect(ctx.destination);

    // shared noise buffer
    const len = ctx.sampleRate * 1.2;
    this.noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = this.noiseBuf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;

    this.sfx = ctx.createGain(); this.sfx.gain.value = 0.85; this.sfx.connect(this.master);
    this.musicBus = ctx.createGain(); this.musicBus.gain.value = this.musicOn ? 0.17 : 0;
    // music runs through a lowpass that opens with speed/boost: the mix gets
    // brighter exactly when the race does
    this.musicFilter = ctx.createBiquadFilter(); this.musicFilter.type = 'lowpass';
    this.musicFilter.frequency.value = 900; this.musicFilter.Q.value = 0.8;
    this.musicBus.connect(this.musicFilter).connect(this.master);

    // continuous wall-grind voice, gain driven per frame
    const gz = ctx.createBufferSource(); gz.buffer = this.noiseBuf; gz.loop = true;
    const gf = ctx.createBiquadFilter(); gf.type = 'bandpass'; gf.frequency.value = 1500; gf.Q.value = 1.6;
    this.grindG = ctx.createGain(); this.grindG.gain.value = 0;
    gz.connect(gf).connect(this.grindG).connect(this.sfx);
    gz.start();
    this._grindF = gf;
  }

  setMuted(m) {
    this.muted = m;
    if (this.master) this.master.gain.value = m ? 0 : 0.9;
  }

  // ---------------- engine ----------------
  addEngine(ship) {
    if (!this.ctx || this._engines.has(ship.id)) return;
    const ctx = this.ctx;
    const g = ctx.createGain(); g.gain.value = 0;
    const filt = ctx.createBiquadFilter(); filt.type = 'lowpass'; filt.frequency.value = 500; filt.Q.value = 2.5;
    const o1 = ctx.createOscillator(); o1.type = 'sawtooth'; o1.frequency.value = 60;
    const o2 = ctx.createOscillator(); o2.type = 'sawtooth'; o2.frequency.value = 60; o2.detune.value = 9;
    const sub = ctx.createOscillator(); sub.type = 'sine'; sub.frequency.value = 30;
    const subG = ctx.createGain(); subG.gain.value = 0.5;
    o1.connect(filt); o2.connect(filt); sub.connect(subG).connect(filt);
    filt.connect(g).connect(this.sfx);
    // wind noise
    const nz = ctx.createBufferSource(); nz.buffer = this.noiseBuf; nz.loop = true;
    const nf = ctx.createBiquadFilter(); nf.type = 'bandpass'; nf.frequency.value = 900; nf.Q.value = 0.7;
    const ng = ctx.createGain(); ng.gain.value = 0;
    nz.connect(nf).connect(ng).connect(this.sfx);
    o1.start(); o2.start(); sub.start(); nz.start();
    this._engines.set(ship.id, { g, filt, o1, o2, sub, ng, nf });
  }

  removeEngine(ship) {
    const e = this._engines.get(ship.id);
    if (!e) return;
    try { e.o1.stop(); e.o2.stop(); e.sub.stop(); } catch (_) { /* noop */ }
    e.g.disconnect(); e.ng.disconnect();
    this._engines.delete(ship.id);
  }

  updateEngine(ship, dt, focus) {
    const e = this._engines.get(ship.id);
    if (!e || !this.ctx) return;
    const sn = ship.speedNorm;
    const t = this.ctx.currentTime;
    const f = 52 + 250 * sn + (ship.boostActive ? 40 : 0) + Math.sin(t * 31) * 2;
    e.o1.frequency.setTargetAtTime(f, t, 0.05);
    e.o2.frequency.setTargetAtTime(f * 1.005, t, 0.05);
    e.sub.frequency.setTargetAtTime(f * 0.5, t, 0.08);
    e.filt.frequency.setTargetAtTime(380 + 3400 * sn + (ship.boostActive ? 1200 : 0), t, 0.08);
    const vol = focus ? 0.16 : 0.05;
    e.g.gain.setTargetAtTime((0.05 + 0.1 * sn) * vol * 6, t, 0.1);
    e.ng.gain.setTargetAtTime((0.015 + 0.05 * sn) * (focus ? 1 : 0.4), t, 0.15);
    e.nf.frequency.setTargetAtTime(700 + 2600 * sn, t, 0.15);
  }

  // ---------------- one-shots ----------------
  _env(node, t0, a, peak, dur) {
    const g = node.gain;
    g.setValueAtTime(0.0001, t0);
    g.exponentialRampToValueAtTime(peak, t0 + a);
    g.exponentialRampToValueAtTime(0.0001, t0 + dur);
  }

  _noise(dur, filterType, f0, f1, peak, q = 1, out = null) {
    if (!this.ctx) return;
    const ctx = this.ctx, t = ctx.currentTime;
    const src = ctx.createBufferSource(); src.buffer = this.noiseBuf;
    src.playbackRate.value = 0.8 + Math.random() * 0.4;
    const filt = ctx.createBiquadFilter(); filt.type = filterType; filt.Q.value = q;
    filt.frequency.setValueAtTime(f0, t);
    filt.frequency.exponentialRampToValueAtTime(Math.max(f1, 20), t + dur);
    const g = ctx.createGain();
    this._env(g, t, 0.01, peak, dur);
    src.connect(filt).connect(g).connect(out || this.sfx);
    src.start(t); src.stop(t + dur + 0.05);
  }

  _blip(freq, dur, peak = 0.2, type = 'square', when = 0) {
    if (!this.ctx) return;
    const ctx = this.ctx, t = ctx.currentTime + when;
    const o = ctx.createOscillator(); o.type = type; o.frequency.value = freq;
    const g = ctx.createGain();
    this._env(g, t, 0.008, peak, dur);
    o.connect(g).connect(this.sfx);
    o.start(t); o.stop(t + dur + 0.05);
  }

  pad() {
    this._noise(0.5, 'bandpass', 500, 4200, 0.4, 1.2);
    this._blip(220, 0.25, 0.16, 'sawtooth');
    this._blip(440, 0.3, 0.12, 'square', 0.04);
  }

  jump() {
    this._noise(0.6, 'bandpass', 300, 2600, 0.35, 1.0);
    this._blip(140, 0.4, 0.2, 'sawtooth');
  }

  wall(power = 10) {
    const p = clamp(power / 30, 0.2, 1);
    this._noise(0.28, 'lowpass', 2400, 200, 0.5 * p);
    this._blip(70, 0.18, 0.3 * p, 'sine');
  }

  land(power = 15) {
    const p = clamp(power / 30, 0.2, 1);
    this._blip(95, 0.22, 0.4 * p, 'sine');
    this._noise(0.16, 'lowpass', 1200, 150, 0.3 * p);
  }

  fall() {
    this._noise(0.9, 'lowpass', 3000, 100, 0.35);
    this._blip(300, 0.8, 0.12, 'sawtooth');
  }
  scrape(power = 6) {
    const p = clamp(power / 18, 0.15, 1);
    this._noise(0.14, 'bandpass', 2400, 900, 0.16 * p, 2.5);
  }
  drift(intensity = 0.5) {
    // grav-skid: filtered noise burst, pitch tracks slide intensity
    const i = clamp(intensity, 0, 1);
    this._noise(0.22, 'bandpass', 1500 + 1800 * i, 500, 0.1 + 0.14 * i, 3.5);
  }
  nearMiss(pan = 0) {
    // whoosh pans to the side the rival passed on
    let out = this.sfx;
    if (this.ctx.createStereoPanner) {
      const p = this.ctx.createStereoPanner();
      p.pan.value = clamp(pan, -1, 1) * 0.8;
      p.connect(this.sfx);
      out = p;
    }
    this._noise(0.3, 'bandpass', 3200, 700, 0.3, 1.4, out);
    this._blip(980, 0.12, 0.14, 'square', 0.02);
  }

  // continuous wall grind; x 0..1, sn normalised speed
  setGrind(x, sn) {
    if (!this.ctx || !this.grindG) return;
    const t = this.ctx.currentTime;
    this.grindG.gain.setTargetAtTime(x * 0.13, t, 0.06);
    this._grindF.frequency.setTargetAtTime(900 + 2600 * sn, t, 0.1);
  }
  draftOut() {
    this._blip(520, 0.14, 0.16, 'sawtooth');
    this._blip(780, 0.2, 0.16, 'square', 0.07);
    this._noise(0.35, 'bandpass', 600, 3000, 0.2, 1.0);
  }
  rocket() {
    this._noise(0.7, 'bandpass', 400, 4200, 0.4, 1.1);
    this._blip(110, 0.5, 0.25, 'sawtooth');
    this._blip(220, 0.4, 0.18, 'square', 0.06);
  }
  posChange(up) {
    if (up) { this._blip(660, 0.1, 0.16, 'square'); this._blip(990, 0.14, 0.16, 'square', 0.08); }
    else { this._blip(440, 0.1, 0.14, 'square'); this._blip(330, 0.16, 0.14, 'square', 0.08); }
  }
  cleanLap() {
    [784, 988, 1175].forEach((f, i) => this._blip(f, 0.16, 0.16, 'triangle', i * 0.07));
  }
  silk() {
    this._blip(880, 0.1, 0.14, 'triangle');
    this._blip(1320, 0.16, 0.14, 'triangle', 0.07);
  }

  lap() { this._blip(660, 0.12, 0.2); this._blip(880, 0.16, 0.2, 'square', 0.1); }
  finalLap() { this._blip(660, 0.1, 0.22); this._blip(880, 0.1, 0.22, 'square', 0.09); this._blip(1320, 0.22, 0.24, 'square', 0.18); }
  count(n) { this._blip(n > 0 ? 440 : 880, n > 0 ? 0.16 : 0.5, 0.3, 'square'); }
  finish() {
    const seq = [523, 659, 784, 1046, 1318];
    seq.forEach((f, i) => this._blip(f, 0.3, 0.22, 'square', i * 0.09));
    this._noise(0.7, 'highpass', 2000, 6000, 0.15);
  }
  respawn() { this._blip(180, 0.3, 0.15, 'sawtooth'); this._noise(0.3, 'bandpass', 300, 1800, 0.2); }

  // ---------------- music ----------------
  // intensity 0..1.1: opens the lowpass, adds the arp lead over ~0.7
  setMusicIntensity(x) { this._mi = x; }

  startMusic() {
    if (!this.ctx || this._musicTimer) return;
    const bpm = 132, spb = 60 / bpm, step = spb / 2; // 8th notes
    let nextT = this.ctx.currentTime + 0.1;
    let bar = 0;
    const bassSeq = [0, 0, 12, 0, 7, 0, 10, 12]; // semitones over root, per 8th
    const roots = [45, 41, 48, 43]; // A2 F2 C3 G2 (midi)
    const midi = (m) => 440 * Math.pow(2, (m - 69) / 12);
    this._mi = this._mi == null ? 0.25 : this._mi;

    const sched = () => {
      const ctx = this.ctx;
      // filter opens with intensity every scheduler tick
      this.musicFilter.frequency.setTargetAtTime(500 + 7500 * clamp(this._mi, 0, 1.1), ctx.currentTime, 0.25);
      while (nextT < ctx.currentTime + 0.25) {
        const t = nextT;
        const r = roots[bar % 4];
        const inBar = Math.floor(((t - (nextT - bar * 8 * step)) / step)) % 8;
        // kick on quarters
        if (inBar % 2 === 0) this._kick(t);
        // hat on off-8ths
        if (inBar % 2 === 1) this._hat(t);
        // bass 8ths
        this._bass(t, midi(r - 12 + bassSeq[inBar]), step * 0.9);
        // pad chord at bar start
        if (inBar === 0) this._chord(t, midi(r), spb * 8);
        // arp lead once the race is hot
        if (this._mi > 0.7) {
          const arp = [12, 15, 19, 24, 19, 15][inBar];
          this._lead(t, midi(r + arp), step * 0.8);
        }
        nextT += step;
        if (inBar === 7) bar++;
      }
      this._musicTimer = setTimeout(sched, 60);
    };
    sched();
  }

  _lead(t, freq, dur) {
    const ctx = this.ctx;
    const o = ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.value = freq;
    const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 2600; f.Q.value = 2;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.05, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(f).connect(g).connect(this.musicBus);
    o.start(t); o.stop(t + dur + 0.05);
  }

  stopMusic() { clearTimeout(this._musicTimer); this._musicTimer = null; }

  _kick(t) {
    const ctx = this.ctx;
    const o = ctx.createOscillator(); o.type = 'sine';
    o.frequency.setValueAtTime(120, t);
    o.frequency.exponentialRampToValueAtTime(38, t + 0.11);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.9, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
    o.connect(g).connect(this.musicBus);
    o.start(t); o.stop(t + 0.2);
  }

  _hat(t) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource(); src.buffer = this.noiseBuf;
    const f = ctx.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = 7000;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.16, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.05);
    src.connect(f).connect(g).connect(this.musicBus);
    src.start(t); src.stop(t + 0.08);
  }

  _bass(t, freq, dur) {
    const ctx = this.ctx;
    const o = ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.value = freq;
    const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.Q.value = 6;
    f.frequency.setValueAtTime(900, t);
    f.frequency.exponentialRampToValueAtTime(220, t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.5, t + 0.015);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(f).connect(g).connect(this.musicBus);
    o.start(t); o.stop(t + dur + 0.05);
  }

  _chord(t, root, dur) {
    const ctx = this.ctx;
    [0, 3, 7, 12].forEach((iv, i) => {
      const o = ctx.createOscillator(); o.type = 'sawtooth';
      o.frequency.value = root * 2 * Math.pow(2, iv / 12);
      o.detune.value = (i - 1.5) * 6;
      const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 1600;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(0.055, t + dur * 0.25);
      g.gain.linearRampToValueAtTime(0.0001, t + dur);
      o.connect(f).connect(g).connect(this.musicBus);
      o.start(t); o.stop(t + dur + 0.1);
    });
  }
}