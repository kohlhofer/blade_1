// Per-chunk visuals for the endless drive: each 480 m slice of stream track
// gets its own group of meshes (ribbon, walls, pads, gantries, pylons,
// billboards, city blocks, light cones, holograms). Chunks attach ahead of
// the ship and detach behind it; geometries are disposed on detach, materials
// are shared and live for the session.
//
// The city is placed against the track corridor with the same four tiers the
// fixed circuit used (coarse mass, corridor blocks, filler, canyon walls) plus
// deliberate close passes, all modulated by density pockets that open the city
// into plazas and gaps along the route and pack it into canyons. Placement
// checks clearance against the live track window, and a threat pass kills any
// building a later-generated stretch of track would cut through.
import * as THREE from 'three';
import { clamp, lerp, smoothstep, mulberry32 } from './util.js';
import { DS, CHUNK_LEN, CHUNK_ST, tunnelZoneInRange } from './stream.js';
import {
  trackVert, surfVert, trackFrag, wallFrag, padFrag,
  cityVert, cityFrag, adVert, adFrag, holoVert, holoFrag,
  fogColorUniform, FOG_DENSITY, GRID_Y, bannerTexture,
  makeLightUniforms, LIGHT_SLOTS, STRIP_SLOTS, radialTexture, makeConeGlowMat,
  makeShaftMat, skirtFrag, makeAdGlowMat, adStyleInfo, HOLO_GEOS,
  makeHoloGlowMat, holoStyle, tunnelFrag, phosFrag, displaySpaceStandard,
} from './world.js';

const WALL_H = 1.35;
// debug flags for perf triage on weak machines (see world.js for #low/#nopool)
const HASH_LOW = location.hash.includes('low');
const HASH_NOHOLO = location.hash.includes('noholo');
const HASH_NOHALO = location.hash.includes('nohalo');
const DECK_M = 2.4;           // deck margin outside the rails: the inset verge
const SKIRT_H = 3.4;          // fascia depth under the deck edge
const BCELL = 96;              // building threat-hash cell (m)
const fr01 = (v) => v - Math.floor(v);
// Plaza pockets: rarer and deeper openings — whole blocks of the city quiet
// down on top of the density pockets. (Tunnel bores live in stream.js.)
function plazaAt(s) {
  return fr01(Math.floor(s / 1600) * 5.13 + 9.1) < 0.16;
}
// Density pockets: the city breathes along the route. Smooth value noise over
// ~800 m cells, shaped so it dwells at its extremes — open gaps and plazas on
// one end, packed canyon on the other. A pure function of s, so chunks
// attached at different moments agree on the same pocket.
const _pocketHash = (i) => {
  const x = Math.sin(i * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
};
export function cityPocket(s) {
  const cell = Math.floor(s / 800);
  const f = s / 800 - cell;
  const t = f * f * (3 - 2 * f);
  const v = _pocketHash(cell) + (_pocketHash(cell + 1) - _pocketHash(cell)) * t;
  return smoothstep(0.25, 0.75, v);   // 0 = open gap, 1 = packed canyon
}
const _m4 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _sc = new THREE.Vector3();
const _pv = new THREE.Vector3();
const ZERO_M4 = new THREE.Matrix4().makeScale(0, 0, 0);

// Insert into a small, sorted nearest-neighbour buffer. Equal distances keep
// insertion order, matching the stable sort used by the original light pool.
function insertNearest(scratch, d, item) {
  const last = scratch.length - 1;
  if (d >= scratch[last].d) return;
  let i = last;
  while (i > 0 && d < scratch[i - 1].d) {
    scratch[i].d = scratch[i - 1].d;
    scratch[i].item = scratch[i - 1].item;
    i--;
  }
  scratch[i].d = d;
  scratch[i].item = item;
}

// A building is clear of a bore only when its vertical extent misses the
// shell or its plan footprint stays outside the wall. Ribbon clearance alone
// is not enough: a tower can pass beside the deck and still cut the tunnel.
function tunnelHit(b, track, near = null) {
  const c = near || track.clearance(b.x, b.z);
  if (!Number.isFinite(c.d)) return false;
  const zone = tunnelZoneInRange(c.s - 180, c.s + 180);
  if (!zone || c.s < zone[0] - 180 || c.s > zone[1] + 180) return false;
  const bottom = b.yC - b.h / 2, top = b.yC + b.h / 2;
  if (top < c.ty - 5 || bottom > c.ty + 17) return false;
  const dx = c.px - b.x, dz = c.pz - b.z;
  const dist = Math.hypot(dx, dz) || 1;
  const support = (Math.abs(dx / dist) * b.w + Math.abs(dz / dist) * b.d) / 2;
  return dist - support < c.w / 2 + 6;
}

function tunnelHitAt(b, p, s, width) {
  const zone = tunnelZoneInRange(s - 180, s + 180);
  if (!zone || s < zone[0] - 180 || s > zone[1] + 180) return false;
  const bottom = b.yC - b.h / 2, top = b.yC + b.h / 2;
  if (top < p.y - 5 || bottom > p.y + 17) return false;
  const dx = p.x - b.x, dz = p.z - b.z;
  const dist = Math.hypot(dx, dz) || 1;
  const support = (Math.abs(dx / dist) * b.w + Math.abs(dz / dist) * b.d) / 2;
  return dist - support < width / 2 + 6;
}

function footprintHit(b, footprints) {
  for (const p of footprints) {
    if (Math.abs(b.x - p.x) < (b.w + p.w) / 2 + 2 &&
      Math.abs(b.z - p.z) < (b.d + p.d) / 2 + 2 &&
      Math.abs(b.yC - p.yC) < (b.h + p.h) / 2 + 2) return true;
  }
  return false;
}

export class ChunkFactory {
  constructor() {
    this.chunks = new Map();   // k -> record
    this._bHash = new Map();   // cell key -> [ent]
    this._recent = [];         // last few chunk records (cone sourcing)
    this._v1 = new THREE.Vector3();
    this._shared();
  }

  // ---------------------------------------------------------------- materials
  _shared() {
    // Materials capture these uniform objects at construction time. Create the
    // pool first; spreading an uninitialised pool silently left the city and
    // ribbon without their real light uniforms.
    this.lightU = makeLightUniforms();
    const fog = () => ({ uFogColor: { value: fogColorUniform() }, uFogDensity: { value: FOG_DENSITY } });
    this.surfMat = new THREE.ShaderMaterial({
      vertexShader: surfVert, fragmentShader: trackFrag,
      uniforms: { uTime: { value: 0 }, uBoost: { value: 0 }, ...fog(), ...this.lightU },
      side: THREE.DoubleSide, fog: false,
    });
    this.surfMat.uniforms.uFogDensity.value = 0.0010; // the ribbon keeps its lines in the murk
    this.wallMat = new THREE.ShaderMaterial({
      vertexShader: trackVert, fragmentShader: wallFrag,
      uniforms: { uTime: { value: 0 }, uFlash: { value: 0 }, ...fog() },
      transparent: true, side: THREE.DoubleSide, fog: false, depthWrite: false,
    });
    this.wallMat.uniforms.uFogDensity.value = 0.0010;
    this.skirtMat = new THREE.ShaderMaterial({
      vertexShader: trackVert, fragmentShader: skirtFrag,
      uniforms: { ...fog() },
      side: THREE.DoubleSide, fog: false,
    });
    this.padMat = new THREE.ShaderMaterial({
      vertexShader: trackVert, fragmentShader: padFrag,
      uniforms: { uTime: { value: 0 }, ...fog() },
      transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
      side: THREE.DoubleSide, fog: false,
    });
    this.cityMat = new THREE.ShaderMaterial({
      vertexShader: cityVert, fragmentShader: cityFrag,
      uniforms: { uTime: { value: 0 }, ...fog(), ...this.lightU },
      fog: false,
    });
    this.adMat = new THREE.ShaderMaterial({
      vertexShader: adVert, fragmentShader: adFrag,
      uniforms: { uTime: { value: 0 }, ...fog() },
      fog: false, side: THREE.DoubleSide,
    });
    this.holoMat = new THREE.ShaderMaterial({
      vertexShader: holoVert, fragmentShader: holoFrag,
      uniforms: { uTime: { value: 0 }, uSeed: { value: 0 } },
      transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
      side: THREE.DoubleSide, fog: false,
    });
    this.glowTex = radialTexture();
    this.coneGlowMat = makeConeGlowMat();
    this.shaftMat = makeShaftMat();
    this.shaftGeo = new THREE.CylinderGeometry(1, 1, 1, 10, 1, true);
    this.adGlowMat = makeAdGlowMat();
    // boards sit out in the smog: let the murk eat them harder than the ribbon
    this.adMat.uniforms.uFogDensity.value = FOG_DENSITY * 1.7;
    this.coneGeo = new THREE.ConeGeometry(1, 1, 12, 1, true);
    this.coneGeo.translate(0, 0.5, 0); // pivot at the source
    this.gatePostMat = new THREE.MeshStandardMaterial({ color: 0x1a1712, metalness: 0.7, roughness: 0.45, emissive: 0x2a1608, emissiveIntensity: 0.25 });
    this.gateBeamMat = new THREE.MeshStandardMaterial({ color: 0x14110c, emissive: 0xff7a2a, emissiveIntensity: 0.45, metalness: 0.5, roughness: 0.45 });
    this.pylonMat = new THREE.MeshStandardMaterial({ color: 0x0b0d17, metalness: 0.5, roughness: 0.55, emissive: 0x1a0f3a, emissiveIntensity: 0.5 });
    this.frameMat = new THREE.MeshStandardMaterial({ color: 0x0d0f18, metalness: 0.6, roughness: 0.5, emissive: 0x141a30, emissiveIntensity: 0.5 });
    this.fixtureMat = new THREE.MeshStandardMaterial({ color: 0x14121c, metalness: 0.6, roughness: 0.5, emissive: 0x1a1030, emissiveIntensity: 0.4 });
    this.boxGeo = new THREE.BoxGeometry(1, 1, 1);
    this.planeGeo = new THREE.PlaneGeometry(1, 1);
    this.portalMat = new THREE.MeshStandardMaterial({ color: 0x17191d, metalness: 0.25, roughness: 0.82, emissive: 0x090b10, emissiveIntensity: 0.35 });
    this.portalTrimMat = new THREE.MeshStandardMaterial({ color: 0x10151a, metalness: 0.65, roughness: 0.4, emissive: 0x1b7f78, emissiveIntensity: 0.8 });
    this.portalWindowMat = new THREE.MeshStandardMaterial({ color: 0x090d14, metalness: 0.5, roughness: 0.35, emissive: 0x6b3c18, emissiveIntensity: 0.65 });
    for (const mat of [this.gatePostMat, this.gateBeamMat, this.pylonMat, this.frameMat, this.fixtureMat,
      this.portalMat, this.portalTrimMat, this.portalWindowMat]) displaySpaceStandard(mat);
    this.mats = [this.surfMat, this.wallMat, this.padMat, this.cityMat, this.adMat, this.holoMat, this.shaftMat];
    this.tunnelMat = new THREE.ShaderMaterial({
      vertexShader: trackVert, fragmentShader: tunnelFrag,
      uniforms: { ...fog() },
      side: THREE.DoubleSide, fog: false,
    });
    this.phosMat = new THREE.ShaderMaterial({
      vertexShader: trackVert, fragmentShader: phosFrag,
      uniforms: { uTime: { value: 0 }, ...fog() },
      transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
      side: THREE.DoubleSide, fog: false,
    });
    this.holoGlowMat = makeHoloGlowMat();
    this._sharedGeos = new Set([this.boxGeo, this.planeGeo, this.coneGeo, this.shaftGeo, ...HOLO_GEOS]);
  }

  updateUniforms(time, boost, flash) {
    this.surfMat.uniforms.uTime.value = time;
    this.surfMat.uniforms.uBoost.value = boost;
    this.wallMat.uniforms.uTime.value = time;
    this.wallMat.uniforms.uFlash.value = flash;
    this.padMat.uniforms.uTime.value = time;
    this.cityMat.uniforms.uTime.value = time;
    this.adMat.uniforms.uTime.value = time;
    this.holoMat.uniforms.uTime.value = time;
    this.shaftMat.uniforms.uTime.value = time;
    this.adGlowMat.uniforms.uTime.value = time;
    this.holoGlowMat.uniforms.uTime.value = time;
    this.phosMat.uniforms.uTime.value = time;
  }

  // ---- real lights: pick the nearest few to the camera, flicker them,
  // billboard their columns, and write the pool uniforms the shaders read
  updateLights(time, camPos) {
    const nearest = this._nearestLights || (this._nearestLights = Array.from(
      { length: LIGHT_SLOTS }, () => ({ d: Infinity, item: null })));
    for (const slot of nearest) { slot.d = Infinity; slot.item = null; }
    for (const rec of this.chunks.values()) {
      for (const L of rec.lights) {
        const dx = L.pos.x - camPos.x, dy = L.pos.y - camPos.y, dz = L.pos.z - camPos.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < 750 * 750) insertNearest(nearest, d2, L);
      }
    }
    for (let i = 0; i < LIGHT_SLOTS; i++) {
      const L = nearest[i].item;
      if (!L) { this.lightU.uLI.value[i] = 0; continue; }
      const fl = 0.7 + 0.3 * (0.6 * Math.sin(time * L.spd + L.ph) + 0.4 * Math.sin(time * L.spd * 2.33 + L.ph * 1.7));
      this.lightU.uLP.value[i].copy(L.pos);
      this.lightU.uLC.value[i].copy(L.col);
      // Shader colours are display-space; the old pool values were authored
      // for a much stronger, now disconnected path and blow out the ribbon.
      this.lightU.uLI.value[i] = L.int * fl * 0.08;
      L.sprMat.opacity = 0.8 + 0.2 * fl;
    }
    // strip lights: nearest few, flickering, line-segment pools
    const stripNearest = this._nearestStrips || (this._nearestStrips = Array.from(
      { length: STRIP_SLOTS }, () => ({ d: Infinity, item: null })));
    for (const slot of stripNearest) { slot.d = Infinity; slot.item = null; }
    for (const rec of this.chunks.values()) {
      for (const S of rec.strips || []) {
        const dx = S.mid.x - camPos.x, dy = S.mid.y - camPos.y, dz = S.mid.z - camPos.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < 700 * 700) insertNearest(stripNearest, d2, S);
      }
    }
    for (let i = 0; i < STRIP_SLOTS; i++) {
      const S = stripNearest[i].item;
      if (!S) { this.lightU.uSI.value[i] = 0; continue; }
      const fl = 0.75 + 0.25 * Math.sin(time * S.spd + S.ph);
      this.lightU.uSP.value[i].copy(S.pa);
      this.lightU.uSE.value[i].copy(S.pb);
      this.lightU.uSC.value[i].copy(S.col);
      this.lightU.uSI.value[i] = S.int * fl * 0.08;
      S.mat.opacity = 0.85 + 0.15 * fl;
    }
  }

  // ---------------------------------------------------------------- ribbon helper
  // Quad strip over local stations [iA..iB]; uvFn receives (chunk, i) and the
  // u coordinate should be absolute metres so shader patterns run seamlessly
  // across chunk borders.
  _ribbon(chunk, ranges, vertFn, uvFn, attrFns) {
    const posArr = [], uvArr = [], idxArr = [];
    const attrArrs = (attrFns || []).map(() => []);
    let vi = 0;
    for (const [iA, iB] of ranges) {
      const steps = iB - iA;
      if (steps < 1) continue;
      for (let k = 0; k <= steps; k++) {
        const i = iA + k;
        const [a, b] = vertFn(chunk, i);
        posArr.push(a.x, a.y, a.z, b.x, b.y, b.z);
        const uv = uvFn(chunk, i);
        uvArr.push(uv[0], uv[1], uv[2], uv[3]);
        if (attrFns) {
          for (let f = 0; f < attrFns.length; f++) {
            const av = attrFns[f](chunk, i);
            attrArrs[f].push(av[0], av[1]);
          }
        }
      }
      for (let k = 0; k < steps; k++) {
        const base = vi + k * 2;
        idxArr.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
      }
      vi += (steps + 1) * 2;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(posArr, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uvArr, 2));
    const names = ['aCurv', 'aWarn'];
    attrArrs.forEach((arr, f) => g.setAttribute(names[f] || 'aAttr' + f, new THREE.Float32BufferAttribute(arr, 1)));
    g.setIndex(idxArr);
    // Custom ribbon shaders read position/UV only; normals are unused.
    return g;
  }

  // A bore mouth is a piece of building, not a free-standing frame. The
  // opening stays empty while piers, side wings, upper floors and a roof cap
  // surround it. Each material is instanced, keeping the extra architecture to
  // three draw calls per mouth.
  _portal(chunk, i, add) {
    const p = chunk.pos[i], r = chunk.right[i], u = chunk.up[i], q = chunk.quat[i];
    const w = chunk.width[i] / 2 + 3;
    const masses = [], trims = [], windows = [], footprints = [];
    const put = (bucket, lat, up, sx, sy, sz) => {
      const pos = p.clone().addScaledVector(r, lat).addScaledVector(u, up);
      const m = new THREE.Matrix4().compose(pos, q, new THREE.Vector3(sx, sy, sz));
      bucket.push(m);
      // Conservative world AABB of the oriented unit box, used only for
      // keeping ordinary city masses out of the portal facade.
      const e = m.elements;
      footprints.push({
        x: e[12], yC: e[13], z: e[14],
        w: Math.abs(e[0]) + Math.abs(e[4]) + Math.abs(e[8]),
        h: Math.abs(e[1]) + Math.abs(e[5]) + Math.abs(e[9]),
        d: Math.abs(e[2]) + Math.abs(e[6]) + Math.abs(e[10]),
      });
    };
    const wing = 30;
    const outer = w + 4 + wing;
    // The original clear cross-section: inner pier edges are at +/-w and the
    // lintel/sill leave the bore's 14 m height untouched.
    put(masses, -(w + 4), 6, 8, 26, 7);
    put(masses, w + 4, 6, 8, 26, 7);
    put(masses, 0, 19, w * 2 + 16, 6, 7);
    put(masses, 0, -7, w * 2 + 16, 6, 7);
    // Surrounding mass makes the mouth read as an opening cut through a block.
    put(masses, -(w + 4 + wing / 2), 7, wing, 30, 10);
    put(masses, w + 4 + wing / 2, 7, wing, 30, 10);
    put(masses, 0, 34, outer * 2, 24, 10);
    put(masses, 0, 47, outer * 1.7, 2, 12);
    // Recessed-looking facade bands and lit window insets, all above or beside
    // the opening rather than across the racing surface.
    put(trims, -(w + 0.5), 6, 0.5, 22, 7.6);
    put(trims, w + 0.5, 6, 0.5, 22, 7.6);
    put(trims, 0, 16.2, w * 2 + 1, 0.45, 7.6);
    for (const side of [-1, 1]) {
      for (let floor = 0; floor < 3; floor++) {
        put(windows, side * (w + 15), 28 + floor * 6, 10, 2.1, 10.5);
      }
      put(windows, side * (w + 15), 8, 10, 2.1, 10.5);
      put(windows, side * (w + 15), 14, 10, 2.1, 10.5);
    }
    for (let floor = 0; floor < 3; floor++) {
      put(windows, 0, 28 + floor * 6, 12, 2.1, 10.5);
    }
    const makeInst = (mat, matrices, occluder = false) => {
      if (!matrices.length) return;
      const inst = new THREE.InstancedMesh(this.boxGeo, mat, matrices.length);
      matrices.forEach((m, index) => inst.setMatrixAt(index, m));
      inst.instanceMatrix.needsUpdate = true;
      inst.computeBoundingSphere();
      if (occluder) inst.layers.enable(1);
      add(inst);
    };
    makeInst(this.portalMat, masses, true);
    makeInst(this.portalTrimMat, trims);
    makeInst(this.portalWindowMat, windows);
    return footprints;
  }

  _solidRanges(chunk) {
    // inclusive station ranges [iA, iB]
    const ranges = [];
    let start = -1;
    for (let i = 0; i <= CHUNK_ST; i++) {
      const solid = i < CHUNK_ST && chunk.solid[i];
      if (solid && start < 0) start = i;
      if (!solid && start >= 0) {
        if (i - 1 > start) ranges.push([start, i - 1]);
        start = -1;
      }
    }
    return ranges;
  }

  // Seal the deck slab's cross-section at a cut edge: surface, fascia and
  // underside all stop at a jump gap, leaving the slab open so you can look
  // inside it. One quad per cut, in the plane of the frame's right/up.
  _capGeo(chunk, i) {
    const p = chunk.pos[i], r = chunk.right[i], u = chunk.up[i];
    const w = chunk.width[i] / 2 + DECK_M;
    const a = p.clone().addScaledVector(r, -w);
    const b = p.clone().addScaledVector(r, w);
    const c = b.clone().addScaledVector(u, -SKIRT_H);
    const d = a.clone().addScaledVector(u, -SKIRT_H);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([
      a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z,
      a.x, a.y, a.z, c.x, c.y, c.z, d.x, d.y, d.z,
    ], 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 1, 1, 1, 1, 0, 0, 1, 1, 0, 0, 0], 2));
    return g;
  }

  // ---------------------------------------------------------------- attach
  attach(scene, track, chunk) {
    const k = chunk.k;
    if (this.chunks.has(k)) return null;
    const rnd = mulberry32((track.seed ^ Math.imul(k + 1, 0x9e3779b1)) >>> 0);
    const group = new THREE.Group();
    const rec = { k, group, geos: [], blds: [], hashEnts: [], bannerMat: null };
    this.chunks.set(k, rec);
    const add = (mesh) => { group.add(mesh); return mesh; };
    const keepGeo = (g) => { rec.geos.push(g); return g; };

    const sAt = (i) => chunk.s0 + i * DS;

    // ---- tunnel bore: phosphor-lit tube around the ribbon where the route
    // dips through the city. Find the actual zone overlapping this chunk, not
    // just the zone at its midpoint, and put portals only at real mouths.
    const tun = tunnelZoneInRange(chunk.s0, chunk.s1);
    const portalFootprints = [];
    let tunRange = null;
    if (tun) {
      const i0 = clamp(Math.ceil((Math.max(tun[0], chunk.s0) - chunk.s0) / DS), 0, CHUNK_ST);
      const i1 = clamp(Math.floor((Math.min(tun[1], chunk.s1) - chunk.s0) / DS), 0, CHUNK_ST - 1);
      if (i1 - i0 > 8) tunRange = [i0, i1];
    }
    if (tunRange) {
      const WH = 14;
      const halfW = (c, i) => c.width[i] / 2 + 3;
      const wall = (side) => (c, i) => {
        const p = c.pos[i], r = c.right[i], u = c.up[i], w = halfW(c, i);
        return [
          p.clone().addScaledVector(r, side * w).addScaledVector(u, -4),
          p.clone().addScaledVector(r, side * w).addScaledVector(u, WH),
        ];
      };
      const ceil = (side) => (c, i) => {
        const p = c.pos[i], r = c.right[i], u = c.up[i], w = halfW(c, i);
        return [
          p.clone().addScaledVector(r, side * w).addScaledVector(u, WH),
          p.clone().addScaledVector(u, WH + 2),
        ];
      };
      const strip = (side) => (c, i) => {
        const p = c.pos[i], r = c.right[i], u = c.up[i], w = halfW(c, i) - 0.25;
        return [
          p.clone().addScaledVector(r, side * w).addScaledVector(u, 6.0),
          p.clone().addScaledVector(r, side * w).addScaledVector(u, 5.1),
        ];
      };
      const cstrip = (c, i) => {
        const p = c.pos[i], r = c.right[i], u = c.up[i];
        return [
          p.clone().addScaledVector(u, WH + 2).addScaledVector(r, -1.5),
          p.clone().addScaledVector(u, WH + 2).addScaledVector(r, 1.5),
        ];
      };
      // bore floor: a jump gap inside the bore must show the bore bed, not
      // the street underneath
      const floor = (c, i) => {
        const p = c.pos[i], r = c.right[i], u = c.up[i], w = halfW(c, i);
        return [
          p.clone().addScaledVector(r, -w).addScaledVector(u, -4),
          p.clone().addScaledVector(r, w).addScaledVector(u, -4),
        ];
      };
      const uvFn = (c, i) => [sAt(i), 0, sAt(i), 1];
      for (const f of [wall(-1), wall(1), ceil(-1), ceil(1), floor]) {
        add(new THREE.Mesh(keepGeo(this._ribbon(chunk, [tunRange], f, uvFn)), this.tunnelMat));
      }
      for (const f of [strip(-1), strip(1), cstrip]) {
        add(new THREE.Mesh(keepGeo(this._ribbon(chunk, [tunRange], f, uvFn)), this.phosMat));
      }
      // Portals belong at the zone's actual mouths. A long bore crossing a
      // chunk boundary must not grow a decorative portal in mid-tunnel.
      if (tun[0] >= chunk.s0 && tun[0] < chunk.s1) {
        const i = clamp(Math.round((tun[0] - chunk.s0) / DS), 0, CHUNK_ST - 1);
        portalFootprints.push(...this._portal(chunk, i, add));
      }
      if (tun[1] > chunk.s0 && tun[1] <= chunk.s1) {
        const i = clamp(Math.round((tun[1] - chunk.s0) / DS), 0, CHUNK_ST - 1);
        portalFootprints.push(...this._portal(chunk, i, add));
      }
    }

    // ---- surface + walls over solid ranges
    const solidRanges = this._solidRanges(chunk);
    if (solidRanges.length) {
      const surfGeo = keepGeo(this._ribbon(chunk, solidRanges,
        (c, i) => {
          const p = c.pos[i], r = c.right[i], w = c.width[i] / 2 + DECK_M;
          return [p.clone().addScaledVector(r, -w), p.clone().addScaledVector(r, w)];
        },
        (c, i) => {
          // uv ±1 lands on the rail line; the deck edge (and its verge) runs
          // past it, so the shader can paint outside the rails
          const k = (c.width[i] / 2 + DECK_M) / (c.width[i] / 2);
          return [sAt(i), -k, sAt(i), k];
        },
        [
          (c, i) => [c.curv[i], c.curv[i]],
          (c, i) => [c.warn[i], c.warn[i]],
        ]
      ));
      add(new THREE.Mesh(surfGeo, this.surfMat));

      // fascia + underside: the deck reads as a solid structure from
      // trackside cams instead of a paper ribbon
      for (const side of [-1, 1]) {
        const skirtGeo = keepGeo(this._ribbon(chunk, solidRanges,
          (c, i) => {
            const p = c.pos[i], r = c.right[i], u = c.up[i], w = c.width[i] / 2 + DECK_M;
            const top = p.clone().addScaledVector(r, side * w);
            return [top, top.clone().addScaledVector(u, -SKIRT_H)];
          },
          (c, i) => [sAt(i), 1, sAt(i), 0]
        ));
        add(new THREE.Mesh(skirtGeo, this.skirtMat));
      }
      const botGeo = keepGeo(this._ribbon(chunk, solidRanges,
        (c, i) => {
          const p = c.pos[i], r = c.right[i], u = c.up[i], w = c.width[i] / 2 + DECK_M;
          const l = p.clone().addScaledVector(r, -w).addScaledVector(u, -SKIRT_H);
          const rr = p.clone().addScaledVector(r, w).addScaledVector(u, -SKIRT_H);
          return [l, rr];
        },
        (c, i) => [sAt(i), 0, sAt(i), 0]
      ));
      add(new THREE.Mesh(botGeo, this.skirtMat));

      for (const side of [-1, 1]) {
        const wallGeo = keepGeo(this._ribbon(chunk, solidRanges,
          (c, i) => {
            const p = c.pos[i], r = c.right[i], u = c.up[i], w = c.width[i] / 2;
            const base = p.clone().addScaledVector(r, side * w);
            return [base, base.clone().addScaledVector(u, WALL_H)];
          },
          (c, i) => [sAt(i), 0, sAt(i), 1]
        ));
        add(new THREE.Mesh(wallGeo, this.wallMat));
      }

      // caps at every cut edge: only ends that border a gap, since chunk
      // boundaries always continue into the neighbouring slab
      for (const [iA, iB] of solidRanges) {
        if (iA > 0) add(new THREE.Mesh(keepGeo(this._capGeo(chunk, iA)), this.skirtMat));
        if (iB < CHUNK_ST - 1) add(new THREE.Mesh(keepGeo(this._capGeo(chunk, iB)), this.skirtMat));
      }
    }

    // ---- boost pads
    for (const pad of chunk.pads) {
      const i0 = clamp(Math.ceil((pad.s0 - chunk.s0) / DS), 0, CHUNK_ST - 1);
      const i1 = clamp(Math.floor((pad.s1 - chunk.s0) / DS), 0, CHUNK_ST - 1);
      if (i1 <= i0) continue;
      const geo = keepGeo(this._ribbon(chunk, [[i0, i1]],
        (c, i) => {
          const p = c.pos[i], r = c.right[i], u = c.up[i];
          return [
            p.clone().addScaledVector(r, pad.t0).addScaledVector(u, 0.07),
            p.clone().addScaledVector(r, pad.t1).addScaledVector(u, 0.07),
          ];
        },
        (c, i) => {
          const along = clamp((sAt(i) - pad.s0) / (pad.s1 - pad.s0), 0, 1);
          return [along, 0, along, 1];
        }
      ));
      add(new THREE.Mesh(geo, this.padMat));
    }

    // ---- gantries every ~420 m (global alignment)
    const gateEvery = 420;
    let gs = Math.ceil((chunk.s0 - gateEvery / 2) / gateEvery) * gateEvery + gateEvery / 2;
    for (; gs < chunk.s1; gs += gateEvery) {
      const i = clamp(Math.round((gs - chunk.s0) / DS), 0, CHUNK_ST - 1);
      add(this._gantry(chunk, i, null));
    }

    // ---- district boundary gantry with a name banner
    if (chunk.boundary) {
      const i = clamp(Math.round((chunk.boundary.s - chunk.s0) / DS), 0, CHUNK_ST - 1);
      const mat = new THREE.MeshBasicMaterial({ map: bannerTexture(chunk.boundary.name), toneMapped: false, side: THREE.DoubleSide });
      rec.bannerMat = mat;
      add(this._gantry(chunk, i, mat));
    }

    // ---- pylons under the ribbon (global 44-station alignment)
    {
      const mats = [];
      const n0 = chunk.nAbs0;
      let n = n0 + ((44 - (n0 % 44)) % 44);
      for (; n < n0 + CHUNK_ST; n += 44) {
        const i = n - n0;
        if (!chunk.solid[i]) continue;   // nothing to carry inside a jump gap
        const p = chunk.pos[i];
        const h = p.y - GRID_Y;
        if (h < 6) continue;
        _m4.compose(_pv.set(p.x, p.y - h / 2 - 0.6, p.z), _q, _sc.set(1.5, h, 1.5));
        mats.push(_m4.clone());
      }
      if (mats.length) {
        const inst = new THREE.InstancedMesh(this.boxGeo, this.pylonMat, mats.length);
        mats.forEach((m, i) => inst.setMatrixAt(i, m));
        inst.instanceMatrix.needsUpdate = true;
        // Instance matrices are world-space; conservative bounds let the
        // renderer cull offscreen chunks without hand-maintained bounds.
        inst.computeBoundingSphere();
        add(inst);
      }
    }

    // ---- city: four tiers + close passes against the corridor
    const blds = this._city(chunk, track, rnd, portalFootprints);
    rec.blds = blds;
    if (blds.length) {
      const inst = new THREE.InstancedMesh(this.boxGeo, this.cityMat, blds.length);
      blds.forEach((b, i) => {
        _m4.compose(_pv.set(b.x, b.yC, b.z), _q, _sc.set(b.w, b.h, b.d));
        inst.setMatrixAt(i, _m4);
        b.inst = inst; b.idx = i;
      });
      inst.instanceMatrix.needsUpdate = true;
      inst.computeBoundingSphere();
      inst.layers.enable(1); // occluder set for the shaft depth prepass
      add(inst);
      // register in the threat hash (expanded by 50 m so late track finds them)
      blds.forEach((b) => {
        const cx0 = Math.floor((b.x - b.w / 2 - 50) / BCELL), cx1 = Math.floor((b.x + b.w / 2 + 50) / BCELL);
        const cz0 = Math.floor((b.z - b.d / 2 - 50) / BCELL), cz1 = Math.floor((b.z + b.d / 2 + 50) / BCELL);
        for (let cx = cx0; cx <= cx1; cx++) {
          for (let cz = cz0; cz <= cz1; cz++) {
            const key = cx + ',' + cz;
            let arr = this._bHash.get(key);
            if (!arr) this._bHash.set(key, (arr = []));
            const ent = { b, rec, key };
            arr.push(ent);
            rec.hashEnts.push(ent);
          }
        }
      });
    }

    // ---- light blades: shafts standing in the canyon gaps, their shadow
    // bands swept across the walls and floor by cityFrag/gridFrag
    {
      const smats = [];
      const smeta = [];
      const fr01 = (v) => v - Math.floor(v);
      const d = new THREE.Object3D();
      for (let i = 8; i < CHUNK_ST; i += 16) {
        for (const side of [1, -1]) {
          if (rnd() < 0.35) continue;
          const p = chunk.pos[i];
          const rx = chunk.right[i];
          // half hug the corridor (read from the chase cam), half stand deep
          const edge = rnd() < 0.5;
          const off = edge ? chunk.width[i] / 2 + 7 + rnd() * 10
                           : chunk.width[i] / 2 + 30 + rnd() * 40;
          const px = p.x + rx.x * side * off, pz = p.z + rx.z * side * off;
          const hgt = 120 + rnd() * 140;
          // near-vertical: the beams climb out of the canyon floor
          d.rotation.set((rnd() - 0.5) * 0.10, rnd() * Math.PI, (rnd() - 0.5) * 0.10);
          d.position.set(px, GRID_Y + hgt / 2 - 4, pz);
          const rad = 4 + rnd() * 6;
          d.scale.set(rad, hgt, rad);
          d.updateMatrix();
          smats.push(d.matrix.clone());
          smeta.push({ x: px, z: pz, r: rad, ph: fr01(px * 0.131 + pz * 0.071) * 6.283 });
        }
      }
      if (smats.length) {
        rec.shafts = smeta;
        const inst = new THREE.InstancedMesh(this.shaftGeo, this.shaftMat, smats.length);
        smats.forEach((m, i) => inst.setMatrixAt(i, m));
        inst.instanceMatrix.needsUpdate = true;
        inst.computeBoundingSphere();
        inst.renderOrder = 6;
        add(inst);
      }
    }

    // ---- megaboards + building-face ads (global 190 m board alignment)
    {
      const ads = [];
      const frames = [];
      const adMeta = [];
      const dummy = new THREE.Object3D();
      const boardEvery = 190;
      for (let j = Math.floor(chunk.s0 / boardEvery); (j + 1) * boardEvery <= chunk.s1 + boardEvery; j++) {
        const s = j * boardEvery + boardEvery / 2;
        if (s < chunk.s0 || s >= chunk.s1) continue;
        const i = clamp(Math.round((s - chunk.s0) / DS), 0, CHUNK_ST - 1);
        const side = j % 2 === 0 ? 1 : -1;
        const w = 26 + rnd() * 16, h = 11 + rnd() * 6;
        const p = chunk.pos[i].clone()
          .addScaledVector(chunk.right[i], side * (chunk.width[i] / 2 + 16))
          .addScaledVector(chunk.up[i], 11 + rnd() * 7);
        // the board stands clear of the city: skip the slot if a corridor
        // block already occupies the street behind it
        const vx = chunk.pos[i].x - p.x, vz = chunk.pos[i].z - p.z;
        const vl = Math.hypot(vx, vz) || 1;
        const brx = -vz / vl, brz = vx / vl;   // board width axis in plan
        const boardHit = [0, -w / 2, w / 2].some((o) => {
          const qx = p.x + brx * o, qz = p.z + brz * o;
          return blds.some((b2) =>
            Math.abs(qx - b2.x) < b2.w / 2 + 0.6 && Math.abs(qz - b2.z) < b2.d / 2 + 0.6);
        });
        if (boardHit) continue;
        dummy.position.copy(p);
        dummy.lookAt(chunk.pos[i].x, p.y - 3, chunk.pos[i].z);
        dummy.scale.set(w, h, 1);
        dummy.updateMatrix();
        const info = adStyleInfo(p.x, p.y, p.z);
        ads.push({ m: dummy.matrix.clone(), col: info });
        if (info) {
          const nx = chunk.pos[i].x - p.x, nz = chunk.pos[i].z - p.z;
          const nl = Math.hypot(nx, nz) || 1;
          adMeta.push({ p: p.clone(), q: dummy.quaternion.clone(), w, h, nx: nx / nl, nz: nz / nl, int: 1.8, col: info });
        }
        // legs down to the street + a back panel: built structures, not floating panels
        const e = dummy.matrix.elements;
        const rx = e[0], rz = e[2];
        const n = chunk.pos[i].clone().sub(p); n.y = 0; n.normalize();
        const legLen = p.y - h / 2 - GRID_Y;
        for (const sx of [-1, 1]) {
          dummy.rotation.set(0, 0, 0);
          dummy.position.set(p.x + rx * sx * w * 0.35, GRID_Y + legLen / 2, p.z + rz * sx * w * 0.35);
          dummy.scale.set(1.2, legLen, 1.2);
          dummy.updateMatrix();
          frames.push(dummy.matrix.clone());
        }
        dummy.rotation.set(0, Math.atan2(n.x, n.z), 0);
        dummy.position.set(p.x - n.x * 0.9, p.y, p.z - n.z * 0.9);
        dummy.scale.set(w + 2.4, h + 2.4, 0.7);
        dummy.updateMatrix();
        frames.push(dummy.matrix.clone());
      }
      // faces of corridor buildings turned toward the track
      for (const b of blds) {
        if (rnd() > 0.16) continue;
        const c = track.clearance(b.x, b.z);
        if (c.d < 130 || c.d > 520) continue;
        // direction from building to the nearest track point (recomputed cheaply)
        let bx = 0, bz = 0, bd = Infinity;
        for (let i = 0; i < CHUNK_ST; i += 8) {
          const p = chunk.pos[i];
          const d = (p.x - b.x) ** 2 + (p.z - b.z) ** 2;
          if (d < bd) { bd = d; bx = p.x; bz = p.z; }
        }
        const dist = Math.sqrt(bd) || 1;
        const dirX = (bx - b.x) / dist, dirZ = (bz - b.z) / dist;
        // flush mount: buildings are axis-aligned boxes, so walk the ray from
        // the centre out to the face it leaves through and stand the sign on
        // that face, outward along its normal — on the outside of the wall,
        // never embedded in it (offsetting by depth/2 along an arbitrary
        // diagonal put half the signs inside the building)
        const hw = b.w / 2, hd = b.d / 2;
        const tx = hw / Math.max(Math.abs(dirX), 1e-4);
        const tz = hd / Math.max(Math.abs(dirZ), 1e-4);
        const fnx = tx < tz ? Math.sign(dirX) : 0;
        const fnz = tx < tz ? 0 : Math.sign(dirZ);
        // the face a sign stands on runs along the OTHER box axis: clamping
        // the width against b.w while standing on a z-face hung signs over
        // the corner
        const fw = fnx !== 0 ? b.d : b.w;
        if (fw < 12) continue;
        let w, h, yC;
        const px = b.x + fnx * (hw + 1.4);
        const pz = b.z + fnz * (hd + 1.4);
        // archetypes: a landscape ad, a tower running up the face, or a
        // marquee band near the top — the dot matrix reads at any aspect
        const roll = rnd();
        if (roll < 0.26 && b.h > 55) {
          w = Math.min(5.5 + rnd() * 4, fw - 5);
          h = b.h * (0.5 + rnd() * 0.32);
          yC = b.yC - b.h / 2 + 3 + h / 2;   // foot near the street
        } else if (roll < 0.42 && fw > 30) {
          w = fw - 6 - rnd() * 8;
          h = 4 + rnd() * 3;
          yC = b.yC + b.h * (0.22 + rnd() * 0.16);
        } else {
          w = Math.min(18 + rnd() * 18, fw - 6);
          h = Math.min(8 + rnd() * 8, Math.max(5, b.h * 0.38));
          yC = b.yC + b.h * 0.3;
        }
        // corner guard: blocks overlap each other in this city, so a sign
        // edge can still land inside a neighbour — halve once, else drop it
        const tanx = fnz, tanz = -fnx;
        const inside = (qx, qz) => blds.some((o) => o !== b &&
          Math.abs(qx - o.x) < o.w / 2 + 0.5 && Math.abs(qz - o.z) < o.d / 2 + 0.5);
        const edgeHit = (ww) =>
          inside(px + tanx * ww / 2, pz + tanz * ww / 2) ||
          inside(px - tanx * ww / 2, pz - tanz * ww / 2);
        if (inside(px, pz)) continue;
        if (edgeHit(w)) {
          w *= 0.5;
          if (edgeHit(w)) continue;
        }
        dummy.position.set(px, yC, pz);
        dummy.rotation.set(0, Math.atan2(fnx, fnz), 0);
        dummy.scale.set(w, h, 1);
        dummy.updateMatrix();
        const info2 = adStyleInfo(px, yC, pz);
        ads.push({ m: dummy.matrix.clone(), col: info2 });
        if (info2) {
          adMeta.push({ p: dummy.position.clone(), q: dummy.quaternion.clone(), w, h, nx: dirX, nz: dirZ, int: 1.4, col: info2 });
        }
      }
      if (ads.length) {
        const inst = new THREE.InstancedMesh(this.planeGeo, this.adMat, ads.length);
        // per-instance palette: dead boards carry black (the shader paints
        // them dark glass), live boards the very colour their halo and street
        // spill pool use — content and glow cannot disagree
        const cc = new THREE.Color();
        ads.forEach((e, i) => {
          inst.setMatrixAt(i, e.m);
          if (e.col) cc.setRGB(e.col[0], e.col[1], e.col[2]);
          else cc.setRGB(0, 0, 0);
          inst.setColorAt(i, cc);
        });
        inst.instanceMatrix.needsUpdate = true;
        if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
        inst.computeBoundingSphere();
        add(inst);
      }
      // halo in each board's own colour, plus its spill into the light pools
      if (adMeta.length) {
        rec.ads = adMeta.map((m) => ({
          x: m.p.x - m.nx * 3, y: m.p.y, z: m.p.z - m.nz * 3,
          int: m.int, r: m.col[0], g: m.col[1], b: m.col[2],
        }));
        if (!HASH_NOHALO) {
          const ginst = new THREE.InstancedMesh(this.planeGeo, this.adGlowMat, adMeta.length);
          const gm = new THREE.Matrix4(), gs = new THREE.Vector3(), gp = new THREE.Vector3();
          adMeta.forEach((m, i) => {
            gp.set(m.p.x - m.nx * 0.35, m.p.y, m.p.z - m.nz * 0.35);
            gs.set(m.w * 2.6, m.h * 2.6, 1);
            gm.compose(gp, m.q, gs);
            ginst.setMatrixAt(i, gm);
            ginst.setColorAt(i, new THREE.Color(m.col[0], m.col[1], m.col[2]));
          });
          ginst.instanceMatrix.needsUpdate = true;
          if (ginst.instanceColor) ginst.instanceColor.needsUpdate = true;
          ginst.computeBoundingSphere();
          ginst.renderOrder = 5;
          add(ginst);
        }
      }
      if (frames.length) {
        const inst = new THREE.InstancedMesh(this.boxGeo, this.frameMat, frames.length);
        frames.forEach((m, i) => inst.setMatrixAt(i, m));
        inst.instanceMatrix.needsUpdate = true;
        inst.computeBoundingSphere();
        add(inst);
      }
    }

    // ---- holograms: solid 3D projections — one over the ribbon, often one
    // over the city; big and bright enough to read as landmarks
    if (!HASH_NOHOLO) {
      const spawn = (pos, sz) => {
        // one style value per hologram, fed to form + halo + spill: they
        // cannot drift apart because they read the same number
        const st = holoStyle(pos.x, pos.y, pos.z);
        const fm = this.holoMat.clone();
        fm.uniforms.uTime = this.holoMat.uniforms.uTime;
        fm.uniforms.uSeed.value = st.s;
        const m = new THREE.Mesh(
          HOLO_GEOS[Math.floor(rnd() * HOLO_GEOS.length)], fm);
        m.position.copy(pos);
        m.rotation.y = rnd() * Math.PI;
        m.scale.setScalar(sz);
        m.frustumCulled = false;
        add(m);
        // the same glow pair billboards get: a halo around the form, and its
        // colour pooled onto the city and street from the spill uniforms
        const gm = this.holoGlowMat.clone();
        gm.uniforms.uTime = this.holoGlowMat.uniforms.uTime;
        gm.uniforms.uSeed.value = st.s;
        const glow = new THREE.Mesh(this.planeGeo, gm);
        glow.position.copy(pos);
        glow.scale.setScalar(sz * 2.6);
        glow.frustumCulled = false;
        glow.renderOrder = 5;
        add(glow);
        (rec.holoMats || (rec.holoMats = [])).push(fm, gm);
        (rec.holoGlows || (rec.holoGlows = [])).push({
          x: pos.x, y: pos.y, z: pos.z, int: 2.6, r: st.col[0], g: st.col[1], b: st.col[2], s: st.s,
        });
      };
      const mid = CHUNK_ST >> 1;
      // no projection over the ribbon inside a bore — the shell would eat it
      if (!tunRange) {
        spawn(chunk.pos[mid].clone().add(new THREE.Vector3(0, 26 + rnd() * 18, 0)),
          16 + rnd() * 12);
      }
      if (rnd() < 0.5) {
        const i = Math.floor(rnd() * CHUNK_ST);
        const off = 120 + rnd() * 260;
        const side = rnd() < 0.5 ? 1 : -1;
        const p = chunk.pos[i].clone().addScaledVector(chunk.right[i], side * off);
        p.y = GRID_Y + 70 + rnd() * 100;
        spawn(p, 18 + rnd() * 14);
      }
    }

    // ---- real city lights: one or two sources per chunk at street level
    // near the corridor. Each is a flickering point of light that pools onto
    // nearby facades and street (shader-side falloff + normal alignment, so
    // it is occluded by the city in the way real light is), a soft
    // billboarded column rising from its mouth, and a core glow. Few but
    // real — the city's depth buffer and the falloff radius do the rest.
    rec.lights = [];
    {
      const addLight = (pos, col, diam, h, int, s) => {
        // volumetric-feeling cone: soft where it faces the camera, tapered at
        // both ends, and real geometry — the city occludes it like any object
        const coneMat = this.coneGlowMat.clone();
        coneMat.uniforms.uColor.value.copy(col);
        const cone = new THREE.Mesh(this.coneGeo, coneMat);
        cone.position.copy(pos);
        cone.scale.set(diam / 2, h, diam / 2);
        group.add(cone);
        const sprMat = new THREE.SpriteMaterial({
          map: this.glowTex, color: col, transparent: true, opacity: 0.8,
          blending: THREE.AdditiveBlending, depthWrite: false, fog: false,
        });
        const sprite = new THREE.Sprite(sprMat);
        sprite.position.copy(pos).add(new THREE.Vector3(0, 2, 0));
        sprite.scale.set(s, s * 1.35, 1);
        group.add(sprite);
        rec.lights.push({
          pos, col, sprMat, coneMat,
          int, spd: 0.5 + rnd() * 0.9, ph: rnd() * 6.28,
        });
      };

      // street lights: a cluster per chunk at street level near the corridor
      const nL = 2 + Math.floor(rnd() * 3);
      for (let n = 0; n < nL; n++) {
        const i = Math.floor(rnd() * CHUNK_ST);
        const side = rnd() < 0.5 ? 1 : -1;
        const off = 30 + rnd() * 50;
        const pos = new THREE.Vector3(
          chunk.pos[i].x + chunk.right[i].x * side * off,
          GRID_Y + 1.5,
          chunk.pos[i].z + chunk.right[i].z * side * off
        );
        const roll = rnd();
        const col = new THREE.Color(
          roll < 0.7 ? 1.0 : roll < 0.9 ? 0.30 : 0.95,
          roll < 0.7 ? 0.52 : roll < 0.9 ? 0.80 : 0.25,
          roll < 0.7 ? 0.20 : roll < 0.9 ? 0.75 : 0.20
        );
        // cap the column below the local ribbon: a street light whose column
        // pokes past the track line reads as a floater from the chase cam
        const ty = track.clearance(pos.x, pos.z).ty;
        const hCol = clamp(ty - GRID_Y - 25 - rnd() * 60, 50, 140);
        addLight(pos, col, 10 + rnd() * 8, hCol, 2.4 + rnd() * 1.2, 6 + rnd() * 6);
      }

      // facade lamps: anchored sources at eye level — a sconce glow mounted
      // on a corridor-facing facade, so there is light beside the track
      // without anything floating free of a structure
      const nLamps = 1 + (rnd() < 0.5 ? 1 : 0);
      for (let n = 0; n < nLamps; n++) {
        for (let tries = 0; tries < 20; tries++) {
          const b = blds[Math.floor(rnd() * blds.length)];
          const c = track.clearance(b.x, b.z);
          if (c.d < 40 || c.d > 300 || b.h < 50) continue;
          const nx = (c.px - b.x) / (c.d || 1), nz = (c.pz - b.z) / (c.d || 1);
          const half = (Math.abs(nx) * b.w + Math.abs(nz) * b.d) / 2 + 1.2;
          const pos = new THREE.Vector3(
            b.x + nx * half,
            b.yC + (rnd() - 0.3) * b.h * 0.5,
            b.z + nz * half
          );
          const roll = rnd();
          const col = new THREE.Color(
            roll < 0.65 ? 1.0 : roll < 0.85 ? 0.35 : 0.95,
            roll < 0.65 ? 0.55 : roll < 0.85 ? 0.8 : 0.25,
            roll < 0.65 ? 0.22 : roll < 0.85 ? 0.75 : 0.2
          );
          addLight(pos, col, 5 + rnd() * 4, 16 + rnd() * 24, 2.2 + rnd() * 1.0, 6 + rnd() * 5);
          break;
        }
      }
    }

    // ---- horizontal strip lights on corridor-facing facades: big mounted
    // fixtures — a thick bright bar on two posts — with line-segment pools so
    // the wash runs along the facade instead of ringing a point
    rec.strips = [];
    if (rnd() < 0.85 && blds.length) {
      for (let tries = 0; tries < 24; tries++) {
        const b = blds[Math.floor(rnd() * blds.length)];
        const c = track.clearance(b.x, b.z);
        if (c.d < 50 || c.d > 260 || b.h < 60) continue;
        const nx = (c.px - b.x) / (c.d || 1), nz = (c.pz - b.z) / (c.d || 1);
        const half = (Math.abs(nx) * b.w + Math.abs(nz) * b.d) / 2 + 0.5;
        const len = 24 + rnd() * 24;
        const by = b.yC + (rnd() - 0.25) * b.h * 0.45;
        const cx = b.x + nx * half, cz = b.z + nz * half;
        const tx = -nz, tz = nx;
        const roll = rnd();
        const col = new THREE.Color(
          roll < 0.6 ? 1.0 : roll < 0.85 ? 0.35 : 0.95,
          roll < 0.6 ? 0.5 : roll < 0.85 ? 0.8 : 0.25,
          roll < 0.6 ? 0.18 : roll < 0.85 ? 0.75 : 0.2
        );
        const mat = new THREE.MeshBasicMaterial({ color: col, toneMapped: false, transparent: true, opacity: 0.95 });
        const mesh = new THREE.Mesh(this.boxGeo, mat);
        mesh.position.set(cx, by, cz);
        mesh.rotation.y = Math.atan2(-tz, tx);
        mesh.scale.set(len, 1.4, 1.4);
        group.add(mesh);
        // the posts that make it read as a built fixture, not a floating line
        const postLen = 8 + rnd() * 10;
        for (const s of [-1, 1]) {
          const post = new THREE.Mesh(this.boxGeo, this.fixtureMat);
          post.position.set(cx + tx * s * (len / 2 - 1.5), by - 0.7 - postLen / 2, cz + tz * s * (len / 2 - 1.5));
          post.scale.set(1.2, postLen, 1.2);
          group.add(post);
        }
        rec.strips.push({
          pa: new THREE.Vector3(cx - tx * len / 2, by, cz - tz * len / 2),
          pb: new THREE.Vector3(cx + tx * len / 2, by, cz + tz * len / 2),
          mid: new THREE.Vector3(cx, by, cz),
          col, int: 1.3 + rnd() * 0.9, spd: 0.4 + rnd() * 0.8, ph: rnd() * 6.28,
          mat,
        });
        break; // one strip per chunk
      }
    }

    // Chunk transforms are immutable after attachment. Freeze them so the
    // depth and color passes do not recompute identical matrices each frame.
    group.traverse((o) => {
      if (o.isMesh || o.isGroup || o.isSprite) {
        if (o.matrixAutoUpdate) o.updateMatrix();
        o.matrixAutoUpdate = false;
      }
    });
    scene.add(group);
    this._recent.push(rec);
    while (this._recent.length > 3) this._recent.shift();
    return rec;
  }

  _gantry(chunk, i, bannerMat) {
    const grp = new THREE.Group();
    const w = chunk.width[i] / 2 + 2.6;
    for (const sx of [-1, 1]) {
      const post = new THREE.Mesh(this.boxGeo, this.gatePostMat);
      post.scale.set(0.9, 10, 0.9);
      post.position.set(sx * w, 5, 0);
      grp.add(post);
    }
    const beam = new THREE.Mesh(this.boxGeo, this.gateBeamMat);
    beam.scale.set(w * 2 + 0.9, 1.1, 1.1);
    beam.position.set(0, 10.2, 0);
    grp.add(beam);
    if (bannerMat) {
      const banner = new THREE.Mesh(new THREE.PlaneGeometry(w * 2 - 2, 4.6), bannerMat);
      banner.position.set(0, 12.6, 0);
      banner.rotation.y = Math.PI; // face approaching ships
      grp.add(banner);
    }
    grp.position.copy(chunk.pos[i]);
    grp.quaternion.copy(chunk.quat[i]);
    return grp;
  }

  // NYC 1916-zoning setback stacks: towers that recede as they climb — a
  // stack of shrinking boxes instead of one slab. Each step is its own AABB
  // entry, so threat kills, signage and light pools work per step.
  _stack(out, x, z, w, d, h, rnd, accept = null) {
    const segs = h > 260 ? 3 : h > 110 ? 2 : 1;
    const push = (b) => accept ? accept(b) : out.push(b);
    const fr = [];
    let acc = 0;
    for (let i = 0; i < segs; i++) {
      const f = i === 0 ? 0.5 + rnd() * 0.2 : 0.25 + rnd() * 0.2;
      fr.push(f);
      acc += f;
    }
    let cw = w, cd = d, y0 = GRID_Y;
    for (let i = 0; i < segs; i++) {
      const segH = (h * fr[i]) / acc;
      push({ x, yC: y0 + segH / 2, z, w: cw, h: segH, d: cd });
      y0 += segH;
      const shrink = 0.7 + rnd() * 0.18;
      cw *= shrink;
      cd *= shrink;
    }
    // occasional slim penthouse crown above the last setback
    if (segs > 1 && rnd() < 0.55) {
      const ch = h * 0.1;
      push({ x, yC: y0 + ch / 2, z, w: cw * 0.62, h: ch, d: cd * 0.62 });
    }
  }

  // ---------------------------------------------------------------- city tiers
  _city(chunk, track, rnd, portalFootprints = []) {
    const mats = [];   // {x, yC, z, w, h, d}
    const density = track.districtCfgAt((chunk.s0 + chunk.s1) / 2).density
      * (HASH_LOW ? 0.6 : 1);
    const plaza = plazaAt((chunk.s0 + chunk.s1) / 2);

    // corridor polyline (with heights) for wall placement reach
    const pts = [];
    for (let i = 0; i < CHUNK_ST; i += 4) pts.push(chunk.pos[i]);

    // does a box of half-reach (ex, ez) at topY clear the ribbon? Checks the
    // global centreline history, so folds of other stretches count too.
    const clearsRibbon = (x, z, ex, ez, topY) => {
      const c = track.clearance(x, z);
      if (topY < c.ty - 2) return true; // passes under the ribbon
      const dx = c.px - x, dz = c.pz - z;
      const l = Math.hypot(dx, dz) || 1;
      const sup = (Math.abs(dx / l) * ex + Math.abs(dz / l) * ez) / 2;
      // deck edge = width/2 + margin, so keep half the box outside it
      return c.d - sup - c.w / 2 >= 5;
    };

    const addMass = (b, c = null) => {
      // Use the clearance sample already computed by the tier when available;
      // this keeps the tunnel pass from adding another global hash query to
      // every coarse-city candidate.
      if (!tunnelHit(b, track, c) && !footprintHit(b, portalFootprints)) mats.push(b);
    };

    const aabb = (pad) => {
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const p of pts) {
        if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
        if (p.z < minZ) minZ = p.z; if (p.z > maxZ) maxZ = p.z;
      }
      return [minX - pad, maxX + pad, minZ - pad, maxZ + pad];
    };

    // tier 1: coarse brutalist mass to the fog line
    {
      const [x0, x1, z0, z1] = aabb(640);
      for (let x = Math.floor(x0 / 62) * 62; x < x1; x += 62) {
        for (let z = Math.floor(z0 / 62) * 62; z < z1; z += 62) {
          const jx = x + (rnd() - 0.5) * 44;
          const jz = z + (rnd() - 0.5) * 44;
          const c = track.clearance(jx, jz);
          // pockets thin the coarse mass into gaps or pack it into canyon;
          // plaza pockets open the block out almost entirely
          if (rnd() > density * lerp(0.35, 1.1, cityPocket(c.s)) * (plaza ? 0.35 : 1)) continue;
          const r = rnd();
          const h = 40 + r * r * 330 + (r > 0.94 ? 240 : 0);
          const w = 22 + rnd() * 32;
          const dp = 22 + rnd() * 32;
          const topY = GRID_Y + h;
          const faceGap = c.d - Math.hypot(w, dp) / 2;
          if (topY > c.ty - 22 && (faceGap < c.w / 2 + 6 || topY > c.ty + 140)) continue;
          if (h > 90) this._stack(mats, jx, jz, w, dp, h, rnd, (b) => addMass(b, c));
          else addMass({ x: jx, yC: GRID_Y + h / 2, z: jz, w, h, d: dp }, c);
        }
      }
    }

    // tier 2: corridor blocks in the 300 m band hugging the ribbon
    {
      const [x0, x1, z0, z1] = aabb(340);
      for (let x = Math.floor(x0 / 32) * 32; x < x1; x += 32) {
        for (let z = Math.floor(z0 / 32) * 32; z < z1; z += 32) {
          const jx = x + (rnd() - 0.5) * 16;
          const jz = z + (rnd() - 0.5) * 16;
          const c = track.clearance(jx, jz);
          if (c.d > 300) continue;
          // plazas where the city opens, solid block faces in the canyons
          if (rnd() < Math.min(0.95, lerp(0.62, 0.10, cityPocket(c.s)) + (plaza ? 0.3 : 0))) continue;
          const w = 20 + rnd() * 22;
          const dp = 20 + rnd() * 22;
          if (c.d - Math.hypot(w, dp) / 2 < c.w / 2 + 6) continue;
          const h = rnd() < 0.25
            ? 8 + rnd() * rnd() * 30
            : Math.max(14, c.ty - GRID_Y + 28 + rnd() * rnd() * 110);
          if (h > 90) this._stack(mats, jx, jz, w, dp, h, rnd, (b) => addMass(b, c));
          else addMass({ x: jx, yC: GRID_Y + h / 2, z: jz, w, h, d: dp }, c);
        }
      }
    }

    // tier 3: low filler blocks so the floor reads as city, not empty grid
    {
      const [x0, x1, z0, z1] = aabb(640);
      for (let x = Math.floor(x0 / 46) * 46; x < x1; x += 46) {
        for (let z = Math.floor(z0 / 46) * 46; z < z1; z += 46) {
          const jx = x + (rnd() - 0.5) * 20;
          const jz = z + (rnd() - 0.5) * 20;
          const c = track.clearance(jx, jz);
          if (rnd() < Math.min(0.95, lerp(0.72, 0.25, cityPocket(c.s)) + (plaza ? 0.3 : 0))) continue;
          const h = 8 + rnd() * rnd() * 40;
          const w = 24 + rnd() * 30;
          const dp = 24 + rnd() * 30;
          const topY = GRID_Y + h;
          const faceGap = c.d - Math.hypot(w, dp) / 2;
          if (topY > c.ty - 22 && faceGap < c.w / 2 + 5) continue;
          addMass({ x: jx, yC: GRID_Y + h / 2, z: jz, w, h, d: dp }, c);
        }
      }
    }

    // tier 4: canyon walls flanking the ribbon — the corridor always reads
    // built, except where the city opens into gaps and the ribbon runs
    // elevated over open plazas
    for (let i = 0; i < CHUNK_ST; i += 20) {
      for (const side of [1, -1]) {
        if (rnd() < Math.min(0.95, lerp(0.78, 0.16, cityPocket(chunk.s0 + i * DS)) + (plaza ? 0.35 : 0))) continue;
        const w = 24 + rnd() * 22;
        const fp = 22 + rnd() * 26;
        const rx = Math.abs(chunk.right[i].x), rz = Math.abs(chunk.right[i].z);
        const d = chunk.width[i] / 2 + 10 + (rx * fp + rz * w) / 2 + rnd() * 8;
        const px = chunk.pos[i].x + chunk.right[i].x * side * d;
        const pz = chunk.pos[i].z + chunk.right[i].z * side * d;
        const h = Math.max(14, chunk.pos[i].y - GRID_Y + 30 + rnd() * rnd() * 110);
        if (!clearsRibbon(px, pz, fp, w, GRID_Y + h)) continue;
        addMass({ x: px, yC: GRID_Y + h / 2, z: pz, w: fp, h, d: w });
      }
    }

    // deliberate close passes: towers hugging the ribbon for canyon moments,
    // mostly reserved for the packed pockets
    for (let t = 0; t < 3; t++) {
      const i = Math.floor(rnd() * CHUNK_ST);
      for (const side of [1, -1]) {
        if (rnd() < Math.min(0.9, lerp(0.62, 0.10, cityPocket(chunk.s0 + i * DS)) + (plaza ? 0.3 : 0))) continue;
        const fp = 26 + rnd() * 28;
        const rx = Math.abs(chunk.right[i].x), rz = Math.abs(chunk.right[i].z);
        const d = chunk.width[i] / 2 + 12 + (rx + rz) * fp / 2 + rnd() * 8;
        const px = chunk.pos[i].x + chunk.right[i].x * side * d;
        const pz = chunk.pos[i].z + chunk.right[i].z * side * d;
        const h = rnd() < 0.7
          ? chunk.pos[i].y - GRID_Y + 20 + rnd() * 95
          : 8 + rnd() * 20;
        if (!clearsRibbon(px, pz, fp, fp, GRID_Y + h)) continue;
        addMass({ x: px, yC: GRID_Y + h / 2, z: pz, w: fp, h, d: fp });
      }
    }

    // tier 5: spires — rare super-towers two to three times the usual crop,
    // set back from the corridor so they read as skyline landmarks with
    // beacons, never as canyon walls
    {
      const n = rnd() < 0.7 ? 1 : (rnd() < 0.35 ? 2 : 0);
      for (let s = 0; s < n; s++) {
        const i = Math.floor(rnd() * CHUNK_ST);
        const side = rnd() < 0.5 ? 1 : -1;
        const off = 210 + rnd() * 380;
        const px = chunk.pos[i].x + chunk.right[i].x * side * off;
        const pz = chunk.pos[i].z + chunk.right[i].z * side * off;
        const c = track.clearance(px, pz);
        if (c.d < 170) continue;
        const h = 420 + rnd() * 480;
        const w = 30 + rnd() * 26;
        this._stack(mats, px, pz, w, w * (0.7 + rnd() * 0.6), h, rnd, (b) => addMass(b, c));
      }
    }

    return mats;
  }

  // ---------------------------------------------------------------- threats
  // Later-generated track may fold back toward already-placed city. Probe new
  // stations against the building hash and zero out anything in the ribbon's
  // way (buildings passing under the ribbon stay).
  threaten(track, fromSt, toSt) {
    for (let n = fromSt; n < toSt; n += 4) {
      const i = n - track.n0;
      if (i < 0 || i >= track.pos.length) continue;
      const p = track.pos[i];
      const s = n * DS;
      const width = track.widthAt(s);
      const key = Math.floor(p.x / BCELL) + ',' + Math.floor(p.z / BCELL);
      const arr = this._bHash.get(key);
      if (!arr) continue;
      for (const ent of arr) {
        const b = ent.b;
        if (b.dead) continue;
        if (tunnelHitAt(b, p, s, width)) {
          b.dead = true;
          ent.b.inst.setMatrixAt(ent.b.idx, ZERO_M4);
          ent.b.inst.instanceMatrix.needsUpdate = true;
          continue;
        }
        const dx = Math.max(0, Math.abs(p.x - b.x) - b.w / 2);
        const dz = Math.max(0, Math.abs(p.z - b.z) - b.d / 2);
        if (dx * dx + dz * dz > 64) continue;      // 8 m clear: fine
        const topY = b.yC + b.h / 2;
        if (topY < p.y - 18) continue;              // passes under the ribbon
        b.dead = true;
        ent.b.inst.setMatrixAt(ent.b.idx, ZERO_M4);
        ent.b.inst.instanceMatrix.needsUpdate = true;
      }
    }
  }

  // ---------------------------------------------------------------- detach
  detach(scene, k) {
    const rec = this.chunks.get(k);
    if (!rec) return;
    this.chunks.delete(k);
    this._recent = this._recent.filter((r) => r !== rec);
    // Purge each affected hash cell once instead of repeatedly indexOf/splicing
    // the same arrays for every building entry.
    const affected = new Set();
    for (const ent of rec.hashEnts) affected.add(ent.key);
    for (const key of affected) {
      const arr = this._bHash.get(key);
      if (!arr) continue;
      const kept = arr.filter((ent) => ent.rec !== rec);
      if (kept.length) this._bHash.set(key, kept);
      else this._bHash.delete(key);
    }
    scene.remove(rec.group);
    for (const L of rec.lights || []) { L.sprMat.dispose(); L.coneMat.dispose(); }
    for (const S of rec.strips || []) S.mat.dispose();

    // Own per-chunk geometry once, release instance buffers, and leave the
    // factory's shared geometries alive for subsequent chunks.
    const disposed = new Set();
    const disposeGeo = (g) => {
      if (!g || this._sharedGeos.has(g) || disposed.has(g)) return;
      disposed.add(g);
      g.dispose();
    };
    for (const g of rec.geos) disposeGeo(g);
    rec.group.traverse((o) => {
      if (o.isInstancedMesh) o.dispose();
      if (o.geometry) disposeGeo(o.geometry);
    });
    if (rec.bannerMat) { rec.bannerMat.map?.dispose(); rec.bannerMat.dispose(); }
    for (const m of rec.holoMats || []) m.dispose();
  }
}