// All-synth WebAudio: engine, wind, SFX and a minimal 132bpm synthwave loop.
import { clamp } from './util.js';

const BASS16 = [0, null, 0, null, 0, null, 12, null, 0, null, 7, null, 10, null, 12, null];
const ARP = [12, 15, 19, 24, 19, 15, 12, 7];

export class AudioSys {
  constructor() {
    this.ctx = null;
    this.muted = false;
    this.musicOn = true;
    this.sfxOn = false;   // engine + FX stay silent until the viewer asks (E)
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

    this.sfx = ctx.createGain(); this.sfx.gain.value = this.sfxOn ? 0.85 : 0; this.sfx.connect(this.master);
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

  // ---------------- engine ----------------
  // one gate for everything non-music: engine, wind, grind and one-shots all
  // hang off the sfx bus, so E is a single switch for FX + engine
  setSfxOn(on) {
    this.sfxOn = on;
    if (this.sfx) this.sfx.gain.value = on ? 0.85 : 0;
    if (!on && this.ctx) {
      // The bus is already silent. Ramp continuous voices down as well so
      // unmuting cannot briefly replay a stale grind or engine level.
      const t = this.ctx.currentTime;
      if (this.grindG) this.grindG.gain.setTargetAtTime(0, t, 0.06);
      for (const e of this._engines.values()) {
        e.g.gain.setTargetAtTime(0, t, 0.1);
        e.ng.gain.setTargetAtTime(0, t, 0.15);
      }
    }
  }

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

  updateEngine(ship, dt, focus) {
    const e = this._engines.get(ship.id);
    // A muted bus still has live nodes, but scheduling their automation every
    // frame only burns CPU while nothing audible can change.
    if (!e || !this.ctx || !this.sfxOn) return;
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
  // continuous wall grind; x 0..1, sn normalised speed
  setGrind(x, sn) {
    if (!this.ctx || !this.grindG || !this.sfxOn) return;
    const t = this.ctx.currentTime;
    this.grindG.gain.setTargetAtTime(x * 0.13, t, 0.06);
    this._grindF.frequency.setTargetAtTime(900 + 2600 * sn, t, 0.1);
  }
  respawn() { this._blip(180, 0.3, 0.15, 'sawtooth'); this._noise(0.3, 'bandpass', 300, 1800, 0.2); }

  // ---------------- music ----------------
  // intensity 0..1.1: speed/boost lift, riding on top of the phase energy
  setMusicIntensity(x) { this._mi = x; }

  // The endless run's soundtrack: an autonomous phase cycle — ambient murk,
  // build, peak, cool, repeat — with a fresh progression per peak and random
  // phase lengths, so an hour of driving never settles into one loop. Speed
  // and boost ride on top as a lift within whatever phase is running.
  startMusic() {
    if (!this.ctx || this._musicTimer) return;
    const bpm = 132, spb = 60 / bpm, step = spb / 4; // 16th notes
    let nextT = this.ctx.currentTime + 0.1;
    let steps = 0;
    const midi = (m) => 440 * Math.pow(2, (m - 69) / 12);
    this._mi = this._mi == null ? 0.25 : this._mi;

    const PROGS = [
      [45, 41, 48, 43],  // A F C G
      [45, 52, 48, 43],  // A E C G
      [42, 45, 50, 47],  // F# A D B
      [40, 43, 45, 50],  // E G A D
    ];
    const PH = {
      ambient: { e: 0.12, dur: [55, 105], next: 'build' },
      build:   { e: 0.5,  dur: [14, 22],  next: 'peak' },
      peak:    { e: 1.0,  dur: [60, 110], next: 'cool' },
      cool:    { e: 0.2,  dur: [10, 18],  next: 'ambient' },
    };
    let prog = PROGS[Math.floor(Math.random() * PROGS.length)];
    let phase = 'ambient';
    let phaseStart = this.ctx.currentTime - 20; // open mid-ambient
    let phaseDur = 40;
    let riserAt = 0;
    const setPhase = (p, now) => {
      phase = p;
      phaseStart = now;
      phaseDur = PH[p].dur[0] + Math.random() * (PH[p].dur[1] - PH[p].dur[0]);
      if (p === 'build' || p === 'peak') prog = PROGS[Math.floor(Math.random() * PROGS.length)];
      riserAt = p === 'build' ? now + phaseDur - 6 : 0;
      if (p === 'cool') this._riser(now, 8, -1);
    };

    const sched = () => {
      const ctx = this.ctx;
      const now = ctx.currentTime;
      if (now - phaseStart > phaseDur) {
        let nx = PH[phase].next;
        if (phase === 'ambient' && Math.random() < 0.2) nx = 'peak'; // skip the build sometimes
        setPhase(nx, now);
      }
      const eff = clamp(PH[phase].e + (this._mi || 0) * 0.35, 0, 1.15);
      if (riserAt && now > riserAt) { this._riser(riserAt, 6, 1); riserAt = 0; }
      this.musicFilter.frequency.setTargetAtTime(420 + 8200 * clamp(eff, 0, 1.1), now, 0.25);
      while (nextT < now + 0.25) {
        const t = nextT;
        const s16 = steps % 16;
        const bar = Math.floor(steps / 16);
        const r = prog[bar % 4];
        // pad: the constant bed, brighter and fuller as energy rises
        if (s16 === 0) this._chord(t, midi(r + 12), spb * 4, eff);
        // kick: heartbeat under the murk, four-on-the-floor from build up
        if (eff > 0.5 ? s16 % 4 === 0 : (s16 % 8 === 0 && eff > 0.22)) this._kick(t, eff > 0.5 ? 1 : 0.5);
        if (eff > 0.75 && (s16 === 4 || s16 === 12)) this._clap(t);
        // hats: offbeat 8ths at peak, 16th ticks when fully hot
        if (eff > 0.5 && s16 % 4 === 2) this._hat(t, 1);
        if (eff > 0.9 && s16 % 2 === 1) this._hat(t, 0.35);
        // bass: rolling 16ths at peak, long sub under the ambient murk
        if (eff > 0.5) {
          const n = BASS16[s16];
          if (n != null) this._bass(t, midi(r - 12 + n), step * 1.8);
        } else if (s16 === 0) {
          this._sub(t, midi(r - 12), spb * 3.6);
        } else if (eff > 0.3 && s16 % 8 === 0) {
          this._bass(t, midi(r - 12), step * 3);
        }
        // lead: 16th arp at peak, sparse bells in the murk
        if (eff > 0.7) {
          this._lead(t, midi(r + 24 + ARP[s16 % 8] + (bar % 2) * 12), step * 1.6);
        } else if (s16 === 0 || s16 === 6 || s16 === 11) {
          if (Math.random() < 0.6) this._bell(t, midi(r + 24 + [0, 3, 7, 10][Math.floor(Math.random() * 4)]), 1.1);
        }
        nextT += step;
        steps++;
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

  _kick(t, g = 1) {
    const ctx = this.ctx;
    const o = ctx.createOscillator(); o.type = 'sine';
    o.frequency.setValueAtTime(120, t);
    o.frequency.exponentialRampToValueAtTime(38, t + 0.11);
    const gn = ctx.createGain();
    gn.gain.setValueAtTime(0.9 * g, t);
    gn.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
    o.connect(gn).connect(this.musicBus);
    o.start(t); o.stop(t + 0.2);
  }

  _hat(t, g = 1) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource(); src.buffer = this.noiseBuf;
    const f = ctx.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = 7000;
    const gn = ctx.createGain();
    gn.gain.setValueAtTime(0.16 * g, t);
    gn.gain.exponentialRampToValueAtTime(0.001, t + 0.05);
    src.connect(f).connect(gn).connect(this.musicBus);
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

  _chord(t, root, dur, eff = 0.5) {
    const ctx = this.ctx;
    const e = clamp(eff, 0, 1.1);
    [0, 3, 7, 12].forEach((iv, i) => {
      const o = ctx.createOscillator(); o.type = 'sawtooth';
      o.frequency.value = root * 2 * Math.pow(2, iv / 12);
      o.detune.value = (i - 1.5) * 6;
      const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 900 + 2600 * e;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(0.03 + 0.045 * e, t + dur * 0.25);
      g.gain.linearRampToValueAtTime(0.0001, t + dur);
      o.connect(f).connect(g).connect(this.musicBus);
      o.start(t); o.stop(t + dur + 0.1);
    });
  }

  // long sine sub under the ambient murk
  _sub(t, freq, dur) {
    const ctx = this.ctx;
    const o = ctx.createOscillator(); o.type = 'sine'; o.frequency.value = freq;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.3, t + dur * 0.3);
    g.gain.linearRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(this.musicBus);
    o.start(t); o.stop(t + dur + 0.05);
  }

  // sparse bell pluck for the ambient phases
  _bell(t, freq, dur) {
    const ctx = this.ctx;
    const o = ctx.createOscillator(); o.type = 'triangle'; o.frequency.value = freq;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.06, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(g).connect(this.musicBus);
    o.start(t); o.stop(t + dur + 0.05);
  }

  _clap(t) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource(); src.buffer = this.noiseBuf;
    const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = 1900; f.Q.value = 1.2;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.22, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.14);
    src.connect(f).connect(g).connect(this.musicBus);
    src.start(t); src.stop(t + 0.2);
  }

  // noise sweep: up into a build (dir 1), down out of a peak (dir -1)
  _riser(t, dur, dir) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource(); src.buffer = this.noiseBuf; src.loop = true;
    const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.Q.value = 1.4;
    f.frequency.setValueAtTime(dir > 0 ? 300 : 6000, t);
    f.frequency.exponentialRampToValueAtTime(dir > 0 ? 7000 : 300, t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.12, t + dur * 0.8);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    src.connect(f).connect(g).connect(this.musicBus);
    src.start(t); src.stop(t + dur + 0.1);
  }
}