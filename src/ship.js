import * as THREE from 'three';
import { clamp, wrapAngle } from './util.js';

// Ship classes: stat trade-offs
export const SHIP_CLASSES = [
  { id: 'velocita', name: 'VELOCITÀ', blurb: 'Balanced anti-grav racer', vmax: 168, accel: 62, steer: 1.0, grip: 1.0 },
  { id: 'freccia', name: 'FRECCIA', blurb: 'Top speed, lazy turn-in', vmax: 187, accel: 55, steer: 0.9, grip: 0.92 },
  { id: 'punta', name: 'PUNTA', blurb: 'Knife-edge grip and agility', vmax: 160, accel: 67, steer: 1.16, grip: 1.3 },
];

const G = 22;          // gravity (game-tuned, floaty jumps)
const ATTRACT_H = 9;   // track attraction range (m)
const ATTRACT_A = 40;  // max attraction accel

let _uid = 0;

export class Ship {
  constructor(track, cls, opts = {}) {
    this.track = track;
    this.cls = cls;
    this.name = opts.name || 'SHIP';
    this.color = opts.color != null ? opts.color : 0x00eaff;
    this.isPlayer = !!opts.isPlayer;
    this.id = _uid++;

    this.s = 0; this.t = 0; this.y = 0;
    this.yaw = 0;
    this.vf = 0; this.vt = 0; this.vy = 0;

    this.lap = 0;            // 0 = before first crossing, 1.. = on lap n
    this.crossedStart = false;
    this.lastCrossS = 0;
    this.lapStartT = 0;
    this.finished = false;
    this.finishTime = null;
    this.lapTimes = [];
    this.bestLap = null;
    this.progress = 0;       // meters, for standings

    this.boost = 0.5;        // 0..1 meter
    this.boostActive = false;
    this.boostTimer = 0;     // pad boost time left
    this.padCd = 0;

    this.falling = false; this.fallT = 0;
    this.grounded = true;
    this.stuckT = 0; this.wrongT = 0;
    this.invulnT = 0;

    this.visRoll = 0; this.visPitch = 0; // visual-only tilt (damped)
    this.airT = 0;
    this.brakeGlow = 0;    // 0..1 brake-light flare (visual + readability)
    this.gripPenT = 0;     // grip loss timer after a heavy impact

    // feel / reward state
    this.draft = 0;          // 0..1 slipstream behind a rival
    this.drift = 0;          // 0..1 current slide intensity
    this.driftT = 0;         // seconds of sliding this race
    this.raceT = 0;          // set by main each frame
    this.splits = [];        // checkpoint times of current lap
    this._cpNext = 0;
    this._lapSplitsDone = null; // checkpoint times of the lap just finished
    this.bestSplits = null;  // checkpoint times of best lap
    this.lapDirty = false;   // wall/fall since last lap line
    this.cleanLaps = 0;
    this.stats = { top: 0, pads: 0, nearMiss: 0, air: 0, wallHits: 0, falls: 0, drifts: 0 };

    this._frame = {};
    this._worldPos = new THREE.Vector3();
    this._worldQuat = new THREE.Quaternion();
    this._up = new THREE.Vector3();
    this._qYaw = new THREE.Quaternion();
    this.reset(opts.gridS || 0, opts.gridT || 0);
  }

  reset(s, t) {
    this.s = ((s % this.track.length) + this.track.length) % this.track.length;
    this.t = t; this.y = 0.0;
    this.yaw = 0;
    this.vf = 0; this.vt = 0; this.vy = 0;
    this.lap = 0; this.crossedStart = false; this.lastCrossS = this.s;
    this.lapStartT = 0;
    this.finished = false; this.finishTime = null;
    this.lapTimes = []; this.bestLap = null;
    this.boost = 0.5; this.boostActive = false; this.boostTimer = 0; this.padCd = 0;
    this.falling = false; this.fallT = 0;
    this.stuckT = 0; this.wrongT = 0; this.invulnT = 0;
    this.visRoll = 0; this.visPitch = 0; this.airT = 0;
    this.brakeGlow = 0; this.gripPenT = 0;
    this.draft = 0; this.drift = 0; this.driftT = 0;
    this.splits = []; this._cpNext = 0; this.bestSplits = null;
    this._lapSplitsDone = null; this.lapDirty = false; this.cleanLaps = 0;
    this.stats = { top: 0, pads: 0, nearMiss: 0, air: 0, wallHits: 0, falls: 0, drifts: 0 };
    this.progress = this.s - this.track.length;
    this._updateWorld();
  }

  respawn() {
    this.t = 0; this.y = 1.0; this.vy = 0; this.yaw = 0;
    this.vf = clamp(Math.max(this.vf, 40), 40, 85);
    this.vt = 0;
    this.falling = false; this.stuckT = 0; this.wrongT = 0;
    if (this._armed) this._armed.clear();
    this.invulnT = 1.4;
    this._updateWorld();
  }

  // ctrl: {steer, throttle, brake, boost}; returns array of events
  update(dt, ctrl, events) {
    const tr = this.track;
    const L = tr.length;

    const fp = tr.frameAt(this.s, this._fp || (this._fp = {}));

    if (this.finished) ctrl = { steer: 0, throttle: 0.3, brake: 0, boost: false };

    if (this.falling) {
      this.fallT -= dt;
      this.s = ((this.s + this.vf * dt * 0.5) % L + L) % L;
      this.vy -= 40 * dt;
      this.y += this.vy * dt;
      if (this.fallT <= 0) { this.respawn(); events.push({ type: 'respawn', ship: this }); }
      this._updateWorld();
      return events;
    }

    // --- boost button ---
    this.boostActive = !!ctrl.boost && this.boost > 0.02;
    if (this.boostActive) this.boost = Math.max(0, this.boost - 0.4 * dt);

    // --- steering ---
    // NB: the track frame's X axis ("right") is up x tan, which is the
    // ship's LEFT; steer is therefore applied negated so +steer turns right.
    const vh = Math.hypot(this.vf, this.vt);
    const sn = vh / this.cls.vmax;
    const speedFac = 0.32 + 0.68 / (1 + sn * sn * 3.2);
    const rate = this.cls.steer * 2.1 * speedFac * (this.grounded ? 1 : 0.42);
    this.yaw -= ctrl.steer * rate * dt;

    // --- thrust along heading (draft tightens the tow and cuts drag) ---
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
    let acc = this.cls.accel * ctrl.throttle * (1 + 0.18 * this.draft);
    if (this.boostActive) acc *= 1.62;
    if (this.boostTimer > 0) acc *= 1.3;
    this.vf += acc * cy * dt;
    this.vt += acc * sy * dt;

    // --- brake ---
    if (ctrl.brake > 0 && vh > 0.5) {
      const dec = Math.min(vh, 27 * ctrl.brake * dt);
      const k = (vh - dec) / vh;
      this.vf *= k; this.vt *= k;
    }

    // --- drag (quadratic + linear; slipstream slips through the air) ---
    const drag = (0.05 * vh + 0.0021 * vh * vh) * (1 - 0.24 * this.draft);
    if (vh > 0.01) {
      const k = Math.max(0, 1 - (drag * dt) / vh);
      this.vf *= k; this.vt *= k;
    }

    // --- frame, gravity in track axes ---
    const fr = tr.frameAt(this.s, this._frame);
    const gU = -G * fr.up.y, gT = -G * fr.tan.y, gR = -G * fr.right.y;
    this.vf += gT * dt;
    this.vt += gR * dt;
    this.vy += gU * dt;

    // --- track attraction (anti-grav pods; holds loops) ---
    // the pods release the instant a kicker launches the ship (or it climbs
    // hard), or they eat the jump over the solid approach strip
    if (this.y < ATTRACT_H && fr.solid && (this._kickT || 0) <= 0 && this.vy < 4) {
      this.vy -= ATTRACT_A * (1 - this.y / ATTRACT_H) * dt;
    }

    this.grounded = this.y < 0.35 && fr.solid;

    if (this.grounded) {
      // camber hold: grip resists sliding down the bank, scaled by speed
      this.vt += -gR * 0.88 * clamp(0.25 + this.vf / 45, 0, 1.1) * dt;
      // --- grip governor: the pods + bank + tyre budget hold a finite
      // curvature at speed, so each corner has a grip ceiling
      // sqrt(avail / |curv|). Brake early to arrive under it for free; enter
      // over it and the craft scrubs and slides out instead. The ship's grip
      // stat sets the ceiling — PUNTA out-corners everything.
      const demand = Math.abs(this.vf * this.vf * fr.curv);
      if (demand > 1) {
        const sd = Math.sign(fr.curv);
        // heavy impacts rattle the pods: grip ceiling drops for a moment
        const avail = (G * Math.sin(Math.abs(fr.bank)) + this.cls.grip * 21) * (this.gripPenT > 0 ? 0.72 : 1);
        // steering into the corner loads the hull into the arc: real ceiling
        // bonus for piloting, zero for hands-off
        const steerInto = clamp(-this.yaw * fr.curv * 300, 0, 1);
        // no steer input: pods can't vector thrust, ceiling drops hard
        const active = Math.abs(ctrl.steer) > 0.1 ? 1 : 0.85;
        const cap = Math.sqrt(avail / demand) * Math.abs(this.vf) * (1 + 0.2 * steerInto) * active;
        if (this.vf > cap) {
          const over = this.vf - cap;
          this.vf -= over * 2.5 * dt;
          this.vt -= sd * over * 0.8 * dt;
          // grip spent on scrub can't damp slip either: the hull wanders
          this._scrub = 0.25;
        }
      }
      this._scrub = Math.max(0, (this._scrub || 0) - dt);
      // slip-angle grip (bicycle style): damp velocity perpendicular to heading
      const vLong = this.vf * cy + this.vt * sy;
      const vLat = -this.vf * sy + this.vt * cy;
      const gripFade = 1 - 0.55 * clamp((Math.abs(this.yaw) - 0.42) / 0.85, 0, 1) * clamp(vh / 110, 0, 1);
      const dampRate = this.cls.grip * 7.6 * gripFade * (this._scrub > 0 ? 0.35 : 1) * (this.gripPenT > 0 ? 0.8 : 1);
      const nLat = vLat * Math.exp(-dampRate * dt);
      this.vf = vLong * cy - nLat * sy;
      this.vt = vLong * sy + nLat * cy;
      this.airT = 0;
      // --- drift: sliding at speed charges the boost meter (the skill loop) ---
      const slide = Math.abs(vLat);
      const dTarget = vh > 35 ? clamp((slide - 9) / 26, 0, 1) : 0;
      this.drift += (dTarget - this.drift) * clamp(dt * 6, 0, 1);
      if (this.drift > 0.05) {
        this.boost = Math.min(1, this.boost + 0.22 * this.drift * dt);
        this.driftT += dt;
      }
      if (this.drift > 0.3) this.stats.drifts += dt;
    } else {
      // air: barely any grip, slight yaw authority already applied
      const vLong = this.vf * cy + this.vt * sy;
      const vLat = -this.vf * sy + this.vt * cy;
      const nLat = vLat * Math.exp(-1.1 * dt);
      this.vf = vLong * cy - nLat * sy;
      this.vt = vLong * sy + nLat * cy;
      this.airT += dt;
      this.stats.air += dt;
      this.drift = 0;
    }

    // --- straight-line assist: with no steer input the hull eases back onto
    // the track axis, so a released correction doesn't run away forever ---
    if (this.grounded && Math.abs(ctrl.steer) < 0.15 && this.vf > 20) {
      this.yaw *= Math.exp(-1.1 * dt);
    }

    // --- integrate ---
    const sBefore = this.s;
    this.s += this.vf * dt;
    this.t += this.vt * dt;
    this.y += this.vy * dt;
    if (vh > this.stats.top) this.stats.top = vh;

    // --- lap line crossing ---
    if (this.s >= L) {
      const dist = this.s - this.lastCrossS;
      this.s -= L;
      if (this.vf > 2) {
        if (!this.crossedStart) {
          this.crossedStart = true; this.lastCrossS = 0.5; this.lap = 1;
          events.push({ type: 'cross', ship: this, n: 1, first: true });
        } else if (dist > L * 0.68) {
          this.lap++; this.lastCrossS = 0.5;
          this._lapSplitsDone = this.splits.slice();
          this.splits = []; this._cpNext = 0;
          events.push({ type: 'cross', ship: this, n: this.lap });
        }
      }
    } else if (this.s < 0) {
      this.s += L;
      this.lastCrossS = L - 0.5; // prevent cheap re-crossing
    }

    // --- checkpoint splits (drive the live delta timer) ---
    const dS = tr.deltaS(sBefore, this.s);
    if (!this.falling && dS > 0 && dS < 80) {
      const cps = tr.checkpoints;
      while (this._cpNext < cps.length) {
        const rel = tr.deltaS(sBefore, cps[this._cpNext]);
        if (rel > 0 && rel <= dS) {
          const splitT = this.raceT - this.lapStartT;
          this.splits.push(splitT);
          this._cpNext++;
          events.push({ type: 'cp', ship: this, i: this._cpNext - 1, t: splitT });
        } else break;
      }
    }

    // --- ground / gap ---
    if (this.y <= 0) {
      if (fr.solid) {
        if (this.vy < -9) events.push({ type: 'land', ship: this, power: -this.vy });
        this.y = 0; this.vy = 0;
      } else if (this.y < -0.8) {
        // a fall costs the meter as well as the clock: gaps are punished
        this.falling = true; this.fallT = 2.0;
        this.vy = Math.min(this.vy, -4);
        this.boost = Math.max(0, this.boost - 0.2);
        this.stats.falls++;
        events.push({ type: 'fall', ship: this });
      }
    }

    // --- walls ---
    let wallContact = false;
    if (fr.solid && this.y < 1.7) {
      const lim = fr.width / 2 - 1.2;
      if (Math.abs(this.t) > lim) {
        wallContact = true;
        const side = Math.sign(this.t);
        this.t = side * lim;
        const impact = Math.abs(this.vt);
        this.vt = -this.vt * 0.25;
        this.vf *= 0.92; // wall rides cost real speed
        if (impact > 4.5) {
          this.stats.wallHits++;
          events.push({ type: 'wall', ship: this, power: impact, side });
        } else if (impact > 1.2) {
          events.push({ type: 'scrape', ship: this, power: impact, side });
        }
      }
    }
    // grinding along a wall bleeds speed continuously
    if (wallContact) this.vf *= 1 - 2.2 * dt;
    // anti-pinhole: grinding along a wall at low speed auto-releases
    this.wallT = wallContact ? this.wallT + dt : 0;
    if (this.wallT > 2.2 && Math.abs(this.vf) < 30) {
      this.respawn();
      events.push({ type: 'respawn', ship: this });
    }

    // --- boost pads ---
    this.padCd -= dt; this.boostTimer -= dt; this.invulnT -= dt;
    if (this.padCd <= 0 && this.y < 1.3 && tr.inPad(this.s, this.t)) {
      this.vf = Math.min(this.vf + 40, this.cls.vmax + 48);
      this.boostTimer = 1.5;
      this.boost = Math.min(1, this.boost + 0.34);
      this.padCd = 0.6;
      this.stats.pads++;
      events.push({ type: 'pad', ship: this });
    }

    // --- stuck / wrong way ---
    if (this.grounded && Math.abs(this.vf) < 1.6 && Math.abs(this.vt) < 1.6 && ctrl.throttle > 0.15) {
      this.stuckT += dt;
      if (this.stuckT > 2.2) { this.respawn(); events.push({ type: 'respawn', ship: this }); }
    } else this.stuckT = 0;
    if (this.vf < -6) this.wrongT += dt; else this.wrongT = Math.max(0, this.wrongT - dt * 2.5);

    // --- leaving the ground (ramp lip / crest): keep world momentum ---
    this._kickT = Math.max(0, (this._kickT || 0) - dt);
    if (this._wasG && !this.grounded && !this.falling && this._kickT <= 0) {
      const upy = Math.max(fr.up.y, 0.5);
      this.vy = clamp((this._lastWorldVy - fr.tan.y * this.vf) / upy, -5, 32);
    }
    // --- kicker: explicit launch impulse at jump lips ---
    // Arming is per-kicker (a Set): with several lips alive on an endless
    // track, a shared flag let one lip's zone arm the next lip's launch in
    // the same frame and re-fire every frame until the ship cleared it.
    if (tr.kickers) {
      for (const k of tr.kickers) {
        const s = this.s, L2 = tr.length;
        const rel = ((s - k.s0) % L2 + L2) % L2;
        const len = ((k.s1 - k.s0) % L2 + L2) % L2;
        if (rel < len && (this.grounded || this.y < 1.2)) {
          if (!this._armed) this._armed = new Set();
          this._armed.add(k);
        } else if (this._armed && this._armed.has(k) && rel >= len && !this.falling && this.vf > 30) {
          // floor on the launch speed: a slow approach still gets a fair arc
          // instead of sailing into the gap
          const v0 = Math.max(this.vf, 95);
          this.vy = Math.min(k.k * v0 * clamp(this.vf / 120, 0.7, 1.15), 13);
          this._armed.delete(k);
          this._kickT = 0.4;
          this.grounded = false;
          events.push({ type: 'jump', ship: this });
        }
      }
    }
    this._wasG = this.grounded;
    // remember world-vertical velocity for the next transition
    this._lastWorldVy = fp.tan.y * this.vf + fp.up.y * this.vy;

    // --- brake light + grip penalty decay ---
    this.brakeGlow += ((ctrl.brake > 0.1 ? 1 : 0) - this.brakeGlow) * clamp(dt * 14, 0, 1);
    this.gripPenT = Math.max(0, this.gripPenT - dt);

    // --- visual tilt targets ---
    const vLong = this.vf * cy - this.vt * sy;
    const vLat = this.vf * sy + this.vt * cy;
    // lean INTO the turn: a right turn (yaw < 0) must roll the right side down
    const rollT = clamp(-vLat * 0.011, -0.5, 0.5);
    const pitchT = clamp((acc - 26 * ctrl.brake) * 0.0035, -0.15, 0.1) +
      (!this.grounded ? clamp(this.vy * 0.008, -0.1, 0.18) : 0);
    const k = 1 - Math.exp(-6 * dt);
    this.visRoll += (rollT - this.visRoll) * k;
    this.visPitch += (pitchT - this.visPitch) * k;

    // progress for standings
    this.progress = (this.lap - 1) * L + this.s;

    this._updateWorld();
    return events;
  }

  _updateWorld() {
    const tr = this.track;
    const fr = tr.frameAt(this.s, this._frame);
    this._worldPos.copy(fr.pos).addScaledVector(fr.right, this.t).addScaledVector(fr.up, this.y);
    this._up.copy(fr.up);
    this._worldQuat.copy(fr.quat);
    // yaw about the TRACK up (world Y would mis-steer on banks and loops)
    this._qYaw.setFromAxisAngle(fr.up, this.yaw);
    this._worldQuat.multiply(this._qYaw);
  }

  get worldPos() { return this._worldPos; }
  get worldQuat() { return this._worldQuat; }
  get frame() { return this._frame; }
  get speedKmh() { return Math.hypot(this.vf, this.vt) * 3.6; }
  get speedNorm() { return clamp(Math.hypot(this.vf, this.vt) / this.cls.vmax, 0, 1.15); }
}