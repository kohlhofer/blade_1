// Endless streaming track: a turtle-driven centreline that grows forever
// through the city. Sample arrays mirror track.js's layout (pos/tan/up/right/
// quat/width/bank/curv/warn/solid) so Ship and AIController run unmodified;
// the track is open (length is a sentinel) and windowed in memory: samples
// behind the ship are trimmed, everything ahead is generated on demand.
//
// Generation is a heading/curvature turtle with a feature machine (straights,
// sweeps, esses, switchbacks, kinks) shaped per district, plus a grade wave for
// crests and dips. Curvature is eased at a rate limit so transitions read as
// real racing-line geometry.
//
// The route can never cross itself: heading is hard-clamped to a cone around
// a slowly drifting base axis, so the along-axis coordinate strictly advances
// at every station — two stretches of the centreline can never share an x.
// That guarantee is what lets the track live only in a window: no centreline
// history, no fold dodging. Building clearance runs against the live window
// (window-scoped hash) and the city's threat pass kills any building a
// later-generated stretch would cut through.
//
// Finalisation margins behind the generation front:
//   bank / brake-warning: 200 m  (their smoothing windows are 120 / 110 m)
//   speed profile:      1500 m   (a braking shadow at 160 m/s runs ~1350 m,
//                                 so the backward pass needs that much
//                                 generated track ahead of the final point)
import * as THREE from 'three';
import { clamp, lerp, smoothstep, mulberry32 } from './util.js';

export const DS = 1.25;                        // sample spacing (m), matches track.js
export const CHUNK_LEN = 480;                  // visual chunk length (m)
export const CHUNK_ST = Math.round(CHUNK_LEN / DS); // stations per chunk (384)

// Tunnel bores live on the centreline's s, so the track generator knows them
// too: jump gaps must never straddle a bore mouth.
const fr01 = (v) => v - Math.floor(v);
export const TUN_CELL = 2400;
export function tunnelZoneAt(cell) {
  if (fr01(cell * 7.31 + 0.17) > 0.22) return null;
  const s0 = cell * TUN_CELL + 500;
  return [s0, s0 + 900 + fr01(cell * 3.77 + 2.3) * 1500];
}
export function tunnelAt(s) {
  return tunnelZoneAt(Math.floor(s / TUN_CELL));
}
// Return the bore overlapping a station range. A chunk can contain a mouth
// even when its midpoint is outside the bore, so callers must not rely only on
// tunnelAt(chunkMidpoint).
export function tunnelZoneInRange(a, b) {
  const lo = Math.min(a, b), hi = Math.max(a, b);
  // Zones can overrun their nominal cell by up to 500 m, so include the
  // neighbouring cells as well as the cells touched by the range.
  const c0 = Math.floor(lo / TUN_CELL) - 1, c1 = Math.floor(hi / TUN_CELL) + 1;
  let best = null, bestOverlap = 0;
  for (let cell = c0; cell <= c1; cell++) {
    const z = tunnelZoneAt(cell);
    if (!z) continue;
    const overlap = Math.min(z[1], hi) - Math.max(z[0], lo);
    if (overlap > bestOverlap) { best = z; bestOverlap = overlap; }
  }
  return best;
}
function gapTouchesTunnel(a, b) {
  for (let cell = Math.floor(a / TUN_CELL) - 1; cell <= Math.floor(b / TUN_CELL) + 1; cell++) {
    const z = tunnelZoneAt(cell);
    if (!z) continue;
    // only mouth-straddling gaps are broken: half the cut inside the shell,
    // half over open city. A gap fully inside the bore is fine — the bore
    // floor catches the fall.
    if ((a < z[0] && b > z[0]) || (a < z[1] && b > z[1])) return true;
  }
  return false;
}

export const GEN_AHEAD = 3200;                 // metres of track generated ahead of the ship
const GEN_CTX = 200;          // extra metres generated past the ensure target
const FIN_B_ST = 160;         // stations: bank/warn finalisation margin (200 m)
const FIN_V_ST = 1200;        // stations: speed-profile finalisation margin (1500 m)
const TRIM_BEHIND = 450;      // stations kept behind the ship before trimming
const TRIM_BATCH = 256;       // compact arrays in batches, not one station at a time
const PROF_MULT = 1.16;
const KR = 0.00014;           // curvature change rate limit (per metre)
const HIST_CELL = 128;        // metres, building-clearance hash cell (live window)
// Heading cone: the turtle's azimuth stays inside base ± CONE, and the base
// axis itself drifts slowly within ± BASE_AMP. BASE_AMP + CONE < π/2 keeps
// cos(theta) > 0 at every station, so x strictly increases and the
// centreline can never cross itself.
const CONE = 0.87;            // rad (~50°): local wander around the base axis
const BASE_AMP = 0.61;        // rad (~35°): base-axis drift amplitude
const BASE_OMEGA = 0.00021;   // rad/m: base-axis drift rate (~30 km wavelength)

const DISTRICT_NAMES = [
  'OLD HARBOUR', 'NEON MILE', 'FOUNDRY DISTRICT', 'SPINE ROAD', 'LOWER VISTA',
  'KANON WORKS', 'SODIUM ROW', 'THE STACKS', 'MERIDIAN GATE', 'ASHFALL TERRACES',
  'COPPER BASIN', 'NIGHT MARKET', 'VESPER HEIGHTS', 'DRY DOCKS', 'LANTERN WARD',
  'TERMINUS SIX', 'PALE ARCADE', 'VOLT PRECINCT',
];

const _m = new THREE.Matrix4();
const _d = new THREE.Vector3();
const WORLD_UP = new THREE.Vector3(0, 1, 0);

export class StreamTrack {
  constructor(seed = 1) {
    this.seed = seed >>> 0;
    this.ds = DS;
    this.length = 1e9;        // sentinel: the drive never laps a fixed circuit
    this.pads = [];           // live boost pads {s0,s1,t0,t1}
    this.kickers = [];        // live jump lips {s0,s1,k}
    this.name = 'ENDLESS DRIVE';
    this.circuit = -1;

    // continuous sample window; absolute station n lives at slot n - n0
    this.n0 = 0;              // absolute station index of slot 0
    this.nGen = 0;            // absolute index of the next station to generate
    this.finB = 0;            // bank/warn finalised up to here (absolute station)
    this.finV = 0;            // speed profile finalised up to here
    this._emitK = 0;          // next chunk to emit features for
    this.pos = []; this.tan = []; this.up = []; this.right = []; this.quat = [];
    this.width = []; this.bank = []; this.curv = []; this.warn = [];
    this.solid = []; this.vprof = [];

    // building clearance: every 8th station of the LIVE window, hashed for
    // fast queries; evicted in trim() as points fall behind the ship
    this._hist = new Map();

    this._g = {
      x: 0, y: 12, z: 0,
      theta: 0,               // horizontal azimuth (rad); left turn = theta decreasing
      kappa: 0, kappaT: 0,    // signed curvature, track convention (+ = left turn)
      featLeft: 0,
      pending: null,          // queued follow-up feature (esses)
      headingT: 0,            // mean-reversion target azimuth (inside the cone)
      base: 0,                // base-axis azimuth: slow drift, cone centre
      grade: 0,
      roll: 0, rollLen: 1, rollLeft: 0,   // crest/dip pulse state
      wFrom: 21, wTarget: 21, wCur: 21, wTrans: 200, wHold: 600, wLeft: 0,
      rnd: mulberry32(this.seed),
      up: new THREE.Vector3(0, 1, 0),
    };
    const g = this._g;
    g.ph1 = g.rnd() * 100; g.ph2 = g.rnd() * 100; g.pdrift = g.rnd() * 100;
    g.ph3 = g.rnd() * 100; g.ph4 = g.rnd() * 100;
    this._dList = [];
    this._dBounds = [0];
  }

  // ---------------------------------------------------------------- districts
  _districtCfg(i) {
    while (this._dList.length <= i) {
      const r = this._drnd || (this._drnd = mulberry32(this.seed ^ 0x51ab79));
      this._dList.push({
        name: DISTRICT_NAMES[Math.floor(r() * DISTRICT_NAMES.length)],
        curv: 0.7 + r() * 0.7,        // curvature scale
        yAmp: 0.55 + r() * 0.9,       // elevation energy
        density: 0.8 + r() * 0.45,    // building keep probability
        len: 1700 + r() * 1500,       // metres
      });
    }
    return this._dList[i];
  }

  districtAt(s) {
    while (this._dBounds[this._dBounds.length - 1] < s + CHUNK_LEN * 2) {
      const i = this._dBounds.length - 1;
      this._dBounds.push(this._dBounds[i] + this._districtCfg(i).len);
    }
    // Find the last boundary at or before s. The bounds array grows forever,
    // so a linear scan from zero becomes more expensive as the run continues.
    let lo = 0, hi = this._dBounds.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this._dBounds[mid] <= s) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  districtCfgAt(s) { return this._districtCfg(this.districtAt(s)); }

  // district boundary inside (s0, s1], or null
  districtBoundaryIn(s0, s1) {
    const a = this.districtAt(s0);
    const b = this.districtAt(s1);
    if (b === a) return null;
    const bs = this._dBounds[a + 1];
    if (bs > s0 && bs <= s1) return { s: bs, name: this._districtCfg(b).name };
    return null;
  }

  // ---------------------------------------------------------------- generation
  _pickFeature() {
    const g = this._g;
    if (g.pending) {
      const p = g.pending; g.pending = null;
      g.kappaT = p.k; g.featLeft = p.len;
      return;
    }
    const D = this.districtCfgAt(this.nGen * DS);
    const r = g.rnd;
    const dir = r() < 0.6 ? Math.sign(g.kappa || 1) : -Math.sign(g.kappa || 1);
    const roll = r();
    const cs = D.curv;
    let k, len;
    if (roll < 0.22) {                       // straight
      k = (r() - 0.5) * 0.0024;
      len = 120 + r() * 260;
    } else if (roll < 0.58) {                // sweep (maybe flowing into an ess)
      const R = 140 + r() * r() * 340;
      k = (dir / R) * cs;
      len = 150 + r() * 260;
      if (r() < 0.4) g.pending = { k: -k * (0.7 + r() * 0.4), len: 100 + r() * 160 };
    } else if (roll < 0.72) {                // esses
      const R1 = 180 + r() * 260;
      k = (dir / R1) * cs;
      len = 110 + r() * 130;
      const R2 = R1 * (0.8 + r() * 0.5);
      g.pending = { k: -k * (R1 / R2), len: 110 + r() * 130 };
    } else if (roll < 0.85) {               // switchback: a hard committed turn
      // toward the far side of the heading cone. A true hairpin needs >90° of
      // turn and would fold the route back on itself; this is the tightest
      // corner the never-cross guarantee allows.
      const R = 78 + r() * 42;
      k = (dir / R) * Math.min(cs, 1.12);
      len = 110 + r() * 110;
    } else {                                 // kink
      const R = 240 + r() * 260;
      k = (dir / R) * cs;
      len = 50 + r() * 90;
    }
    g.kappaT = clamp(k, -0.016, 0.016);
    g.featLeft = len;
    // elevation rollers: distinct crest/dip pulses independent of the wave
    // phases, so the ribbon climbs over the towers and dives into the
    // streets instead of undulating gently forever
    if (r() < 0.20 && g.rollLeft <= 0) {
      g.roll = (r() < 0.5 ? -1 : 1) * (0.075 + r() * 0.075) * (0.5 + D.yAmp * 0.6);
      g.rollLen = 220 + r() * 320;
      g.rollLeft = g.rollLen;
    }
    // heading target: local wander, clamped to the cone around the base axis
    if (r() < 0.55) {
      g.headingT = clamp(g.theta + (r() - 0.5) * 1.5, g.base - CONE, g.base + CONE);
    }
  }

  _step() {
    const g = this._g;
    const s = this.nGen * DS;
    // base axis: the route's average direction, drifting on a ~30 km wave.
    // |base| + CONE < π/2, so theta never reaches ±90° and x strictly
    // increases — the never-cross guarantee.
    g.base = BASE_AMP * Math.sin(s * BASE_OMEGA + g.pdrift);
    if (g.featLeft <= 0) this._pickFeature();
    g.featLeft -= DS;

    // eased curvature (rate-limited) + heading mean reversion, then a hard
    // clamp to the cone: a feature that over-turns rides the cone edge until
    // the next feature pulls it back, which reads as a long committed corner
    g.kappa += clamp(g.kappaT - g.kappa, -KR * DS, KR * DS);
    const tgt = clamp(g.headingT, g.base - CONE, g.base + CONE);
    const pull = clamp((tgt - g.theta) * 0.0011, -0.005, 0.005);
    g.theta -= (g.kappa + pull) * DS;
    if (g.theta < g.base - CONE) g.theta = g.base - CONE;
    else if (g.theta > g.base + CONE) g.theta = g.base + CONE;

    // elevation: grade wave + band reversion, eased. The wave carries three
    // wavelengths (crests ~1 km, dips ~2 km, long rolls ~6 km) under a slow
    // envelope, so some stretches run flat and others climb and dive hard.
    const D = this.districtCfgAt(s);
    const env = 0.5 + 0.5 * Math.sin(s * 0.00063 + g.ph3);
    const wave = D.yAmp * env * (
      0.075 * Math.sin(s * 0.0031 + g.ph1) +
      0.045 * Math.sin(s * 0.0011 + g.ph2) +
      0.030 * Math.sin(s * 0.0061 + g.ph4)
    );
    const center = 18 + D.yAmp * 20;
    let gt = wave;
    // roller pulse: sin-shaped grade burst in or out over its length
    if (g.rollLeft > 0) {
      const prog = 1 - g.rollLeft / g.rollLen;
      gt += g.roll * Math.sin(Math.PI * clamp(prog, 0, 1));
      g.rollLeft -= DS;
    }
    // band guard, not a leash: a strong centre-reversion here cancelled every
    // roller (lifting y 40 m made its own pull eat the roll's grade). Only a
    // faint drift toward centre inside the band; real correction outside it.
    if (g.y > 115) gt -= 0.18;
    else if (g.y < -15) gt += 0.18;
    else gt += (center - g.y) * 0.0006;
    gt = clamp(gt, -0.24, 0.24);
    g.grade += (gt - g.grade) * 0.03;

    const c = Math.cos(g.theta), sn = Math.sin(g.theta);
    const nrm = Math.sqrt(1 + g.grade * g.grade);
    g.x += (c / nrm) * DS;
    g.y += (g.grade / nrm) * DS;
    g.z += (sn / nrm) * DS;

    // width sets: a fixed width held for a while, highway-style eased
    // transitions between them — narrow gorges, two-lane runs, wide boulevards
    if (g.wLeft <= 0) {
      g.wFrom = g.wCur;
      const pool = [15, 19, 23, 27, 21];
      let nxt = pool[Math.floor(g.rnd() * pool.length)];
      if (nxt === g.wCur) nxt = pool[(Math.floor(g.rnd() * pool.length) + 1) % pool.length];
      g.wTarget = nxt;
      g.wTrans = 130 + g.rnd() * 140;
      g.wHold = 450 + g.rnd() * 950;
      g.wLeft = g.wTrans + g.wHold;
    }
    const elapsed = (g.wTrans + g.wHold) - g.wLeft;
    g.wLeft -= DS;
    const wBlend = smoothstep(0, 1, clamp(elapsed / g.wTrans, 0, 1));
    g.wCur = g.wFrom + (g.wTarget - g.wFrom) * wBlend;
    const w = g.wCur;
    // _appendStation consumes this immediately; reuse the transient object
    // rather than allocating one per generated station.
    const raw = this._raw || (this._raw = {});
    raw.x = g.x; raw.y = g.y; raw.z = g.z;
    raw.tx = c / nrm; raw.ty = g.grade / nrm; raw.tz = sn / nrm;
    raw.kappa = g.kappa; raw.w = w;
    return raw;
  }

  _appendStation() {
    const raw = this._step();
    const g = this._g;
    const tan = new THREE.Vector3(raw.tx, raw.ty, raw.tz);
    this.pos.push(new THREE.Vector3(raw.x, raw.y, raw.z));
    this.tan.push(tan);

    // parallel transport + gravity de-twist (sequential, streaming)
    const up = g.up;
    up.addScaledVector(tan, -up.dot(tan));
    if (up.lengthSq() < 1e-6) up.set(1, 0, 0);
    up.normalize();
    const wv = 1 - smoothstep(0.5, 0.78, Math.abs(tan.y));
    if (wv > 0 && up.dot(WORLD_UP) > 0.2) {
      _d.copy(WORLD_UP).addScaledVector(tan, -WORLD_UP.dot(tan));
      if (_d.lengthSq() > 1e-6) {
        _d.normalize();
        up.lerp(_d, wv).normalize();
      }
    }
    const right = new THREE.Vector3().crossVectors(up, tan);
    this.up.push(up.clone());
    this.right.push(right);
    _m.makeBasis(right, up, tan);
    this.quat.push(new THREE.Quaternion().setFromRotationMatrix(_m));

    this.width.push(raw.w);
    this.curv.push(raw.kappa);
    this.bank.push(0);      // finalised later
    this.warn.push(0);      // finalised later
    this.solid.push(true);
    this.vprof.push(0);     // finalised later
    this.nGen++;

    // clearance points for building placement (every 8th station = 10 m),
    // live-window scoped: trim() evicts them as they fall behind the ship
    if (this.nGen % 8 === 0) {
      const pt = [raw.x, raw.y, raw.z, this.nGen * DS];
      const key = Math.floor(pt[0] / HIST_CELL) + ',' + Math.floor(pt[2] / HIST_CELL);
      let arr = this._hist.get(key);
      if (!arr) this._hist.set(key, (arr = []));
      arr.push(pt);
    }
  }

  // nearest live-window centreline point to (x, z), for building clearance:
  // {d, ty, px, pz, s} — distance, track height, point coords, station metres
  clearance(x, z) {
    const cx = Math.floor(x / HIST_CELL), cz = Math.floor(z / HIST_CELL);
    let bd = Infinity, best = null;
    for (let ix = cx - 1; ix <= cx + 1; ix++) {
      for (let iz = cz - 1; iz <= cz + 1; iz++) {
        const arr = this._hist.get(ix + ',' + iz);
        if (!arr) continue;
        for (const pt of arr) {
          const dx = pt[0] - x, dz = pt[2] - z;
          const d = dx * dx + dz * dz;
          if (d < bd) { bd = d; best = pt; }
        }
      }
    }
    if (!best) return { d: Infinity, ty: 0, px: x, pz: z, s: 0, w: 20 };
    const wi = this.width[clamp(Math.round(best[3] / DS) - this.n0, 0, this.width.length - 1)];
    return { d: Math.sqrt(bd), ty: best[1], px: best[0], pz: best[2], s: best[3], w: wi || 20 };
  }

  // ---------------------------------------------------------------- finalising
  _finalise() {
    const n = this.pos.length;
    const slot = (absN) => absN - this.n0;
    const finB = Math.max(this.finB, this.n0);
    const uptoB = Math.max(0, Math.min(this.nGen - FIN_B_ST, this.nGen));
    const uptoV = Math.max(0, Math.min(this.nGen - FIN_V_ST, this.nGen));

    // ---- bank: smoothed curvature over a +/-96 station window
    for (let a = finB; a < uptoB; a++) {
      const i = slot(a);
      if (i < 0 || i >= n) continue;
      let acc = 0;
      const W = 96;
      for (let k = -W; k <= W; k++) {
        const j = i + k;
        if (j >= 0 && j < n) acc += clamp(this.curv[j] * 58, -0.95, 0.95);
      }
      this.bank[i] = acc / (2 * W + 1);
    }

    // ---- bank the frame: roll up/right around the tangent so deck, rails
    // and ship lean into the corner like a real circuit. Looping and vertical
    // sections keep their gravity frame — the roll fades out there.
    for (let a = finB; a < uptoB; a++) {
      const i = slot(a);
      if (i < 0 || i >= n) continue;
      const phi = this.bank[i] * (1 - smoothstep(0.35, 0.65, Math.abs(this.tan[i].y)));
      if (Math.abs(phi) < 1e-4) continue;
      const c = Math.cos(phi), s = Math.sin(phi);
      const up = this.up[i], right = this.right[i];
      const nu = up.clone().addScaledVector(right, s);
      const nr = right.clone().addScaledVector(up, -s);
      up.copy(nu).normalize();
      right.copy(nr).normalize();
      _m.makeBasis(right, up, this.tan[i]);
      this.quat[i].setFromRotationMatrix(_m);
    }

    // ---- brake warning: strongest |curv| 30-110 m ahead
    for (let a = finB; a < uptoB; a++) {
      const i = slot(a);
      if (i < 0 || i >= n) continue;
      let w = 0;
      for (let k = 24; k <= 88; k += 4) {
        const j = i + k;
        if (j >= 0 && j < n) {
          const c = Math.abs(this.curv[j]);
          if (c > w) w = c;
        }
      }
      this.warn[i] = w;
    }
    this.finB = Math.max(this.finB, uptoB);

    // ---- speed profile over [finV, nGen): corner ceiling, brake/accel
    // feasibility (the backward pass reaches the full braking shadow because
    // FIN_V_ST exceeds it), then jump-lip commitment floors.
    const a0 = Math.max(this.n0 + 1, this.finV);
    const a1 = this.nGen;
    // The pass also maintains look-ahead values, but only newly finalised
    // stations can affect the ship. Avoid recomputing the whole braking shadow
    // on frames where generation did not advance the finalisation front.
    if (uptoV > this.finV && a1 > a0) {
      const vmax = 168 * PROF_MULT;
      for (let a = a0; a < a1; a++) {
        const i = slot(a);
        if (i < 0 || i >= n) continue;
        if (Math.abs(this.tan[i].y) > 0.35) { this.vprof[i] = vmax; continue; }
        const kk = Math.max(Math.abs(this.curv[i]), 1e-4);
        // aim just under the ship's own grip governor at this station (bank +
        // pods, hands-off included) so the AI arrives committed, not scrubbing
        const avail = 22 * Math.abs(Math.sin(this.bank[i])) + 27 * 0.95;
        this.vprof[i] = clamp(Math.sqrt(avail * 0.93 / kk), 45, vmax);
      }
      const brakeA = 20, accelA = 60;
      // grade-aware feasibility: a descent lengthens the braking distance
      // (gravity adds to the ship), a climb eats thrust — both were feeding
      // overshoots into corners and stall-outs out of them once the rollers
      // started putting real grade in the track
      for (let pass = 0; pass < 3; pass++) {
        for (let a = a1 - 1; a >= a0; a--) {
          const i = slot(a);
          const nxt = a + 1 < a1 ? this.vprof[slot(a + 1)] : vmax;
          const bA = Math.max(4, brakeA - 22 * Math.max(-this.tan[i].y, 0) * 0.9);
          this.vprof[i] = Math.min(this.vprof[i], Math.sqrt(nxt * nxt + 2 * bA * DS));
        }
        for (let a = a0; a < a1; a++) {
          const i = slot(a);
          const pi = slot(a - 1);
          const pv = pi >= 0 && pi < n ? this.vprof[pi] : 0;
          // an unfinalised predecessor reads 0; treat it as the open-road bound
          const prv = pv > 1 ? pv : vmax;
          const aA = Math.max(6, accelA - 22 * Math.max(this.tan[i].y, 0) * 0.9);
          this.vprof[i] = Math.min(this.vprof[i], Math.sqrt(prv * prv + 2 * aA * DS));
        }
      }
      // jump lips demand commitment: never let the profile brake below 86 m/s
      // through a kicker and its landing. The floor starts 200 m out so the
      // approach is already committed by the time the lip arrives.
      for (const kt of this.kickers) {
        const i0 = Math.max(Math.floor((kt.s0 - 200) / DS), a0);
        const i1 = Math.min(Math.floor((kt.s1 + 8) / DS), a1 - 1);
        for (let a = i0; a <= i1; a++) {
          const i = slot(a);
          if (i >= 0 && i < n && this.vprof[i] < 86) this.vprof[i] = 86;
        }
      }
      this.finV = Math.max(this.finV, uptoV);
    }
  }

  // generate up to s metres (plus finalisation context), finalise, and emit
  // features for chunks whose stations are now complete
  ensure(s) {
    const target = Math.floor((s + GEN_CTX) / DS);
    let guard = 0;
    while (this.nGen < target && guard++ < 6000) this._appendStation();
    this._finalise();
    // chunk k is COMPLETE when nGen reaches (k+1)*CHUNK_ST; emitting earlier
    // would scan curvature that does not exist yet (NaN, no gaps placed)
    while (this._emitK < Math.floor(this.nGen / CHUNK_ST)) {
      this._emitChunk(this._emitK);
      this._emitK++;
    }
  }

  trim(shipS) {
    const keep = Math.floor(shipS / DS) - TRIM_BEHIND;
    const pending = keep - this.n0;
    if (pending <= 0) return;

    // Feature and clearance housekeeping stays current on every call, even
    // when array compaction is deferred. This keeps clearance queries scoped
    // to the same live window as before.
    const cutoff = shipS - 500;
    if (this.pads.length && this.pads[0].s1 < cutoff) {
      this.pads = this.pads.filter((p) => p.s1 >= cutoff);
    }
    if (this.kickers.length && this.kickers[0].s1 < cutoff) {
      this.kickers = this.kickers.filter((p) => p.s1 >= cutoff);
    }
    // evict clearance points that have left the window (kept inside the trim
    // margin so clearance() never maps an evicted station back into the arrays)
    for (const [key, arr] of this._hist) {
      // Points are appended in station order, so expired entries are a prefix.
      let first = 0;
      while (first < arr.length && arr[first][3] < cutoff) first++;
      if (first === arr.length) this._hist.delete(key);
      else if (first > 0) {
        arr.copyWithin(0, first);
        arr.length -= first;
      }
    }

    // splice(0, cut) shifts every remaining element. Compaction in bounded
    // batches avoids repeated whole-window shifts while keeping memory flat.
    if (pending < TRIM_BATCH) return;
    const cut = Math.min(pending, TRIM_BATCH);
    for (const arr of [this.pos, this.tan, this.up, this.right, this.quat,
      this.width, this.bank, this.curv, this.warn, this.solid, this.vprof]) {
      arr.splice(0, cut);
    }
    this.n0 += cut;
  }

  // ---------------------------------------------------------------- chunk features
  // Pads and jump gaps are decided when a chunk's stations are complete: its
  // own curvature is then fixed and known. All indices below are slots.
  _emitChunk(k) {
    if (k < 2) return;                       // calm opening
    const s0 = k * CHUNK_LEN;
    const aSlot = k * CHUNK_ST - this.n0;
    if (aSlot < 0) return;
    const r = mulberry32((this.seed ^ Math.imul(k + 1, 2654435761)) >>> 0);

    // --- boost pad: 62% of chunks, lane cycles so consecutive pads ask for a line change
    if (r() < 0.62) {
      const s = s0 + 80 + r() * 320;
      const wi = this.width[clamp(Math.round(s / DS) - this.n0, 0, this.width.length - 1)];
      const lanes = [0, -1, 1, -1];
      const lane = lanes[k % lanes.length];
      const c = lane * Math.max(0, wi / 2 - 3.4);
      const lim = wi / 2 - 1.6;
      const t0 = clamp(c - 2.4, -lim, lim - 4.8);
      const t1 = clamp(c + 2.4, -lim + 4.8, lim);
      this.pads.push({ s0: s - 27.5, s1: s + 27.5, t0, t1 });
    }

    // --- jump: 16% of chunks, at the flattest window with margin from edges.
    // The score weighs the whole approach (80 m), not just the lip: a gap
    // straight after a switchback gets launched under-speed and the arc falls
    // short into the void.
    if (r() < 0.16) {
      const mLo = aSlot + Math.round(120 / DS);
      const mHi = aSlot + CHUNK_ST - Math.round(120 / DS);
      let bestSlot = -1, bestFlat = Infinity;
      for (let i = mLo; i <= mHi; i += 4) {
        let app = 0, appY = 0;
        for (let j = i - 64; j <= i + 6; j += 4) {
          const c = Math.abs(this.curv[j]);
          if (c > app) app = c;
          const ty = Math.abs(this.tan[j].y);
          if (ty > appY) appY = ty;
        }
        // a climb eats the jump arc (the ribbon rises into it), so the grade
        // term dominates: gaps only on flat or falling ground
        const f = app + 0.35 * Math.abs(this.curv[i]) + 14 * appY;
        if (f < bestFlat) { bestFlat = f; bestSlot = i; }
      }
      if (bestSlot >= 0) {
        const sTip = (bestSlot + this.n0) * DS;   // absolute metres
        const gapLen = 58 + r() * 26;
        const sLand = sTip + gapLen;
        // a gap straddling a bore mouth reads broken: half the cut inside the
        // shell, half over open city — keep jumps clear of the bores
        if (gapTouchesTunnel(sTip - 40, sLand + 40)) return;
        // keep pads clear of the flight path
        this.pads = this.pads.filter((p) => p.s1 < sTip - 60 || p.s0 > sLand + 60);
        const g0 = Math.ceil((sTip + 6) / DS) - this.n0;
        const g1 = Math.floor((sLand - 12) / DS) - this.n0;
        for (let i = g0; i <= g1; i++) {
          if (i >= 0 && i < this.solid.length) this.solid[i] = false;
        }
        this.kickers.push({ s0: sTip - 30, s1: sTip, k: 0.16 });
      }
    }
  }

  // ---------------------------------------------------------------- queries
  frameAt(s, out) {
    out = out || {};
    const f = s / DS - this.n0;
    const n = this.pos.length;
    const i = clamp(Math.floor(f), 0, n - 2);
    const a = clamp(f - Math.floor(f), 0, 1);
    if (!out.pos) { out.pos = new THREE.Vector3(); out.tan = new THREE.Vector3(); out.up = new THREE.Vector3(); out.right = new THREE.Vector3(); out.quat = new THREE.Quaternion(); }
    out.pos.lerpVectors(this.pos[i], this.pos[i + 1], a);
    out.quat.slerpQuaternions(this.quat[i], this.quat[i + 1], a);
    out.tan.set(0, 0, 1).applyQuaternion(out.quat);
    out.up.set(0, 1, 0).applyQuaternion(out.quat);
    out.right.set(1, 0, 0).applyQuaternion(out.quat);
    out.width = lerp(this.width[i], this.width[i + 1], a);
    out.bank = lerp(this.bank[i], this.bank[i + 1], a);
    out.curv = lerp(this.curv[i], this.curv[i + 1], a);
    out.solid = a < 0.5 ? this.solid[i] : this.solid[i + 1];
    return out;
  }

  worldFromTrack(s, t, y, out) {
    const fr = this.frameAt(s, this._fr || (this._fr = {}));
    return out.copy(fr.pos).addScaledVector(fr.right, t).addScaledVector(fr.up, y);
  }

  deltaS(a, b) { return b - a; }

  speedAt(s) {
    const i = clamp(Math.round(s / DS - this.n0), 0, this.vprof.length - 1);
    return this.vprof[i] || 168 * PROF_MULT;
  }

  curvAt(s) {
    // Interpolate curvature just like widthAt(): a rounded sample makes the
    // steering target step at every 1.25 m station on fast corners.
    const f = s / DS - this.n0;
    const n = this.curv.length;
    const i = clamp(Math.floor(f), 0, n - 2);
    const a = clamp(f - Math.floor(f), 0, 1);
    return lerp(this.curv[i], this.curv[i + 1], a);
  }

  widthAt(s) {
    // The AI only needs the ribbon width. Avoid the quaternion slerp and axis
    // transforms that frameAt() performs for a full pose.
    const f = s / DS - this.n0;
    const n = this.pos.length;
    const i = clamp(Math.floor(f), 0, n - 2);
    const a = clamp(f - Math.floor(f), 0, 1);
    return lerp(this.width[i], this.width[i + 1], a);
  }

  inPad(s, t) {
    for (const p of this.pads) {
      if (s >= p.s0 && s <= p.s1 && t >= p.t0 && t <= p.t1) return true;
    }
    return false;
  }

  padAt(s) {
    for (const p of this.pads) if (s >= p.s0 && s <= p.s1) return p;
    return null;
  }

  solidAt(s) {
    const i = clamp(Math.round(s / DS - this.n0), 0, this.solid.length - 1);
    return this.solid[i];
  }

  // A lightweight racing line, evaluated on demand so the streaming window
  // needs no second full-length array. The track's +t axis points to the
  // ship's left and +curvature is a left turn, so the apex is +sign(curv).
  // Approach from the outside, move to the inside as curvature builds, then
  // let the line relax into the next corner or back onto the road.
  lineT(s) {
    const w = this.widthAt(s);
    const usable = Math.max(0, w / 2 - 3.2);
    const amp = usable * 0.82;
    const kNow = this.curvAt(s);
    const kNext = this.curvAt(s + 55);
    const kFar = this.curvAt(s + 135);
    const now = smoothstep(0.0012, 0.0075, Math.abs(kNow));
    const next = smoothstep(0.0012, 0.0075, Math.abs(kNext));
    const far = smoothstep(0.0012, 0.0075, Math.abs(kFar));
    const direction = Math.sign(kNow || kNext || kFar) || 1;
    const nextDirection = Math.sign(kNext || kFar) || direction;

    // Inside at the apex; outside on the approach when the corner is still
    // only visible in the look-ahead samples. The small weave keeps straights
    // alive without pulling the car back to the centreline in a corner.
    const apex = direction * amp * now;
    const entry = -nextDirection * amp * next * (1 - now) * 0.9;
    const farEntry = -nextDirection * amp * far * (1 - next) * (1 - now) * 0.35;
    const weave = usable * 0.075 * (
      Math.sin(s * 0.0067 + 1.7) * 0.6 + Math.sin(s * 0.0023 + 4.1) * 0.4
    ) * (1 - Math.max(now, next));
    return clamp(apex + entry + farEntry + weave, -usable, usable);
  }

  computeRacingLine() { /* streaming track has no precomputed line */ }

  // ---------------------------------------------------------------- chunk slices
  // A snapshot of one chunk's samples for mesh building; chunks.js copies what
  // it needs and never holds references back into the window.
  sliceChunk(k) {
    const a = k * CHUNK_ST, b = a + CHUNK_ST;
    if (a < this.n0 || b > this.nGen) return null;
    const o = a - this.n0;
    const cp = (arr) => arr.slice(o, o + CHUNK_ST);
    const s0 = k * CHUNK_LEN, s1 = s0 + CHUNK_LEN;
    return {
      k, s0, s1,
      nAbs0: a,
      pos: cp(this.pos), tan: cp(this.tan), up: cp(this.up), right: cp(this.right),
      quat: cp(this.quat), width: cp(this.width), curv: cp(this.curv),
      bank: cp(this.bank), warn: cp(this.warn), solid: cp(this.solid),
      pads: this.pads.filter((p) => p.s0 < s1 && p.s1 > s0),
      kickers: this.kickers.filter((p) => p.s0 < s1 + 40 && p.s1 > s0 - 40),
      district: this.districtAt((s0 + s1) / 2),
      boundary: this.districtBoundaryIn(s0, s1),
    };
  }
}