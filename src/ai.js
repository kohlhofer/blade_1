import { clamp, wrapAngle } from './util.js';


export class AIController {
  constructor(track, seed = 1) {
    this.tr = track;
    this.seed = seed;
    this.rbMult = 1; // rubber-band multiplier, set by main
    this.paceMult = 1; // per-pilot personality, set by main
    this.tactic = 'pace'; // pace | block | late
    this.brakeLag = 0;    // late brakers hold the brake a few m/s longer
    this.mistake = 0;     // seconds of organic error remaining
    this.mistakeKind = 0; // 0 lock-up, 1 loose steer
  }

  bias(s) {
    const p = this.seed * 7.13;
    return (Math.sin(s * 0.013 + p) * 0.6 + Math.sin(s * 0.0317 + p * 2.3) * 0.4) * 0.5;
  }

  // profile: speed profile Float32Array; others: array of ships; playerShip: Ship|null
  update(ship, dt, profile, others, playerShip) {
    const tr = this.tr, L = tr.length;
    const vh = Math.max(ship.vf, 0);
    const look = clamp(16 + vh * 0.55, 26, 115);

    // organic error: weaker pilots lock up or get loose now and then
    if (this.mistake > 0) this.mistake -= dt;
    else if (Math.random() < (1 - (ship.aiSkill || 1)) * dt * 0.45) {
      this.mistake = 0.5 + Math.random() * 0.6;
      this.mistakeKind = Math.random() < 0.5 ? 0 : 1;
    }

    let targetT = tr.lineT(ship.s + look);

    // blockers defend the line against whoever is breathing on their tail
    if (this.tactic === 'block' && playerShip && !playerShip.finished && !playerShip.falling) {
      const dp = tr.deltaS(ship.s, playerShip.s); // >0 player ahead
      if (dp < 0 && dp > -26 && Math.abs(playerShip.t - ship.t) < 2.6 && Math.abs(playerShip.y - ship.y) < 2.4) {
        targetT += clamp(playerShip.t - ship.t, -2.6, 2.6) * 0.85;
      }
    }

    // aim for the next boost pad's lane when it's in range: boost is earned
    // by aiming, and the AI lines up for it too
    for (const p of tr.pads) {
      const ds = tr.deltaS(ship.s, (p.s0 + p.s1) / 2);
      if (ds > 12 && ds < 85) {
        const c = (p.t0 + p.t1) / 2;
        targetT += clamp(c - targetT, -3.5, 3.5);
        break;
      }
    }

    // --- avoid other ships ---
    let brakeOverride = 0;
    for (const o of others) {
      if (o === ship || o.finished) continue;
      const ds = tr.deltaS(ship.s, o.s);
      if (ds > 0 && ds < 26 && Math.abs(o.t - ship.t) < 2.5 && Math.abs(o.y - ship.y) < 2.6) {
        const side = ship.t >= o.t ? 1 : -1;
        targetT += side * 3.2;
        const lim = ship.frame.width / 2 - 1.4;
        targetT = clamp(targetT, -lim, lim);
        if (ds < 10 && ship.vf > o.vf) brakeOverride = Math.max(brakeOverride, 0.6);
      }
    }

    // --- wall hygiene: pull the target line off the edge before it bites,
    // so a wide entry scrubs in the middle instead of riding the wall
    if (ship.grounded) {
      const wlim = ship.frame.width / 2 - 2.2;
      if (Math.abs(ship.t) > wlim) targetT = clamp(targetT, -wlim, wlim);
    }

    // --- steer (pure pursuit) ---
    const dtA = targetT - ship.t;
    const desiredYaw = Math.atan2(dtA, look);
    const yawErr = wrapAngle(desiredYaw - ship.yaw);
    const skillNoise = this.bias(ship.s) * (1 - (ship.aiSkill || 1)) * 2.2;
    let steer = clamp(-yawErr * 2.1 + ship.vt * 0.012 + skillNoise, -1, 1);
    if (this.mistake > 0 && this.mistakeKind === 1) steer = clamp(steer + this.bias(ship.s * 1.7 + 9) * 2.5, -1, 1);

    // --- speed target ---
    // race mode: precomputed profile array indexed by sample; endless mode:
    // the streaming track answers speedAt()/curvAt() directly (no profile)
    let vt, cv;
    if (profile) {
      const n = tr.count;
      const i = Math.floor((((ship.s % L) + L) % L) / tr.ds) % n;
      vt = profile[i] * this.rbMult * this.paceMult;
      cv = Math.abs(tr.curv[i]);
    } else {
      vt = tr.speedAt(ship.s) * this.rbMult * this.paceMult;
      cv = Math.abs(tr.curvAt(ship.s));
    }
    let throttle = 0.85, brake = brakeOverride;
    const lag = this.brakeLag;
    if (ship.vf < vt + 2) throttle = 1;
    else if (ship.vf > vt + 4 + lag) { brake = Math.max(brake, 1); throttle = 0.05; }
    else if (ship.vf > vt + 1) { brake = Math.max(brake, 0.4); throttle = 0.4; }
    if (this.mistake > 0 && this.mistakeKind === 0) { brake = Math.max(brake, 0.8); throttle *= 0.4; }

    // --- boost on straights; aces also fire it straight out of a tow ---
    let boost = false;
    if (ship.boost > 0.55 && cv < 0.0035 && vh > ship.cls.vmax * 0.7) boost = true;
    else if ((ship.aiSkill || 0) >= 0.95 && ship.draft > 0.5 && cv < 0.004) boost = true;

    return { steer, throttle, brake, boost };
  }
}