import { clamp, wrapAngle } from './util.js';

// The self-play brain: pure pursuit on the streaming track, aiming for boost
// pads' lanes, with the streaming speed profile as its throttle/brake target.
// Occasional organic mistakes keep the run human.
export class AIController {
  constructor(track, seed = 1) {
    this.tr = track;
    this.seed = seed;
    this.mistake = 0;     // seconds of organic error remaining
    this.mistakeKind = 0; // 0 lock-up, 1 loose steer
  }

  bias(s) {
    const p = this.seed * 7.13;
    return (Math.sin(s * 0.013 + p) * 0.6 + Math.sin(s * 0.0317 + p * 2.3) * 0.4) * 0.5;
  }

  update(ship, dt) {
    const tr = this.tr;
    const vh = Math.max(ship.vf, 0);
    const look = clamp(14 + vh * 0.38, 24, 88);

    // organic error: lock up or get loose now and then
    if (this.mistake > 0) this.mistake -= dt;
    else if (Math.random() < (1 - (ship.aiSkill || 1)) * dt * 0.45) {
      this.mistake = 0.5 + Math.random() * 0.6;
      this.mistakeKind = Math.random() < 0.5 ? 0 : 1;
    }

    let targetT = tr.lineT(ship.s + look);

    // aim for the next boost pad's lane when it's in range: boost is earned
    // by aiming, and the AI lines up for it too
    for (const p of tr.pads) {
      const ds = tr.deltaS(ship.s, (p.s0 + p.s1) / 2);
      if (ds > 12 && ds < 85) {
        const c = (p.t0 + p.t1) / 2;
        // Blend toward the pad lane instead of adding a fixed 3.5 m nudge;
        // the old cap made distant lane changes barely visible to pursuit.
        targetT += (c - targetT) * 0.72;
        break;
      }
    }

    // --- wall hygiene: the target itself must stay on the ribbon, not just
    // correct after the ship has already drifted into a wall.
    if (ship.grounded) {
      const wlim = tr.widthAt(ship.s + look) / 2 - 2.2;
      targetT = clamp(targetT, -wlim, wlim);
    }

    // --- steer (pure pursuit) ---
    const dtA = targetT - ship.t;
    const desiredYaw = Math.atan2(dtA, look);
    const yawErr = wrapAngle(desiredYaw - ship.yaw);
    const skillNoise = this.bias(ship.s) * (1 - (ship.aiSkill || 1)) * 2.2;
    let steer = clamp(-yawErr * 2.1 + ship.vt * 0.012 + skillNoise, -1, 1);
    if (this.mistake > 0 && this.mistakeKind === 1) steer = clamp(steer + this.bias(ship.s * 1.7 + 9) * 2.5, -1, 1);

    // --- speed target: the streaming track answers speedAt()/curvAt() ---
    const vt = tr.speedAt(ship.s);
    const cv = Math.abs(tr.curvAt(ship.s));
    let throttle = 0.85, brake = 0;
    if (ship.vf < vt + 2) throttle = 1;
    else if (ship.vf > vt + 4) { brake = Math.max(brake, 1); throttle = 0.05; }
    else if (ship.vf > vt + 1) { brake = Math.max(brake, 0.4); throttle = 0.4; }
    if (this.mistake > 0 && this.mistakeKind === 0) { brake = Math.max(brake, 0.8); throttle *= 0.4; }

    // --- boost on straights ---
    const boost = ship.boost > 0.55 && cv < 0.0035 && vh > ship.cls.vmax * 0.7;

    return { steer, throttle, brake, boost };
  }
}