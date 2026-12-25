import * as THREE from 'three';
import { clamp, damp, lerp, mulberry32, smoothstep } from './util.js';

// debug flags for perf triage on weak machines: #low caps pixel ratio and
// thins the city; #nopool kills the spill pool; see chunks.js for #noholo/#nohalo
const HASH_LOW = location.hash.includes('low');
const HASH_NOPool = location.hash.includes('nopool');

// Blade Runner grade: the city lives in smog. Fog is warm brown haze, denser
// than a clear night, so towers dissolve into light instead of neon edges.
export const FOG_COLOR = 0x3a2412;
export const FOG_DENSITY = 0.0022;
// Custom shaders write gl_FragColor straight into the sRGB drawing buffer —
// three never appends the colorspace chunk to ShaderMaterial — so shader-side
// colors are display-space, and fog handed to them must be raw display
// components. scene.fog (built-in materials) keeps the linear-converted hex.
export const fogColorUniform = () => new THREE.Color().setRGB(0.23, 0.14, 0.08);
const SUN_DIR = new THREE.Vector3(0.28, 0.11, -1).normalize();
const UP = new THREE.Vector3(0, 1, 0);
export const GRID_Y = -78;

// ---------------------------------------------------------------- textures
export function radialTexture(inner = 'rgba(255,255,255,1)', outer = 'rgba(255,255,255,0)') {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(64, 64, 4, 64, 64, 62);
  grad.addColorStop(0, inner);
  grad.addColorStop(1, outer);
  g.fillStyle = grad;
  g.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function signTexture(text, sub, color) {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 160;
  const g = c.getContext('2d');
  g.fillStyle = '#07070f';
  g.fillRect(0, 0, 512, 160);
  g.strokeStyle = color;
  g.lineWidth = 6;
  g.strokeRect(8, 8, 496, 144);
  g.fillStyle = color;
  g.font = 'italic 900 64px Arial, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.shadowColor = color;
  g.shadowBlur = 24;
  g.fillText(text, 256, sub ? 62 : 80);
  if (sub) {
    g.font = '600 26px Arial, sans-serif';
    g.shadowBlur = 8;
    g.fillStyle = '#cfd6ff';
    g.fillText(sub, 256, 118);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export function bannerTexture(name = 'AURORA SPIRE') {
  const c = document.createElement('canvas');
  c.width = 1024; c.height = 256;
  const g = c.getContext('2d');
  g.fillStyle = '#05050c';
  g.fillRect(0, 0, 1024, 256);
  g.strokeStyle = '#ff8c3a';
  g.lineWidth = 8;
  g.strokeRect(10, 10, 1004, 236);
  g.textAlign = 'center';
  g.fillStyle = '#f4e8d8';
  g.shadowColor = '#ff8c3a';
  g.shadowBlur = 30;
  g.font = 'italic 900 96px Arial, sans-serif';
  g.fillText(name, 512, 112);
  g.shadowBlur = 10;
  g.fillStyle = '#ffb300';
  g.shadowColor = '#ffb300';
  g.font = '700 40px Arial, sans-serif';
  g.fillText('ANTIGRAV GRAND PRIX', 512, 190);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// ---------------------------------------------------------------- shaders
const FOG_GLSL = `
  uniform vec3 uFogColor; uniform float uFogDensity;
  vec3 applyFog(vec3 col, vec3 worldPos) {
    float fd = length(worldPos - cameraPosition);
    float f = 1.0 - exp(-pow(fd * uFogDensity, 2.0));
    col = mix(col, uFogColor, clamp(f, 0.0, 1.0));
    // lower-world light haze, per-fragment so it wraps the world with no
    // shell and no cut. Vertical profile: ~full strength at the street,
    // ~20% of that at average ribbon level, fast drop above the ribbon
    float t1 = clamp((worldPos.y + 78.0) / 128.0, 0.0, 1.0);   // floor -> ribbon avg
    float t2 = clamp((worldPos.y - 50.0) / 70.0, 0.0, 1.0);    // ribbon avg -> +120
    float vf = (0.15 + 0.85 * pow(1.0 - t1, 2.2)) * pow(1.0 - t2, 2.6);
    float hd = 1.0 - exp(-fd * 0.0045);
    // the haze is smog, not fog-light: a dark warm murk that eats contrast
    col = mix(col, vec3(0.34, 0.185, 0.098), clamp(vf * hd, 0.0, 0.9));
    // emissive glow pooled in the very bottom of the world: the street level
    // itself reads as lit murk, falling off fast above the first floors
    col += vec3(1.0, 0.60, 0.26) * (vf * vf) * hd * 0.30;
    return col;
  }`;

export const trackVert = `
  varying vec2 vUv; varying vec3 vWorld;
  void main() {
    vUv = uv;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorld = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }`;

// surface variant: carries local curvature + brake-warning per station so the
// fragment shader can paint chevrons, brake boards and apex curbs
export const surfVert = `
  attribute float aCurv; attribute float aWarn;
  varying vec2 vUv; varying vec3 vWorld; varying float vCurv; varying float vWarn;
  void main() {
    vUv = uv;
    vCurv = aCurv;
    vWarn = aWarn;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorld = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }`;

export const trackFrag = `
  varying vec2 vUv; varying vec3 vWorld; varying float vCurv; varying float vWarn;
  uniform float uTime; uniform float uBoost;
  uniform vec3 uLP[10]; uniform vec3 uLC[10]; uniform float uLI[10];
  uniform vec3 uSP[4]; uniform vec3 uSE[4]; uniform vec3 uSC[4]; uniform float uSI[4];
  ${FOG_GLSL}
  void main() {
    // poured concrete: patched slabs, soot grain, expansion joints
    vec3 base = vec3(0.155, 0.145, 0.130);
    float mp = fract(sin(dot(floor(vWorld.xz * 0.15), vec2(12.9898, 78.233))) * 43758.5453);
    base *= 0.78 + 0.45 * mp;
    float n = fract(sin(dot(floor(vWorld.xz * 1.7), vec2(12.9898, 78.233))) * 43758.5453);
    base += n * vec3(0.030, 0.027, 0.022);
    // running pulse along the track (brightens while boosting)
    float pulse = 0.5 + 0.5 * sin(vUv.x * 0.07 - uTime * (3.4 + uBoost * 3.0));
    base *= 1.0 + pulse * (0.06 + uBoost * 0.14);
    // cross grid lines every 10 m: warm painted seams, barely there
    float cx = abs(fract(vUv.x / 10.0) - 0.5);
    base += vec3(0.20, 0.16, 0.11) * smoothstep(0.46, 0.5, cx) * 0.35;
    // speed streaks: dashes racing along the surface, centre-weighted
    float streak = step(0.9, fract(vUv.x / 7.0 - uTime * (1.6 + uBoost * 2.6)));
    float smask = smoothstep(0.95, 0.15, abs(vUv.y));
    base += vec3(0.05, 0.09, 0.10) * streak * smask * (0.15 + uBoost * 0.6);
    // lane lines
    float lane = abs(abs(vUv.y) - 0.5);
    base += vec3(0.16, 0.15, 0.12) * smoothstep(0.03, 0.0, lane) * 0.5;
    // centre dashed line: the one cool accent on the concrete
    float centre = step(abs(vUv.y), 0.018) * step(0.5, fract(vUv.x / 9.0));
    base += vec3(0.0, 0.50, 0.60) * centre * 0.35;
    // ---- corner storytelling ----
    // frame's +right is the ship's LEFT, so curv>0 = left turn: the outside
    // half is the side vUv.y opposite to the turn sign
    float ac = abs(vCurv);
    float sgn = sign(vCurv + 1e-6);
    float cz = smoothstep(0.0032, 0.0075, ac);            // corner zone
    float outer = smoothstep(0.15, 0.75, -sgn * vUv.y);
    float inner = smoothstep(0.15, 0.75, sgn * vUv.y);
    base += vec3(0.12, 0.06, 0.03) * cz * 0.10;           // dust in the racing zone
    // warning chevrons on the outside, flowing toward the apex
    float ch = fract(vUv.x / 7.0 - abs(vUv.y) * 0.5 - uTime * 0.8);
    float chev = smoothstep(0.0, 0.08, ch) * smoothstep(0.26, 0.18, ch);
    base += vec3(1.0, 0.40, 0.10) * chev * cz * outer * 0.7;
    // brake boards: pulsing transverse bands while a corner is ahead
    float wm = smoothstep(0.0045, 0.010, vWarn);
    float bb = smoothstep(0.40, 0.48, abs(fract(vUv.x / 15.0) - 0.5));
    base += vec3(1.0, 0.16, 0.14) * bb * wm * (0.28 + 0.20 * sin(uTime * 9.0));
    // apex curbs: alternating red/white on the inside edge
    float apex = smoothstep(0.006, 0.011, ac);
    float curbZone = smoothstep(0.70, 0.80, abs(vUv.y)) * (1.0 - smoothstep(0.86, 0.90, abs(vUv.y)));
    float alt = step(0.5, fract(vUv.x / 5.2));
    vec3 curbCol = mix(vec3(0.62, 0.62, 0.60), vec3(0.85, 0.10, 0.10), alt);
    base = mix(base, curbCol * 0.7, apex * inner * curbZone * 0.85);
    // edge lights: the track's neon, reduced to two accents in the murk
    float edge = smoothstep(0.88, 0.965, abs(vUv.y));
    base += vec3(0.45, 0.85, 0.95) * edge * 0.95;
    float edge2 = smoothstep(0.985, 1.0, abs(vUv.y));
    base += vec3(1.0, 0.30, 0.18) * edge2 * 0.65;
    // verge outside the rails: darker service board with a sodium line
    float verge = smoothstep(0.98, 1.03, abs(vUv.y));
    base *= 1.0 - 0.38 * verge;
    base += vec3(0.50, 0.24, 0.10) * smoothstep(0.014, 0.0, abs(abs(vUv.y) - 1.06)) * 0.6;
    // corridor lights grazing the ribbon from the wall edges
    for (int i = 0; i < 10; i++) {
      if (uLI[i] < 0.01) continue;
      vec3 ld = uLP[i] - vWorld;
      float dist = length(ld);
      base += uLC[i] * (uLI[i] / (1.0 + dist * dist * 0.0003)) * 2.2;
    }
    {
      float t1 = clamp((vWorld.y + 78.0) / 128.0, 0.0, 1.0);
      float t2 = clamp((vWorld.y - 50.0) / 70.0, 0.0, 1.0);
      float vf = (0.15 + 0.85 * pow(1.0 - t1, 2.2)) * pow(1.0 - t2, 2.6);
      float hd = 1.0 - exp(-length(vWorld - cameraPosition) * 0.006);
      float hv = vf * (0.3 + 0.7 * hd);
      for (int i = 0; i < 10; i++) {
        if (uLI[i] < 0.01) continue;
        vec2 ld = uLP[i].xz - vWorld.xz;
        float pool = uLI[i] / (1.0 + dot(ld, ld) * 0.0008);
        base += uLC[i] * pool * 1.1 * hv;
      }
      for (int i = 0; i < 4; i++) {
        if (uSI[i] < 0.01) continue;
        vec2 ap = uSE[i].xz - uSP[i].xz;
        float tt = clamp(dot(vWorld.xz - uSP[i].xz, ap) / max(dot(ap, ap), 1e-4), 0.0, 1.0);
        vec2 ld = (uSP[i].xz + ap * tt) - vWorld.xz;
        float pool = uSI[i] / (1.0 + dot(ld, ld) * 0.0010);
        base += uSC[i] * pool * 0.9 * hv;
      }
    }
    gl_FragColor = vec4(applyFog(base, vWorld), 1.0);
  }`;

// fascia under the deck edge: gives the ribbon substance from trackside cams
export const skirtFrag = `
  varying vec2 vUv; varying vec3 vWorld;
  ${FOG_GLSL}
  void main() {
    vec3 col = vec3(0.060, 0.052, 0.045);
    float grime = fract(sin(dot(floor(vWorld.xz * 0.9) + floor(vWorld.y * 0.7), vec2(12.9898, 78.233))) * 43758.5453);
    col *= 0.72 + 0.5 * grime;
    float rib = step(0.5, fract(vUv.x / 9.0));
    col *= 0.86 + 0.14 * rib;
    // sodium lip catching the deck edge, faint street glow under the fascia
    col += vec3(0.62, 0.30, 0.12) * smoothstep(0.88, 0.985, vUv.y) * 0.6;
    col += vec3(0.55, 0.24, 0.09) * smoothstep(0.25, 0.0, vUv.y) * 0.35;
    gl_FragColor = vec4(applyFog(col, vWorld), 1.0);
  }`;

export const wallFrag = `
  varying vec2 vUv; varying vec3 vWorld;
  uniform float uTime; uniform float uFlash;
  ${FOG_GLSL}
  void main() {
    // board concrete with weeping streaks
    vec3 base = vec3(0.13, 0.115, 0.10);
    float grime = fract(sin(dot(floor(vWorld.xz * 0.8) + floor(vWorld.y * 0.5), vec2(12.9898, 78.233))) * 43758.5453);
    base *= 0.75 + 0.5 * grime;
    float stripes = step(0.5, fract(vUv.x / 14.0));
    base += vec3(0.03, 0.025, 0.02) * stripes;
    float top = smoothstep(0.72, 0.98, vUv.y);
    vec3 glow = mix(vec3(0.95, 0.50, 0.18), vec3(0.95, 0.25, 0.20), 0.5 + 0.5 * sin(vUv.x * 0.01 + uTime * 0.7));
    vec3 col = base + glow * top * (0.8 + uFlash * 2.2);
    col += glow * smoothstep(0.2, 0.0, abs(vUv.y - 0.06)) * 0.25;
    gl_FragColor = vec4(applyFog(col, vWorld), 0.92);
  }`;

export const padFrag = `
  varying vec2 vUv; varying vec3 vWorld;
  uniform float uTime;
  ${FOG_GLSL}
  void main() {
    // chevrons racing along the pad (vUv.x = along, vUv.y = across)
    float ch = fract(vUv.x * 22.0 - uTime * 2.6 + abs(vUv.y - 0.5) * 1.4);
    float tri = smoothstep(0.0, 0.13, ch) * smoothstep(0.42, 0.3, ch);
    float side = smoothstep(0.0, 0.08, vUv.x) * smoothstep(1.0, 0.92, vUv.x);
    float rail = smoothstep(0.06, 0.0, abs(vUv.y - 0.06)) + smoothstep(0.06, 0.0, abs(vUv.y - 0.94));
    vec3 col = vec3(1.0, 0.55, 0.10) * (tri * 0.95 + 0.06 + rail * 0.4) * side;
    float a = (tri * 0.6 + 0.08 + rail * 0.3) * side;
    gl_FragColor = vec4(applyFog(col, vWorld) * a, a);
  }`;

const lineFrag = `
  varying vec2 vUv; varying vec3 vWorld;
  uniform vec3 uColor; uniform float uAlpha;
  ${FOG_GLSL}
  void main() {
    float a = uAlpha;
    gl_FragColor = vec4(applyFog(uColor, vWorld), a);
  }`;

const checkFrag = `
  varying vec2 vUv; varying vec3 vWorld;
  uniform float uTime;
  ${FOG_GLSL}
  void main() {
    vec2 q = vec2(floor(vUv.x / 2.2), floor((vUv.y * 0.5 + 0.5) * 5.0));
    float c = mod(q.x + q.y, 2.0);
    vec3 col = mix(vec3(0.55), vec3(0.04), c);
    col += vec3(0.0, 0.6, 0.7) * 0.07 * (0.6 + 0.4 * sin(uTime * 4.0));
    gl_FragColor = vec4(applyFog(col, vWorld), 1.0);
  }`;

const skyFrag = `
  varying vec3 vPos;
  uniform vec3 uSunDir;
  void main() {
    vec3 d = normalize(vPos);
    float h = d.y;
    // overcast LA smog: brown-black zenith falling into an orange sodium haze
    vec3 top = vec3(0.018, 0.013, 0.010);
    vec3 mid = vec3(0.170, 0.105, 0.062);
    vec3 hor = vec3(0.78, 0.38, 0.17);
    vec3 col = mix(mid, top, smoothstep(0.05, 0.55, h));
    col = mix(hor, col, smoothstep(-0.04, 0.34, h));
    col = mix(vec3(0.10, 0.05, 0.028), col, smoothstep(-0.25, -0.01, h));
    // the sun is a smear behind the haze, not a disc
    float sd = max(dot(d, uSunDir), 0.0);
    col += vec3(1.0, 0.62, 0.30) * pow(sd, 60.0) * 0.35;
    col += vec3(1.0, 0.50, 0.22) * pow(sd, 6.0) * 0.16;
    // stacked smog bands hugging the horizon: tall and warm enough that the
    // city's lit murk and the sky read as one atmosphere at the skyline
    col += vec3(0.75, 0.35, 0.15) * exp(-max(h, 0.0) * 12.0) * 0.50;
    col += vec3(0.44, 0.21, 0.11) * exp(-max(h, 0.0) * 4.0) * 0.36;
    // faint grain so the gradients never band
    float g = fract(sin(dot(d.xz * 512.0, vec2(12.9898, 78.233))) * 43758.5453);
    col += (g - 0.5) * 0.008;
    gl_FragColor = vec4(col, 1.0);
  }`;

const gridFrag = `
  varying vec3 vWorld;
  uniform float uTime;
  uniform vec4 uShaft[8];
  uniform vec4 uAP[8]; uniform vec3 uAC[8];
  uniform vec3 uLine; uniform vec3 uMajor; uniform vec3 uHorizon;
  uniform vec3 uLP[10]; uniform vec3 uLC[10]; uniform float uLI[10];
  uniform vec3 uSP[4]; uniform vec3 uSE[4]; uniform vec3 uSC[4]; uniform float uSI[4];
  ${FOG_GLSL}
  void main() {
    vec2 p = vWorld.xz;
    vec2 g1 = abs(fract(p / 24.0 - 0.5) - 0.5) / fwidth(p / 24.0);
    float l1 = 1.0 - min(min(g1.x, g1.y), 1.0);
    vec2 g2 = abs(fract(p / 120.0 - 0.5) - 0.5) / fwidth(p / 120.0);
    float l2 = 1.0 - min(min(g2.x, g2.y), 1.0);
    vec3 col = vec3(0.05, 0.035, 0.025);
    col += uLine * l1 * 0.5 + uMajor * l2 * 0.6;
    // street-level light pools on the city floor
    for (int i = 0; i < 10; i++) {
      if (uLI[i] < 0.01) continue;
      vec2 ld = uLP[i].xz - vWorld.xz;
      float dist = length(ld);
      col += uLC[i] * (uLI[i] / (1.0 + dist * dist * 0.0002)) * 1.3;
    }
    {
      float t1 = clamp((vWorld.y + 78.0) / 128.0, 0.0, 1.0);
      float t2 = clamp((vWorld.y - 50.0) / 70.0, 0.0, 1.0);
      float vf = (0.15 + 0.85 * pow(1.0 - t1, 2.2)) * pow(1.0 - t2, 2.6);
      float hd = 1.0 - exp(-length(vWorld - cameraPosition) * 0.006);
      float hv = vf * (0.3 + 0.7 * hd);
      for (int i = 0; i < 10; i++) {
        if (uLI[i] < 0.01) continue;
        vec2 ld = uLP[i].xz - vWorld.xz;
        float pool = uLI[i] / (1.0 + dot(ld, ld) * 0.0008);
        col += uLC[i] * pool * 1.1 * hv;
      }
      for (int i = 0; i < 4; i++) {
        if (uSI[i] < 0.01) continue;
        vec2 ap = uSE[i].xz - uSP[i].xz;
        float tt = clamp(dot(vWorld.xz - uSP[i].xz, ap) / max(dot(ap, ap), 1e-4), 0.0, 1.0);
        vec2 ld = (uSP[i].xz + ap * tt) - vWorld.xz;
        float pool = uSI[i] / (1.0 + dot(ld, ld) * 0.0010);
        col += uSC[i] * pool * 0.9 * hv;
      }
    }
    // the floor itself glows: sodium pooled at street level, reaching up
    col += vec3(0.80, 0.36, 0.12) * 0.20;
    // beam bases pool on the street, pulsing with the shafts' own phase
    for (int i = 0; i < 8; i++) {
      vec4 S = uShaft[i];
      if (S.z < 0.01) continue;
      vec2 dlt = vWorld.xz - S.xy;
      float fall = exp(-dot(dlt, dlt) / (S.z * S.z * 9.0));
      float pulse = 0.7 + 0.3 * sin(uTime * 1.1 + S.w);
      col += vec3(1.0, 0.50, 0.20) * fall * pulse * 0.8;
    }
    // billboard spill on the street floor
    for (int i = 0; i < 8; i++) {
      if (uAP[i].w < 0.01) continue;
      vec3 ld = uAP[i].xyz - vWorld;
      float att = uAP[i].w / (1.0 + dot(ld, ld) * 0.00025);
      col += uAC[i] * att * 0.55;
    }
    col = applyFog(col, vWorld);
    // fade the far grid into the sky's horizon glow so there is no seam:
    // the plane reads as an endless city floor, not a dark plate
    float hf = smoothstep(1200.0, 5200.0, length(vWorld - cameraPosition));
    col = mix(col, uHorizon, hf);
    gl_FragColor = vec4(col, 1.0);
  }`;

const worldVert = `
  varying vec3 vWorld;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorld = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }`;

// ---- smog decks: layered haze veils under and through the city ----
const smogFrag = `
  varying vec3 vWorld;
  uniform float uTime; uniform vec3 uTint; uniform float uAlpha;
  float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
  float vnoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(h21(i), h21(i + vec2(1, 0)), f.x),
               mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), f.x), f.y);
  }
  void main() {
    vec2 p = vWorld.xz * 0.004 + vec2(uTime * 0.008, uTime * 0.005);
    float n = vnoise(p) * 0.6 + vnoise(p * 2.7) * 0.3 + vnoise(p * 6.1) * 0.1;
    // fade is camera-centred: the endless drive moves the decks with the ship,
    // so a fixed world centre would eventually fade the whole layer away
    float rad = length(vWorld.xz - cameraPosition.xz) / 4500.0;
    float fade = 1.0 - smoothstep(0.55, 1.0, rad);
    float a = uAlpha * (0.35 + 0.65 * n) * fade;
    gl_FragColor = vec4(uTint, a);
  }`;

// ---- city: instanced towers, procedural window grid ----
export const cityVert = `
  varying vec3 vWorld; varying vec3 vN; varying vec2 vSeed; varying float vTopY;
  void main() {
    vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
    vWorld = wp.xyz;
    vN = normalize(mat3(instanceMatrix) * normal);
    vSeed = instanceMatrix[3].xz;
    vTopY = instanceMatrix[3].y + 0.5 * instanceMatrix[1].y;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }`;

// NOTE on hashing: every hash input here is kept below ~1e4. The old
// fract(sin(dot(p, p))) style hash squared world-scale coordinates (±3000),
// blew past the float mantissa and degenerated to 0/NaN on some drivers —
// which rendered the whole city black. Small inputs, guarded normal, done.
export const cityFrag = `
  varying vec3 vWorld; varying vec3 vN; varying vec2 vSeed; varying float vTopY;
  uniform float uTime;
  uniform vec3 uLP[10]; uniform vec3 uLC[10]; uniform float uLI[10];
  uniform vec3 uSP[4]; uniform vec3 uSE[4]; uniform vec3 uSC[4]; uniform float uSI[4];
  uniform vec4 uShaft[8];
  uniform vec4 uAP[8]; uniform vec3 uAC[8];
  ${FOG_GLSL}
  float h11(float n) { return fract(sin(n) * 43758.5453); }
  void main() {
    vec3 nl = vN;
    float nlen = length(nl);
    vec3 n = nlen > 1e-6 ? nl / nlen : vec3(0.0, 1.0, 0.0);
    // per-building character: cell size, lit density, style, palette
    float b1 = h11(vSeed.x * 0.37 + vSeed.y * 1.13 + 3.1);
    float b2 = h11(vSeed.x * 0.71 - vSeed.y * 0.57 + 11.7);
    float b3 = h11(vSeed.x * 1.31 + vSeed.y * 0.91 + 27.3);
    float b4 = h11(vSeed.x * 0.53 - vSeed.y * 1.71 + 41.9);
    // poured concrete, varied per building (per-instance only: world-space
    // hashes here proved driver-fragile — some GPUs rendered them to black)
    vec3 col = vec3(0.115, 0.105, 0.095) * (0.80 + 0.30 * b1) * (0.85 + 0.30 * b2)
      + vec3(0.02, 0.018, 0.015); // ambient floor: close faces never go pure void
    // A real face-light term gives the box masses different values on different
    // sides. Without it every facade reads as the same flat orange card.
    vec3 sunDir = normalize(vec3(0.28, 0.11, -1.0));
    col *= 0.72 + 0.28 * max(dot(n, sunDir), 0.0);
    if (abs(n.y) < 0.5) {
      // facade: window grid in world axes, seeded per building
      vec3 t = normalize(cross(vec3(0.0, 1.0, 0.0), n));
      float u = dot(vWorld, t);
      float v = vWorld.y;
      vec2 cs = vec2(2.6 + b1 * 2.6, 3.2 + b2 * 2.8);
      // view-angle shear: the openings slide against the facade as you pass,
      // which reads as recessed depth (the cheap parallax trick)
      vec3 vd = normalize(cameraPosition - vWorld);
      float shear = dot(vd, t) * 0.35;
      vec2 g = vec2(u / cs.x + shear, v / cs.y);
      vec2 cell = floor(g);
      vec2 f = fract(g);
      // Procedural relief: perturb the facade normal around each recessed
      // opening and darken its jambs. This adds depth without another mesh or
      // a texture fetch, and the existing setback stacks provide silhouette
      // relief at the skyline.
      vec2 edge = min(f, 1.0 - f);
      float jamb = 1.0 - smoothstep(0.025, 0.20, min(edge.x, edge.y));
      vec3 reliefN = normalize(n + t * (f.x - 0.5) * 0.42
        + vec3(0.0, 1.0, 0.0) * (f.y - 0.5) * 0.28);
      col *= 0.80 + 0.20 * max(dot(reliefN, sunDir), 0.0);
      col *= 1.0 - 0.26 * jamb;
      float ci = cell.x * 7.13 + cell.y * 3.71 + b3 * 91.0;
      float h = h11(ci);
      // most windows are dark; the lit ones are sodium or sick fluorescent
      float litP = 0.06 + b3 * 0.20;
      // lit fraction, not darkness: most windows stay dark so the tower reads
      // as mass first and lights second
      float litMask = smoothstep(0.88 - litP, 1.0 - litP + 0.06, h);
      // punched windows vs. full-height office bands
      float punch = smoothstep(0.14, 0.26, f.x) * smoothstep(0.86, 0.74, f.x) *
                    smoothstep(0.16, 0.3, f.y) * smoothstep(0.84, 0.7, f.y);
      float segI = floor(g.x / 3.0) * 5.31 + floor(g.y) * 2.17 + b2 * 71.0;
      float seg = h11(segI);
      float bandW = smoothstep(0.1, 0.18, f.x) * smoothstep(0.94, 0.86, f.x);
      float bandH = smoothstep(0.12, 0.22, f.y) * smoothstep(0.9, 0.8, f.y);
      float band = bandW * bandH;
      float style = step(0.62, b4); // office bands on some towers
      float mask = mix(punch, band, style);
      float lit = style > 0.5 ? smoothstep(0.88 - litP, 1.0 - litP + 0.06, seg) : litMask;
      // a few towers go dark: silhouette against the sky
      lit *= smoothstep(0.04, 0.08, b4 < 0.5 ? b3 : 1.0);
      // district mood: some blocks are mostly black glass
      lit *= 0.3 + 0.7 * smoothstep(0.2, 0.5, b2);
      float flick = 0.82 + 0.18 * sin(uTime * (0.7 + h * 2.5) + h * 40.0);
      vec3 wc = mix(vec3(1.0, 0.60, 0.26), vec3(0.55, 0.72, 0.78), smoothstep(0.82 + b1 * 0.14, 0.96 + b1 * 0.14, b2));
      wc = mix(wc, vec3(1.0, 0.22, 0.16), smoothstep(0.98, 1.0, h)); // one red sign in a hundred
      col += wc * lit * mask * flick * 1.25;
      // sodium floor bands: lit slab edges read as a building at night even
      // when the concrete itself is black against the fog
      float floorLine = smoothstep(0.02, 0.0, abs(f.y - 0.06)) + smoothstep(0.02, 0.0, abs(f.y - 0.94));
      col += vec3(0.85, 0.42, 0.16) * floorLine * (0.5 + 0.5 * b1) * 0.18;
      // recessed openings: jamb shadow across the top and one side, street
      // bounce on the sill — the inset look without any extra geometry
      float jambTop = smoothstep(0.16, 0.24, f.y) * (1.0 - smoothstep(0.24, 0.42, f.y));
      float jambSide = smoothstep(0.14, 0.22, f.x) * (1.0 - smoothstep(0.22, 0.40, f.x));
      col *= 1.0 - 0.45 * (jambTop + 0.7 * jambSide) * punch;
      float sill = smoothstep(0.60, 0.76, f.y) * (1.0 - smoothstep(0.76, 0.84, f.y));
      col += vec3(0.5, 0.28, 0.12) * sill * punch * 0.10 * (0.4 + 0.6 * lit);
      // dark glass between lit windows, faint vertical mullions
      col += vec3(0.010, 0.012, 0.014) * smoothstep(0.06, 0.0, min(f.x, 1.0 - f.x)) * step(style, 0.5);
      // brutalist detailing, mixed per building so no two towers read the
      // same: horizontal ledge ridges with a shadow groove and a caught lip,
      // and on some blocks vertical fins between the window bays
      float detail = step(0.3, b2);
      float rl = fract(v / (cs.y * 2.0));
      float groove = smoothstep(0.0, 0.05, rl) * (1.0 - smoothstep(0.05, 0.11, rl));
      float lip = smoothstep(0.11, 0.16, rl) * (1.0 - smoothstep(0.16, 0.26, rl));
      col *= 1.0 - 0.30 * groove * detail;
      col += vec3(0.16, 0.12, 0.09) * lip * detail * (0.5 + 0.5 * b1);
      float finOn = detail * step(0.5, b4);
      float fl = fract(u / (cs.x * 2.0));
      float fin = smoothstep(0.40, 0.48, fl) * (1.0 - smoothstep(0.52, 0.60, fl));
      col *= 1.0 - 0.24 * fin * finOn;
      col += vec3(0.10, 0.08, 0.06) * fin * finOn * (0.4 + 0.6 * b3);
      // real city lights: local pools on the facade, aligned to the surface
      // normal and falling off with distance — a light behind a wall lights
      // nothing on the far side, which is what makes them read as real
      for (int i = 0; i < 10; i++) {
        if (uLI[i] < 0.01) continue;
        vec3 ld = uLP[i] - vWorld;
        float dist = length(ld);
        float att = uLI[i] / (1.0 + dist * dist * 0.0003);
        float nd = max(dot(n, ld / dist), 0.0);
        col += uLC[i] * att * nd * 1.9;
      }
      // horizontal strip lights: pools from a line segment, so the wash runs
      // along the facade instead of ringing a point
      for (int i = 0; i < 4; i++) {
        if (uSI[i] < 0.01) continue;
        vec3 ab = uSE[i] - uSP[i];
        float tt = clamp(dot(vWorld - uSP[i], ab) / max(dot(ab, ab), 1e-4), 0.0, 1.0);
        vec3 ld = (uSP[i] + ab * tt) - vWorld;
        float dist = length(ld);
        float att = uSI[i] / (1.0 + dist * dist * 0.0005);
        float nd = max(dot(n, ld / dist), 0.0) * 0.7 + 0.3;
        col += uSC[i] * att * nd * 1.3;
      }
      // light scattered off the nearest beam volumes grazing this face: the
      // pools pulse on the beam's own phase, so wall and shaft are one system
      for (int i = 0; i < 8; i++) {
        vec4 S = uShaft[i];
        if (S.z < 0.01) continue;
        vec2 dlt = vWorld.xz - S.xy;
        float fall = exp(-dot(dlt, dlt) / (S.z * S.z * 9.0));
        fall *= exp(-max(vWorld.y - ${GRID_Y}.0, 0.0) * 0.018);
        float pulse = 0.7 + 0.3 * sin(uTime * 1.1 + S.w);
        col += vec3(1.0, 0.50, 0.20) * fall * pulse * 0.55;
      }
      // billboard spill: the nearest live boards pool their own colour on the
      // facades they face — a sign lights the street it advertises on
      for (int i = 0; i < 8; i++) {
        if (uAP[i].w < 0.01) continue;
        vec3 ld = uAP[i].xyz - vWorld;
        float dist = length(ld);
        float att = uAP[i].w / (1.0 + dist * dist * 0.00025);
        float nd = max(dot(n, ld / dist), 0.0);
        col += uAC[i] * att * nd * 0.55;
      }
      // podium band at the street end: heavier concrete, shadowed top edge
      float pod = 1.0 - smoothstep(14.0, 26.0, vWorld.y - ${GRID_Y}.0);
      col *= 1.0 - 0.25 * pod;
      col += vec3(0.12, 0.07, 0.04) * pod * 0.35;
    } else {
      col = vec3(0.10, 0.09, 0.08);
    }
    // rooflines stay dark: just a cold rim where the smog catches the edge
    float crown = smoothstep(vTopY - 3.0, vTopY - 1.2, vWorld.y);
    col += vec3(0.10, 0.09, 0.08) * crown * 0.5;
    // sparse red beacons blink on rooftops: the depth cue that survives fog
    float beacon = smoothstep(vTopY - 2.0, vTopY - 0.5, vWorld.y) * smoothstep(0.70, 0.74, h11(vSeed.x * 0.73 + vSeed.y * 1.17));
    beacon *= 0.55 + 0.45 * sin(uTime * (1.5 + h11(vSeed.x * 0.31 + vSeed.y * 0.77)) + h11(vSeed.x * 1.9 + vSeed.y * 0.43) * 6.0);
    col += vec3(1.0, 0.12, 0.08) * beacon * 0.8;
    // sodium wash bleeding up from the streets: an intense warm glow pooled
    // at the floor that climbs the towers and dies a few hundred metres up
    float dy = max(vWorld.y - ${GRID_Y}.0, 0.0);
    col += vec3(1.0, 0.44, 0.15) * exp(-dy * 0.013) * 0.30;
    col += vec3(1.0, 0.62, 0.26) * exp(-dy * 0.055) * 0.20;
    col += vec3(0.045, 0.030, 0.018) * exp(-dy * 0.008);
    {
      float t1 = clamp((vWorld.y + 78.0) / 128.0, 0.0, 1.0);
      float t2 = clamp((vWorld.y - 50.0) / 70.0, 0.0, 1.0);
      float vf = (0.15 + 0.85 * pow(1.0 - t1, 2.2)) * pow(1.0 - t2, 2.6);
      float hd = 1.0 - exp(-length(vWorld - cameraPosition) * 0.006);
      float hv = vf * (0.3 + 0.7 * hd);
      for (int i = 0; i < 10; i++) {
        if (uLI[i] < 0.01) continue;
        vec2 ld = uLP[i].xz - vWorld.xz;
        float pool = uLI[i] / (1.0 + dot(ld, ld) * 0.0008);
        col += uLC[i] * pool * 1.1 * hv;
      }
      for (int i = 0; i < 4; i++) {
        if (uSI[i] < 0.01) continue;
        vec2 ap = uSE[i].xz - uSP[i].xz;
        float tt = clamp(dot(vWorld.xz - uSP[i].xz, ap) / max(dot(ap, ap), 1e-4), 0.0, 1.0);
        vec2 ld = (uSP[i].xz + ap * tt) - vWorld.xz;
        float pool = uSI[i] / (1.0 + dot(ld, ld) * 0.0010);
        col += uSC[i] * pool * 0.9 * hv;
      }
    }
    col = applyFog(col, vWorld);
    // aerial perspective: the smog closes over distance until the far city
    // is nothing but a suggestion — towers dissolve into the haze without
    // turning every nearby facade into the same orange card
    col = mix(col, vec3(0.24, 0.16, 0.12), smoothstep(120.0, 1100.0, length(vWorld - cameraPosition)) * 0.65);
    gl_FragColor = vec4(col, 1.0);
  }`;

// ---- megabillboards: dot-matrix pixel screens, four styles, one palette per
// instance (content, halo and street spill all read the same colour) ----
export const adVert = `
  varying vec2 vUv; varying vec2 vSeed; varying vec3 vWorld; varying vec2 vGrid; varying vec3 vCol;
  void main() {
    vUv = uv;
    vCol = instanceColor;
    vSeed = vec2(instanceMatrix[3].x + instanceMatrix[3].y * 3.7, instanceMatrix[3].z);
    // pixel grid in world units: every board shows ~1.6 m cells whatever its size
    vec2 sc = vec2(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz));
    vGrid = vec2(max(6.0, floor(sc.x / 1.6)), max(4.0, floor(sc.y / 1.6)));
    vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
    vWorld = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }`;

export const adFrag = `
  varying vec2 vUv; varying vec2 vSeed; varying vec3 vWorld; varying vec2 vGrid; varying vec3 vCol;
  uniform float uTime;
  ${FOG_GLSL}
  float hash21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
  void main() {
    float s = hash21(vSeed * 7.31);
    float t = uTime;
    // dead panels arrive with a black instance colour (adStyleInfo returned
    // null): dark glass in the fog, and no halo or spill behind them
    if (dot(vCol, vCol) < 1e-8) {
      vec3 dark = vec3(0.035, 0.03, 0.026);
      dark += vec3(0.05, 0.03, 0.015) * smoothstep(0.5, 0.0, vUv.y);
      gl_FragColor = vec4(applyFog(dark, vWorld), 1.0);
      return;
    }
    // one palette per board, set from adStyleInfo at placement: content, halo
    // and street spill read the same colour by construction
    vec3 pal = vCol;
    // stepped refresh: the matrix redraws in discrete frames, boards out of phase
    float tq = floor((t + s * 3.0) * 9.0) / 9.0;
    // dot matrix: a round lit dot per cell, dark gaps between
    vec2 cell = floor(vUv * vGrid);
    vec2 f = fract(vUv * vGrid);
    float d = length(f - 0.5);
    float dotMask = smoothstep(0.46, 0.30, d);
    // glitch row: an occasional line of cells jumps sideways
    float gline = hash21(vec2(cell.y, floor(t * 2.5) + s * 7.0));
    vec2 gc = cell;
    if (gline > 0.96) gc.x += 3.0 + floor(gline * 9.0);
    float inten = 0.0;
    if (s < 0.25) {
      // scrolling glyph rows under a bright logo band
      float gx = gc.x + floor(tq * 7.0 + gc.y * 1.5);
      float g = hash21(vec2(gx, gc.y * 3.1 + s * 17.0));
      inten = step(0.34, g) * (0.55 + 0.45 * hash21(vec2(gx * 1.7, gc.y)));
      if (abs(gc.y - vGrid.y * 0.62) < 1.6) inten = max(inten, 0.95);
    } else if (s < 0.5) {
      // glyph rain: columns of falling lit cells with a brighter head
      float cx = gc.x;
      float sp = 1.0 + floor(hash21(vec2(cx, s)) * 4.0);
      float ry = gc.y + floor(tq * sp * 2.0);
      float on = step(0.38, hash21(vec2(cx, ry)));
      inten = on * (0.35 + 0.65 * hash21(vec2(cx * 2.3, ry * 1.1)));
      if (on > 0.5 && hash21(vec2(cx, ry - 1.0)) < 0.45) inten = 1.25;
    } else if (s < 0.75) {
      // pulsing rings marching outward on the grid
      vec2 q = (gc - vGrid * 0.5) / vGrid;
      q.x *= vGrid.x / vGrid.y;
      float r = length(q);
      float rr = fract(tq * 0.35 + s);
      inten = step(abs(r - rr * 0.75), 0.09) * 1.1;
      inten += step(r, 0.10) * (0.6 + 0.4 * sin(tq * 6.0));
    } else {
      // chase blocks + a bright sweep column
      inten = step(0.60, hash21(gc + floor(tq * 3.0) + s * 31.0)) * 0.9;
      float swp = floor(fract(tq * 0.14 + s) * vGrid.x);
      if (abs(gc.x - swp) < 1.2) inten = max(inten, 1.15);
    }
    // rolling refresh bar and the odd dropout frame: a screen, not a poster
    float roll = fract(vUv.y * 0.9 + tq * 0.10 + s);
    inten *= 1.0 + 0.35 * smoothstep(0.0, 0.06, roll) * smoothstep(0.16, 0.07, roll);
    if (hash21(vec2(floor(t * 7.0), s * 13.0)) > 0.95) inten *= 0.55;
    // bright matrix: hue-driven, with a white-hot core on the hottest pixels
    vec3 col = pal * inten * 2.3;
    col += mix(pal, vec3(1.0, 0.93, 0.82), 0.7) * pow(clamp(inten, 0.0, 1.4), 3.0) * 0.5;
    // unlit dots stay faintly lit: the matrix reads even where dark
    col += pal * 0.08 * dotMask;
    col *= mix(0.42, 1.0, dotMask);
    // frame in the board's own colour
    float bd = min(min(vUv.x, 1.0 - vUv.x), min(vUv.y, 1.0 - vUv.y));
    col += pal * smoothstep(0.016, 0.006, bd) * 0.9;
    col = applyFog(col, vWorld);
    col = mix(col, vec3(0.40, 0.21, 0.11), smoothstep(60.0, 750.0, length(vWorld - cameraPosition)));
    gl_FragColor = vec4(col, 1.0);
  }`;

// halo around a megaboard: additive quad behind the panel, per-instance
// colour from the board's own style palette, faded by distance and flicker
export function makeAdGlowMat() {
  return new THREE.ShaderMaterial({
    vertexShader: `
      varying vec2 vUv; varying vec3 vCol; varying vec3 vW;
      void main() {
        vUv = uv; vCol = instanceColor;
        vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
        vW = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }`,
    fragmentShader: `
      uniform float uTime;
      uniform float uFogDensity;
      varying vec2 vUv; varying vec3 vCol; varying vec3 vW;
      void main() {
        // the panel occupies the middle 1/2.6 of this halo quad
        float e = max(abs(vUv.x - 0.5), abs(vUv.y - 0.5)) - 0.192;
        float g = exp(-max(e, 0.0) * max(e, 0.0) * 60.0);
        float halo = 0.3 * exp(-length(vUv - 0.5) * 3.5);
        float fl = 0.85 + 0.15 * sin(uTime * 7.0 + vW.x * 0.5 + vW.y * 0.3);
        float fd = length(vW - cameraPosition);
        // the murk eats the halo on a softer curve than the panel: present
        // through mid distance, dissolved before it could stack over the city
        float tr = exp(-pow(fd * uFogDensity, 2.0));
        float a = (g + halo) * fl * tr * 1.45;
        gl_FragColor = vec4(vCol * a, 1.0);
      }`,
    uniforms: { uTime: { value: 0 }, uFogDensity: { value: FOG_DENSITY * 0.85 } },
    transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
    side: THREE.DoubleSide, fog: false,
  });
}

export const AD_SLOTS = 8;
// nearest live billboards, as point spills for cityFrag/gridFrag pools
export function makeAdLightUniforms() {
  return {
    uAP: { value: Array.from({ length: AD_SLOTS }, () => new THREE.Vector4(0, -9999, 0, 0)) },
    uAC: { value: Array.from({ length: AD_SLOTS }, () => new THREE.Color(0, 0, 0)) },
  };
}

const _f21 = (x, y) => {
  const fr = (v) => v - Math.floor(v);
  const px = fr(x * 123.34), py = fr(y * 456.21);
  const d = px * (px + 45.32) + py * (py + 45.32);
  // GLSL adds the dot BEFORE fracting the product: fract((px+d)*(py+d))
  return fr((px + d) * (py + d));
};

// Single source of truth for board state: dead panels return null (no glow,
// no street spill; the panel shader sees a black instance colour and paints
// dark glass), live ones return their palette colour, which drives the halo,
// the light pools and the matrix content itself.
export function adStyleInfo(x, y, z) {
  const sx = x + y * 3.7, sz = z;
  if (_f21(sx * 3.77, sz * 3.77) > 0.86) return null;
  const s = _f21(sx * 7.31, sz * 7.31);
  const mix3 = (a, b, k) => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
  if (s < 0.25) return mix3([1.0, 0.45, 0.12], [1.0, 0.18, 0.22], ((s * 7) % 1) >= 0.5 ? 1 : 0);
  if (s < 0.5) return mix3([1.0, 0.55, 0.15], [0.15, 0.75, 0.65], ((s * 13) % 1) >= 0.6 ? 1 : 0);
  if (s < 0.75) return mix3([1.0, 0.55, 0.10], [1.0, 0.20, 0.25], ((s * 5) % 1) >= 0.5 ? 1 : 0);
  return mix3([1.0, 0.5, 0.12], [0.15, 0.75, 0.65], ((s * 3) % 1) >= 0.5 ? 1 : 0);
}

// Tunnel bore shell: near-black concrete with form-tie seams every 24 m.
export const tunnelFrag = `
  varying vec2 vUv; varying vec3 vWorld;
  ${FOG_GLSL}
  void main() {
    vec3 col = vec3(0.016, 0.020, 0.028);
    col += vec3(0.010, 0.014, 0.020) * smoothstep(1.0, 0.0, vUv.y);
    float seam = smoothstep(0.02, 0.0, abs(fract(vUv.x / 24.0) - 0.5) - 0.48);
    col += vec3(0.02) * seam;
    col = applyFog(col, vWorld);
    gl_FragColor = vec4(col, 1.0);
  }`;

// Phosphor tube strips: green-cyan glow with a slow pulse travelling along
// the bore and a mains flicker on top.
export const phosFrag = `
  uniform float uTime;
  varying vec2 vUv; varying vec3 vWorld;
  ${FOG_GLSL}
  void main() {
    float fd = length(vWorld - cameraPosition);
    float tr = exp(-pow(fd * uFogDensity * 1.2, 2.0));
    float pulse = 0.65 + 0.35 * sin(vUv.x * 0.045 - uTime * 2.6);
    float flick = 0.9 + 0.1 * sin(uTime * 31.0 + vUv.x * 0.7);
    vec3 col = vec3(0.30, 1.0, 0.62) * pulse * flick;
    gl_FragColor = vec4(col * tr * 0.85, 1.0);
  }`;

// ---- holograms: additive 3D projections. Solid low-poly forms (faceted
// globe, knot, ring) with a fresnel rim, world-space scanlines, hover jitter
// and a per-instance spin — true volume, readable from every angle.
export const HOLO_GEOS = [
  new THREE.IcosahedronGeometry(1, 0),
  new THREE.TorusKnotGeometry(0.72, 0.2, 96, 10, 2, 3),
  new THREE.TorusGeometry(0.8, 0.2, 8, 28),
  new THREE.BoxGeometry(1.3, 1.3, 1.3),
  new THREE.CylinderGeometry(0.65, 0.65, 1.8, 8, 1, true),
];

export const holoVert = `
  uniform float uTime;
  uniform float uSeed;
  varying vec3 vN; varying vec3 vW;
  varying float vHoloFd; varying float vHoloA; varying float vHoloWin; varying float vHoloLit;
  float h11(float x) { return fract(sin(x * 127.1) * 43758.5453); }
  float hash21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
  void main() {
    // uSeed is computed once in JS (holoStyle) and fed to the form, its halo
    // and the street spill: the three can never disagree about hue
    float s = uSeed;
    // glitch envelope: 0 settled, 1 while the distance curve is still moving.
    // In that window the form stutters into (or out of) place instead of
    // fading: rotation kicks, scale pops and height bands shear sideways.
    // Evaluate the envelope at the object centre, once, and share it with the
    // fragment stage. Deformed vertices must not change the blink clock.
    vec4 center = modelMatrix * vec4(0.0, 0.0, 0.0, 1.0);
    float fd = length(center.xyz - cameraPosition);
    float A = 1.0 - smoothstep(300.0, 1100.0, fd);
    float win = A * (1.0 - A) * 4.0;
    float st = floor(uTime * 12.0 + s * 9.0);
    float lit = step(1.0 - 0.25 * win, hash21(vec2(st, s * 5.0)));
    vHoloFd = fd; vHoloA = A; vHoloWin = win;
    vHoloLit = mix(1.0, lit, step(0.15, win));
    // per-form spin: axis, direction and speed all seeded, so cubes tumble
    // sideways and tubes roll on tilted axes instead of every form spinning
    // like a globe
    float ax = fract(s * 4.17);
    vec3 axis = ax < 0.34 ? vec3(0.0, 1.0, 0.0)
      : ax < 0.67 ? vec3(1.0, 0.0, 0.0)
      : vec3(0.4, 0.85, 0.35);
    float dir = fract(s * 2.9) < 0.5 ? 1.0 : -1.0;
    float ang = uTime * (0.25 + fract(s * 5.3) * 0.5) * dir + s * 6.283;
    ang += (h11(st + s * 3.1) - 0.5) * win * 1.6;
    float ca = cos(ang), sa = sin(ang);
    vec3 p = position;
    vec3 n = normal;
    // Rodrigues rotation about the seeded axis
    p = p * ca + cross(axis, p) * sa + axis * dot(axis, p) * (1.0 - ca);
    n = n * ca + cross(axis, n) * sa + axis * dot(axis, n) * (1.0 - ca);
    p *= 1.0 + (h11(st * 1.7 + s * 7.7) - 0.5) * win * 0.45;
    float band = floor(p.y * 0.9);
    p.x += (h11(band + st) - 0.5) * win * 3.0;
    p.z += (h11(band * 1.3 + st + 4.0) - 0.5) * win * 3.0;
    // hover jitter: vertices shear sideways in slow bands and the whole form
    // bobs, like a beam that never quite locks
    p.x += sin(p.y * 5.0 + uTime * 2.6 + s * 9.0) * 0.035;
    p.y += sin(uTime * 0.7 + s * 6.0) * 0.02;
    vec4 wp = modelMatrix * vec4(p, 1.0);
    vW = wp.xyz;
    vN = normalize(mat3(modelMatrix) * n);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }`;

export const holoFrag = `
  uniform float uTime;
  uniform float uSeed;
  varying vec3 vN; varying vec3 vW;
  varying float vHoloFd; varying float vHoloA; varying float vHoloWin; varying float vHoloLit;
  float hash21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
  void main() {
    float s = uSeed;
    float t = uTime;
    vec3 V = normalize(cameraPosition - vW);
    vec3 N = normalize(vN);
    // fresnel rim: the silhouette of the form carries the light
    float fres = pow(1.0 - abs(dot(N, V)), 1.7);
    vec3 hc = mix(vec3(0.25, 0.85, 0.80), vec3(0.95, 0.35, 0.30), step(0.5, fract(s * 6.0)));
    float scan = 0.62 + 0.38 * sin(vW.y * 13.0 - t * 8.0);
    float flick = 0.82 + 0.18 * hash21(vec2(floor(t * 12.0), s * 7.0));
    // a dropout band climbs the form every few seconds
    float drop = 1.0 - 0.55 * (1.0 - smoothstep(0.0, 0.06, abs(fract(vW.y * 0.05 + t * 0.11 + s) - 0.5) - 0.02));
    float a = (0.14 + fres * 1.55) * scan * flick * drop;
    float fd = vHoloFd;
    a *= vHoloA * vHoloLit;
    // dissolve up close: flying through a projection should read as a
    // pass-through, not a flood of the lens
    a *= smoothstep(10.0, 40.0, fd);
    // electrical failure: once every cycle seconds the projection stutters
    // dark with a few short blinks before relighting
    float cyc = 18.0 + fract(s * 7.31) * 26.0;
    float ts = mod(t + fract(s * 3.7) * cyc, cyc);
    if (ts < 0.9) a *= mix(0.06, 1.0, step(0.5, fract(ts * 6.0)));
    gl_FragColor = vec4(hc * a * 1.7, 1.0);
  }`;

// mirror of the failure envelope in the holo shaders: the spill pool dies
// with the form it lights
function holoFault(t, s) {
  const cyc = 18 + ((s * 7.31) % 1) * 26;
  const ts = (t + ((s * 3.7) % 1) * cyc) % cyc;
  if (ts >= 0.9) return 1;
  return (((ts * 6) % 1) >= 0.5) ? 1 : 0.06;
}

// Single source of truth for hologram style: chunks.js computes it once at
// spawn, feeds it to the form and its halo as the uSeed uniform, and uses the
// colour for the street spill pool — form, halo and pool all read one value.
export function holoStyle(x, y, z) {
  const s = _f21((x + y * 3.7) * 3.3, z * 3.3);
  return { s, col: ((s * 6) % 1) >= 0.5 ? [0.95, 0.35, 0.30] : [0.25, 0.85, 0.80] };
}

// Halo around a hologram: camera-facing additive quad in the form's own
// palette colour — the same uSeed uniform the form reads.
export function makeHoloGlowMat() {
  return new THREE.ShaderMaterial({
    vertexShader: `
      varying vec2 vUv; varying vec3 vCol; varying vec3 vW;
      varying float vHoloFd; varying float vHoloA; varying float vHoloWin; varying float vHoloLit;
      uniform float uTime;
      uniform float uSeed;
      float hash21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
      void main() {
        vec4 ctr = modelMatrix * vec4(0.0, 0.0, 0.0, 1.0);
        vec3 t = ctr.xyz;
        vCol = mix(vec3(0.25, 0.85, 0.80), vec3(0.95, 0.35, 0.30), step(0.5, fract(uSeed * 6.0)));
        vUv = uv;
        // the bloom pops in size with the form while both are in transit
        float fd = length(t - cameraPosition);
        float A = 1.0 - smoothstep(300.0, 1100.0, fd);
        float win = A * (1.0 - A) * 4.0;
        float st = floor(uTime * 12.0 + uSeed * 9.0);
        float j1 = hash21(vec2(st, uSeed * 5.0));
        float lit = step(1.0 - 0.25 * win, j1);
        vHoloFd = fd; vHoloA = A; vHoloWin = win;
        vHoloLit = mix(1.0, lit, step(0.15, win));
        float j2 = hash21(vec2(st * 1.7, uSeed * 7.0));
        float sc = length(mat3(modelMatrix)[0]) * (1.0 + (j2 - 0.5) * win * 0.4);
        // billboard the unit quad toward the camera, scaled by the mesh scale
        vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
        vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
        vec3 wp = t + (camR * position.x + camU * position.y) * sc;
        vW = wp;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }`,
    fragmentShader: `
      uniform float uTime;
      uniform float uSeed;
      varying vec2 vUv; varying vec3 vCol; varying vec3 vW;
      varying float vHoloFd; varying float vHoloA; varying float vHoloWin; varying float vHoloLit;
      float hash21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
      void main() {
        float fd = vHoloFd;
        float A = vHoloA;
        float win = vHoloWin;
        float st = floor(uTime * 12.0 + uSeed * 9.0);
        float j1 = hash21(vec2(st, uSeed * 5.0));
        float j2 = hash21(vec2(st * 1.7, uSeed * 7.0));
        // the bloom jumps and pops with the form while in transit
        vec2 c = vUv - 0.5 + (vec2(j1, j2) - 0.5) * win * 0.3;
        float r = length(c) * 2.0 * (1.0 + (j2 - 0.5) * win * 0.6);
        float g = exp(-r * r * 4.0);
        float fl = 0.85 + 0.15 * sin(uTime * 5.0 + vW.x * 0.4 + vW.y * 0.3);
        // Use the exact blink value computed for the form in its vertex stage.
        float blink = vHoloLit;
        // Match the form's near-field envelope exactly: the halo must arrive
        // with the projection, not fade in after it is already solid.
        float a = g * fl * 0.42 * A * blink * smoothstep(10.0, 40.0, fd);
        // dies with the form it wraps: same failure envelope
        float cyc = 18.0 + fract(uSeed * 7.31) * 26.0;
        float ts = mod(uTime + fract(uSeed * 3.7) * cyc, cyc);
        if (ts < 0.9) a *= mix(0.06, 1.0, step(0.5, fract(ts * 6.0)));
        gl_FragColor = vec4(vCol * a, 1.0);
      }`,
    uniforms: { uTime: { value: 0 }, uSeed: { value: 0 } },
    transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
    side: THREE.DoubleSide, fog: false,
  });
}

const trailFrag = `
  varying float vA;
  uniform vec3 uColor;
  void main() { gl_FragColor = vec4(uColor * vA, vA); }`;

const trailVert = `
  attribute float aAlpha;
  varying float vA;
  void main() {
    vA = aAlpha;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }`;

const sparkVert = `
  attribute vec3 aColor;
  varying vec3 vC;
  void main() {
    vC = aColor;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = 90.0 / -mv.z;
    gl_Position = projectionMatrix * mv;
  }`;

const sparkFrag = `
  varying vec3 vC;
  void main() {
    vec2 d = gl_PointCoord - 0.5;
    float r = dot(d, d);
    if (r > 0.25) discard;
    float a = smoothstep(0.25, 0.0, r);
    gl_FragColor = vec4(vC * a, a);
  }`;

// ---------------------------------------------------------------- ship mesh
// The scene is rendered into a linear offscreen target and copied raw to the
// display. Custom city shaders already write display-space values; lit
// Three materials need the matching transfer here or dark metal collapses to
// black. Basic/emissive effects deliberately keep their existing pipeline.
export function displaySpaceStandard(material) {
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <colorspace_fragment>',
      'gl_FragColor.rgb = pow(max(gl_FragColor.rgb, vec3(0.0)), vec3(0.45454545));'
    );
  };
  material.customProgramCacheKey = () => 'display-space-standard';
  return material;
}

function buildShipMesh(color, withLight) {
  const g = new THREE.Group();
  const col = new THREE.Color(color);
  const hullMat = new THREE.MeshStandardMaterial({
    color: col.clone().lerp(new THREE.Color(0x59636e), 0.72),
    metalness: 0.82, roughness: 0.3,
    emissive: col.clone().multiplyScalar(0.06), emissiveIntensity: 0.25,
  });
  const panelMat = new THREE.MeshStandardMaterial({ color: 0x2b333d, metalness: 0.84, roughness: 0.32 });
  const wingMat = new THREE.MeshStandardMaterial({ color: 0x171d26, metalness: 0.86, roughness: 0.36, side: THREE.DoubleSide });
  const finMat = new THREE.MeshStandardMaterial({ color: 0x10131f, metalness: 0.86, roughness: 0.34 });
  const engMat = new THREE.MeshStandardMaterial({ color: 0x0d0f18, metalness: 0.92, roughness: 0.28 });
  for (const mat of [hullMat, panelMat, wingMat, finMat, engMat]) displaySpaceStandard(mat);

  // Long, low planform with a pointed nose and a broad armoured tail. The
  // shape is extruded once; the separate wings below add the cruiser silhouette
  // without turning the hull into a stack of primitive boxes.
  const shape = new THREE.Shape();
  shape.moveTo(0, 3.4);
  shape.lineTo(0.72, 1.45);
  shape.lineTo(1.5, -0.55);
  shape.lineTo(1.9, -1.85);
  shape.lineTo(1.25, -2.6);
  shape.lineTo(0.55, -2.35);
  shape.lineTo(-0.55, -2.35);
  shape.lineTo(-1.25, -2.6);
  shape.lineTo(-1.9, -1.85);
  shape.lineTo(-1.5, -0.55);
  shape.lineTo(-0.72, 1.45);
  shape.closePath();
  const hullGeo = new THREE.ExtrudeGeometry(shape, { depth: 0.34, bevelEnabled: true, bevelSize: 0.08, bevelThickness: 0.07, bevelSegments: 2 });
  hullGeo.rotateX(-Math.PI / 2);
  const hull = new THREE.Mesh(hullGeo, hullMat);
  hull.rotation.y = Math.PI;
  g.add(hull);
  // A rounded central fuselage sits over the planform, giving the cruiser a
  // volumetric spine instead of a flat triangular top face.
  const fuselage = new THREE.Mesh(new THREE.SphereGeometry(1, 20, 12), hullMat);
  fuselage.scale.set(0.78, 0.34, 2.65);
  fuselage.position.set(0, 0.25, 0.05);
  g.add(fuselage);

  const addBox = (w, h, d, x, y, z, mat = panelMat) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    mesh.position.set(x, y, z);
    g.add(mesh);
    return mesh;
  };
  addBox(1.3, 0.16, 4.8, 0, -0.02, 0.1, finMat);       // belly plate
  addBox(0.55, 0.18, 4.6, 0, 0.34, 0.1);              // armoured spine
  addBox(0.85, 0.12, 1.5, 0, 0.43, 1.25);             // nose deck
  addBox(2.7, 0.18, 1.1, 0, 0.38, -1.72);             // rear engine deck
  for (const side of [-1, 1]) {
    const pod = addBox(0.42, 0.24, 2.35, side * 1.28, 0.25, -0.65);
    pod.rotation.y = side * 0.12;
    addBox(0.045, 0.035, 3.2, side * 0.46, 0.56, 0.1, finMat);
  }

  // Swept wings are a second extrusion, mirrored for the two sides. Their
  // broad, thin profile is the main Blade Runner cruiser cue.
  const wingShape = new THREE.Shape();
  wingShape.moveTo(0.42, 1.25);
  wingShape.lineTo(1.95, -0.55);
  wingShape.lineTo(2.18, -1.75);
  wingShape.lineTo(1.05, -2.15);
  wingShape.lineTo(0.42, -0.85);
  wingShape.closePath();
  const wingGeo = new THREE.ExtrudeGeometry(wingShape, { depth: 0.12, bevelEnabled: true, bevelSize: 0.04, bevelThickness: 0.035, bevelSegments: 1 });
  wingGeo.rotateX(-Math.PI / 2);
  const stripeMat = new THREE.MeshStandardMaterial({ color: 0x0a0a12, emissive: col, emissiveIntensity: 2.2, metalness: 0.5, roughness: 0.35 });
  for (const side of [-1, 1]) {
    const wing = new THREE.Mesh(wingGeo, wingMat);
    wing.rotation.y = Math.PI;
    wing.scale.x = side;
    wing.position.y = 0.04;
    g.add(wing);
    const stripe = addBox(0.08, 0.07, 2.7, side * 1.55, 0.25, -0.35, stripeMat);
    stripe.rotation.y = side * 0.18;
    const fin = addBox(0.12, 0.72, 1.35, side * 1.55, 0.55, -1.75, finMat);
    fin.rotation.z = side * -0.32;
    fin.rotation.y = side * 0.18;
  }

  // Elongated dark canopy, set into the spine rather than perched on top.
  const canopy = new THREE.Mesh(
    new THREE.SphereGeometry(0.5, 16, 10),
    new THREE.MeshStandardMaterial({ color: 0x0b1430, metalness: 0.94, roughness: 0.08, emissive: 0x173a66, emissiveIntensity: 0.55 })
  );
  canopy.scale.set(0.68, 0.32, 1.9);
  canopy.position.set(0, 0.60, 0.65);
  displaySpaceStandard(canopy.material);
  g.add(canopy);
  for (const side of [-1, 1]) addBox(0.06, 0.06, 2.5, side * 0.43, 0.62, 0.55, finMat);

  // Separate engine nacelles and rings give the rear a mechanical, layered
  // read instead of two flat circles stuck to the hull.
  const glowMat = new THREE.MeshBasicMaterial({ color: col, toneMapped: false });
  const engines = [];
  const glowTex = radialTexture();
  for (const side of [-1, 1]) {
    const cyl = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.42, 2.0), engMat);
    cyl.position.set(side * 1.25, 0.32, -1.65);
    g.add(cyl);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.29, 0.055, 6, 16), panelMat);
    ring.position.set(side * 1.25, 0.32, -2.68);
    ring.scale.set(1.35, 0.65, 1);
    g.add(ring);
    const disc = new THREE.Mesh(new THREE.CircleGeometry(0.19, 16), glowMat.clone());
    disc.position.set(side * 1.25, 0.32, -2.74);
    disc.scale.set(1.35, 0.65, 1);
    disc.rotation.y = Math.PI;
    g.add(disc);
    const spr = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, color: col, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false, opacity: 0.58 }));
    spr.scale.setScalar(1.05);
    spr.position.set(side * 1.25, 0.32, -2.80);
    g.add(spr);
    engines.push({ disc, spr, scale: 1.05 });
  }
  // A smaller centre thruster completes the cruiser's rear engine cluster.
  const centreCyl = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.32, 1.6), engMat);
  centreCyl.position.set(0, 0.32, -2.0);
  g.add(centreCyl);
  const centreRing = new THREE.Mesh(new THREE.TorusGeometry(0.22, 0.045, 6, 16), panelMat);
  centreRing.position.set(0, 0.32, -2.82);
  centreRing.scale.set(1.25, 0.55, 1);
  g.add(centreRing);
  const centreDisc = new THREE.Mesh(new THREE.CircleGeometry(0.14, 16), glowMat.clone());
  centreDisc.position.set(0, 0.32, -2.88);
  centreDisc.scale.set(1.25, 0.55, 1);
  centreDisc.rotation.y = Math.PI;
  g.add(centreDisc);
  const centreSprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, color: col, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false, opacity: 0.5 }));
  centreSprite.scale.setScalar(0.8);
  centreSprite.position.set(0, 0.32, -2.94);
  g.add(centreSprite);
  engines.push({ disc: centreDisc, spr: centreSprite, scale: 0.8 });

  const brakeMat = new THREE.MeshBasicMaterial({ color: 0x33060a, toneMapped: false });
  const brake = new THREE.Mesh(new THREE.BoxGeometry(1.2, 0.07, 0.1), brakeMat);
  brake.position.set(0, 0.58, -2.72);
  g.add(brake);

  const under = new THREE.Mesh(
    new THREE.PlaneGeometry(4.4, 6.4),
    new THREE.MeshBasicMaterial({ map: glowTex, color: col, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, opacity: 0.28, toneMapped: false })
  );
  under.rotation.x = -Math.PI / 2;
  under.position.y = -0.28;
  g.add(under);

  if (withLight) {
    const pl = new THREE.PointLight(col, 1.6, 16, 1.6);
    pl.position.set(0, -0.25, 0);
    g.add(pl);
  }

  const inner = new THREE.Group();
  inner.position.y = 0.42;
  while (g.children.length) inner.add(g.children[0]);
  g.add(inner);
  g.scale.setScalar(0.9);

  g.userData = { engines, under, brake, color: col };
  return g;
}

export class World {
  constructor(canvas, track) {
    this.track = track;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
    // adaptive resolution: hold framerate on weak machines by trading
    // sharpness, recover it when there is headroom
    this._prCap = HASH_LOW ? 1 : Math.min(devicePixelRatio, 1.75);
    this._pr = this._prCap;
    this.renderer.setPixelRatio(this._pr);
    this._fpsS = 60;
    this._prT = 0;
    this._lastNow = performance.now();
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.02;

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(FOG_COLOR, FOG_DENSITY);
    this.camera = new THREE.PerspectiveCamera(72, 1, 0.3, 9000);
    this.camera.layers.enable(1); // occluder set for the shaft depth prepass
    // depth prepass target: the volumetric shafts stop their march here
    this.depthRT = new THREE.WebGLRenderTarget(1, 1, {});
    this.depthRT.depthTexture = new THREE.DepthTexture(1, 1);
    this.depthRT.depthTexture.format = THREE.DepthFormat;
    this.depthRT.depthTexture.type = THREE.UnsignedIntType;
    this.depthMat = new THREE.MeshDepthMaterial();
    this.shaftU = makeShaftUniforms();
    this.adLightU = makeAdLightUniforms();

    // temporal motion blur: the scene renders to a target, then one pass
    // feedback-blends the previous frame in (weight from speed and boost,
    // plus a radial kick) before a plain copy to screen. Both passes are
    // raw copies, so display-space values pass through untouched — no
    // thresholding, no veil, unlike the bloom composer this replaced.
    const rtOpts = { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter };
    this._blurA = new THREE.WebGLRenderTarget(1, 1, rtOpts);
    this._blurA.samples = 4;
    this._blurOut = new THREE.WebGLRenderTarget(1, 1, rtOpts);
    this._blurPrev = new THREE.WebGLRenderTarget(1, 1, rtOpts);
    this._blurScene = new THREE.Scene();
    this._blurQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), null);
    this._blurScene.add(this._blurQuad);
    this._blurCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this._blendMat = new THREE.ShaderMaterial({
      uniforms: {
        tCur: { value: null }, tPrev: { value: null },
        uMix: { value: 0 }, uRadial: { value: 0 },
      },
      vertexShader: `
        varying vec2 vUv;
        void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
      fragmentShader: `
        varying vec2 vUv;
        uniform sampler2D tCur, tPrev; uniform float uMix, uRadial;
        void main() {
          vec3 col = texture2D(tCur, vUv).rgb;
          if (uRadial > 0.001) {
            // radial smear from the frame centre: the boost punch
            vec2 dir = (vUv - 0.5) * uRadial * 0.08;
            vec3 acc = col;
            for (int i = 1; i <= 6; i++) acc += texture2D(tCur, vUv - dir * (float(i) / 6.0)).rgb;
            col = acc / 7.0;
          }
          vec3 prev = texture2D(tPrev, vUv).rgb;
          // radial mask: the centre of frame (ship, road) stays sharp and the
          // periphery carries the streak — a speed vignette, not a smear
          float w = uMix * smoothstep(0.14, 0.5, length(vUv - 0.5));
          gl_FragColor = vec4(mix(col, prev, w), 1.0);
        }`,
      depthTest: false, depthWrite: false,
    });
    this._copyMat = new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: null } },
      vertexShader: `
        varying vec2 vUv;
        void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
      fragmentShader: `
        varying vec2 vUv; uniform sampler2D tDiffuse;
        void main() { gl_FragColor = vec4(texture2D(tDiffuse, vUv).rgb, 1.0); }`,
      depthTest: false, depthWrite: false,
    });

    this.time = 0;
    this.shakeAmp = 0;
    this.wallFlash = 0;
    this.boostFlash = 0;
    this.hitStop = 0;
    this._boostGlow = 0;
    this.chunkFactory = null; // endless mode: ChunkFactory whose uniforms we drive
    this.flybyS = 0;          // endless mode: frozen anchor of a flyby cam shot

    this._buildSky();
    this._buildLights();
    this._buildEnv();
    this._buildGrid();
    this._buildSmog();
    this._buildParticles();
    this._buildSkid();

    // camera state
    this.camPos = new THREE.Vector3(0, 20, -300);
    this.camLook = new THREE.Vector3();
    this.camUp = new THREE.Vector3(0, 1, 0);
    this.camRoll = 0;
    this._blend = 0.85;
    this.fov = 72;

    this._fr = {};
    this._v1 = new THREE.Vector3();
    this._v2 = new THREE.Vector3();
    this._v3 = new THREE.Vector3();
    this._v4 = new THREE.Vector3();
    this._v5 = new THREE.Vector3();
    this._tmpR = new THREE.Vector3();
    this._q1 = new THREE.Quaternion();
    this._axisX = new THREE.Vector3(1, 0, 0);
    this._axisZ = new THREE.Vector3(0, 0, 1);

    addEventListener('resize', () => this.resize());
    this.resize();

    // No post chain: the city's shaders write display-space straight to the
    // drawing buffer, and UnrealBloomPass on that pipeline veils the whole
    // frame in milky light (measured: even strength 0 lifts the mass). The
    // glow lives in the shaders and sprites instead — window cores, sodium
    // pools, shaft blades and engine halos all carry their own soft edges.
  }

  _buildSky() {
    const sky = new THREE.Mesh(
      new THREE.SphereGeometry(6000, 32, 20),
      new THREE.ShaderMaterial({
        vertexShader: 'varying vec3 vPos; void main(){ vPos = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
        fragmentShader: skyFrag,
        uniforms: { uSunDir: { value: SUN_DIR } },
        side: THREE.BackSide, depthWrite: false, fog: false,
      })
    );
    sky.renderOrder = -10;
    this.sky = sky;
    this.scene.add(sky);

    // stars
    const rnd = mulberry32(42);
    const N = 1500;
    const pos = new Float32Array(N * 3);
    const col = new Float32Array(N * 3);
    const c = new THREE.Color();
    for (let i = 0; i < N; i++) {
      const a = rnd() * Math.PI * 2;
      const e = Math.acos(rnd() * 0.95);
      const r = 5400;
      pos[i * 3] = r * Math.sin(e) * Math.cos(a);
      pos[i * 3 + 1] = Math.abs(r * Math.cos(e)) + 120;
      pos[i * 3 + 2] = r * Math.sin(e) * Math.sin(a);
      // stars are almost gone under the smog deck: a few cold pinpricks
      c.setHSL(0.55 + rnd() * 0.2, 0.25, 0.55 + rnd() * 0.2);
      col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b;
    }
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    sg.setAttribute('color', new THREE.BufferAttribute(col, 3));
    const stars = new THREE.Points(sg, new THREE.PointsMaterial({ size: 2.2, sizeAttenuation: false, vertexColors: true, transparent: true, opacity: 0.12, depthWrite: false, fog: false }));
    stars.renderOrder = -9;
    sky.add(stars); // parented: the sky follows the camera, the stars ride it
  }

  _buildEnv() {
    // tiny procedural environment so metallic ship hulls pick up neon
    // reflections instead of rendering black
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const env = new THREE.Scene();
    const mk = (color, intensity, w, h, px, py, pz, rx, ry) => {
      const m = new THREE.Mesh(
        new THREE.PlaneGeometry(w, h),
        new THREE.MeshBasicMaterial({ color: new THREE.Color(color).multiplyScalar(intensity), side: THREE.DoubleSide })
      );
      m.position.set(px, py, pz);
      m.rotation.set(rx, ry, 0);
      env.add(m);
    };
    env.add(new THREE.Mesh(
      new THREE.BoxGeometry(200, 200, 200),
      new THREE.MeshBasicMaterial({ color: 0x170e07, side: THREE.BackSide })
    ));
    mk(0xff5e3a, 1.5, 200, 50, 0, -20, -100, 0, 0);            // smog-lit horizon
    mk(0x2a1a0c, 0.9, 200, 60, 0, 60, 0, Math.PI / 2, 0);      // murk above
    mk(0x2a8a9a, 0.7, 80, 10, -99, 8, 0, 0, Math.PI / 2);      // faint teal sign
    mk(0x9a2a22, 0.7, 80, 10, 99, 4, 0, 0, -Math.PI / 2);      // faint red sign
    mk(0x6a5a4a, 0.45, 60, 60, 0, 99, 0, Math.PI / 2, 0);      // dim top light
    const rt = pmrem.fromScene(env, 0.05);
    this.scene.environment = rt.texture;
    this.scene.environmentIntensity = 1.0;
    pmrem.dispose();
  }

  _buildLights() {
    // smog kills the sky: ambient is a sodium murk from above, near-black below
    this.scene.add(new THREE.HemisphereLight(0x5a4028, 0x120b06, 1.1));
    const sun = new THREE.DirectionalLight(0xff9a5a, 1.15);
    sun.position.copy(SUN_DIR).multiplyScalar(400);
    this.scene.add(sun);
    const fill = new THREE.DirectionalLight(0x3a2a18, 0.35);
    fill.position.set(-200, 140, 260);
    this.scene.add(fill);
    // cool rim from behind so hulls never read as black silhouettes
    const rim = new THREE.DirectionalLight(0x8aa0b0, 0.35);
    rim.position.set(0, 120, -300);
    this.scene.add(rim);
  }

  _buildGrid() {
    const geo = new THREE.PlaneGeometry(26000, 26000);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.ShaderMaterial({
      vertexShader: worldVert,
      fragmentShader: gridFrag,
      uniforms: {
        uTime: { value: 0 },
        uFogColor: { value: fogColorUniform() },
        uFogDensity: { value: FOG_DENSITY },
        uLine: { value: new THREE.Color().setRGB(0.30, 0.14, 0.05) },
        uMajor: { value: new THREE.Color().setRGB(0.55, 0.24, 0.08) },
        uHorizon: { value: new THREE.Color(0.45, 0.22, 0.10) },
        ...makeLightUniforms(),
        ...this.shaftU,
        ...this.adLightU,
      },
      fog: false,
    });
    const m = new THREE.Mesh(geo, mat);
    m.position.y = GRID_Y;
    this.scene.add(m);
    this.gridMesh = m; // endless mode slides it under the camera; the pattern
                       // is computed in world space, so it never shifts
  }

  _buildSmog() {
    this.smogMats = [];
    const decks = [
      { y: GRID_Y + 14, tint: [0.46, 0.24, 0.10], a: 0.50 },
      { y: GRID_Y + 46, tint: [0.26, 0.15, 0.08], a: 0.32 },
      { y: GRID_Y + 62, tint: [0.34, 0.19, 0.10], a: 0.26 },
    ];
    for (const d of decks) {
      const geo = new THREE.PlaneGeometry(9000, 9000);
      geo.rotateX(-Math.PI / 2);
      const mat = new THREE.ShaderMaterial({
        vertexShader: worldVert, fragmentShader: smogFrag,
        uniforms: {
          uTime: { value: 0 },
          uTint: { value: new THREE.Vector3(...d.tint) },
          uAlpha: { value: d.a },
        },
        transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: false,
      });
      const m = new THREE.Mesh(geo, mat);
      m.position.y = d.y;
      m.renderOrder = 5;
      this.scene.add(m);
      this.smogMats.push(mat);
      (this.smogMeshes || (this.smogMeshes = [])).push(m);
    }
  }

  // ---- light cones: rooftop searchlights and street uplights bleeding
  // sodium beams into the smog ----
  _buildSkid() {
    const N = this.SKID_N = 240;
    const geo = new THREE.BufferGeometry();
    this.skidPos = new Float32Array(N * 4 * 3);
    this.skidA = new Float32Array(N * 4);
    geo.setAttribute('position', new THREE.BufferAttribute(this.skidPos, 3));
    geo.setAttribute('aA', new THREE.BufferAttribute(this.skidA, 1));
    const idx = [];
    for (let i = 0; i < N; i++) {
      const b = i * 4;
      idx.push(b, b + 1, b + 2, b + 1, b + 3, b + 2);
    }
    geo.setIndex(idx);
    const mat = new THREE.ShaderMaterial({
      vertexShader: `attribute float aA; varying float vA;
        void main() { vA = aA; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `varying float vA;
        void main() { gl_FragColor = vec4(0.30, 0.85, 1.0, vA * 0.5); }`,
      transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.frustumCulled = false;
    this.scene.add(mesh);
    this.skidMesh = mesh;
    this.skid = []; // {p, q, life, w}
  }

  addSkid(ship) {
    if (!this.skid || !ship.grounded) return;
    const q = ship.worldQuat;
    for (const sx of [-1.0, 1.0]) {
      const p = this._v1.set(sx, 0.06, -1.9).applyQuaternion(q).add(ship.worldPos).clone();
      this.skid.push({ p, q: q.clone(), life: 3.5, w: 0.5 + ship.drift * 0.5 });
    }
    while (this.skid.length > this.SKID_N) this.skid.shift();
  }

  _updateSkid(dt) {
    const N = this.SKID_N;
    for (let i = this.skid.length - 1; i >= 0; i--) {
      this.skid[i].life -= dt;
      if (this.skid[i].life <= 0) this.skid.splice(i, 1);
    }
    const count = this.skid.length;
    this.skidMesh.visible = count > 0;
    this.skidMesh.geometry.setDrawRange(0, count * 6);
    if (!count) return;
    const P = this.skidPos, A = this.skidA;
    for (let i = 0; i < N; i++) {
      const b = i * 4;
      const m = this.skid[i];
      if (!m) {
        P[b * 3 + 1] = -9999; P[b * 3 + 4] = -9999; P[b * 3 + 7] = -9999; P[b * 3 + 10] = -9999;
        A[b] = A[b + 1] = A[b + 2] = A[b + 3] = 0;
        continue;
      }
      // quad in the ship's frame: right x forward
      const q = m.q;
      const rx = 1 - 2 * (q.y * q.y + q.z * q.z), ry = 2 * (q.x * q.y + q.z * q.w), rz = 2 * (q.x * q.z - q.y * q.w);
      const fx = 2 * (q.x * q.z + q.y * q.w), fy = 2 * (q.y * q.z - q.x * q.w), fz = 1 - 2 * (q.x * q.x + q.y * q.y);
      const hw = 0.14 * m.w, hl = 0.62;
      const a = m.p;
      const x0 = a.x - rx * hw - fx * hl, y0 = a.y - ry * hw - fy * hl, z0 = a.z - rz * hw - fz * hl;
      const x1 = a.x + rx * hw - fx * hl, y1 = a.y + ry * hw - fy * hl, z1 = a.z + rz * hw - fz * hl;
      const x2 = a.x - rx * hw + fx * hl, y2 = a.y - ry * hw + fy * hl, z2 = a.z - rz * hw + fz * hl;
      const x3 = a.x + rx * hw + fx * hl, y3 = a.y + ry * hw + fy * hl, z3 = a.z + rz * hw + fz * hl;
      P[b * 3] = x0; P[b * 3 + 1] = y0; P[b * 3 + 2] = z0;
      P[b * 3 + 3] = x1; P[b * 3 + 4] = y1; P[b * 3 + 5] = z1;
      P[b * 3 + 6] = x2; P[b * 3 + 7] = y2; P[b * 3 + 8] = z2;
      P[b * 3 + 9] = x3; P[b * 3 + 10] = y3; P[b * 3 + 11] = z3;
      const al = Math.min(1, m.life / 3.5) * 0.9;
      A[b] = A[b + 1] = A[b + 2] = A[b + 3] = al;
    }
    this.skidMesh.geometry.attributes.position.needsUpdate = true;
    this.skidMesh.geometry.attributes.aA.needsUpdate = true;
  }

  addShipMesh(ship) {
    const mesh = buildShipMesh(ship.color, ship.isPlayer);
    this.scene.add(mesh);
    // trails: two ribbons (one per engine)
    const trails = [];
    const glowTex = radialTexture();
    for (let e = 0; e < 2; e++) {
      const N = 26;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(N * 2 * 3), 3));
      geo.setAttribute('aAlpha', new THREE.BufferAttribute(new Float32Array(N * 2), 1));
      const idx = [];
      for (let i = 0; i < N - 1; i++) {
        const b = i * 2;
        idx.push(b, b + 1, b + 2, b + 1, b + 3, b + 2);
      }
      geo.setIndex(idx);
      const mat = new THREE.ShaderMaterial({
        vertexShader: trailVert, fragmentShader: trailFrag,
        uniforms: { uColor: { value: new THREE.Color(ship.color) } },
        transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
      });
      const m = new THREE.Mesh(geo, mat);
      m.frustumCulled = false;
      this.scene.add(m);
      trails.push({ mesh: m, hist: [], N, e });
    }
    ship._mesh = mesh;
    ship._trails = trails;
    ship._phase = Math.random() * 10;
    return mesh;
  }

  removeShipMesh(ship) {
    if (ship._mesh) this.scene.remove(ship._mesh);
    if (ship._trails) for (const t of ship._trails) this.scene.remove(t.mesh);
    ship._mesh = null; ship._trails = null;
  }

  // ---- particles ----
  _buildParticles() {
    // sparks
    const N = 260;
    this.sparkN = N;
    this.sparkPos = new Float32Array(N * 3);
    this.sparkCol = new Float32Array(N * 3);
    this.sparkVel = new Float32Array(N * 3);
    this.sparkLife = new Float32Array(N);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.sparkPos, 3));
    g.setAttribute('aColor', new THREE.BufferAttribute(this.sparkCol, 3));
    const mat = new THREE.ShaderMaterial({
      vertexShader: sparkVert, fragmentShader: sparkFrag,
      transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
    });
    this.sparks = new THREE.Points(g, mat);
    this.sparks.frustumCulled = false;
    this.scene.add(this.sparks);
    this._glowTex = radialTexture();

    // speed lines
    const M = 190;
    this.lineN = M;
    this.linePos = new Float32Array(M * 2 * 3);
    const lg = new THREE.BufferGeometry();
    lg.setAttribute('position', new THREE.BufferAttribute(this.linePos, 3));
    const lm = new THREE.LineBasicMaterial({ color: 0x9fd8ff, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
    this.speedLines = new THREE.LineSegments(lg, lm);
    this.speedLines.frustumCulled = false;
    this.scene.add(this.speedLines);
    this.lineAnchors = [];
    for (let i = 0; i < M; i++) this.lineAnchors.push(new THREE.Vector3(0, -9999, 0));
  }

  spawnSparks(pos, n, color, speed = 14) {
    const c = new THREE.Color(color);
    let spawned = 0;
    for (let i = 0; i < this.sparkN && spawned < n; i++) {
      if (this.sparkLife[i] > 0) continue;
      this.sparkLife[i] = 0.35 + Math.random() * 0.4;
      this.sparkPos[i * 3] = pos.x; this.sparkPos[i * 3 + 1] = pos.y; this.sparkPos[i * 3 + 2] = pos.z;
      const a = Math.random() * Math.PI * 2, b = Math.random() * Math.PI;
      const v = speed * (0.4 + Math.random() * 0.8);
      this.sparkVel[i * 3] = v * Math.sin(b) * Math.cos(a);
      this.sparkVel[i * 3 + 1] = v * Math.cos(b) * 0.7 + 3;
      this.sparkVel[i * 3 + 2] = v * Math.sin(b) * Math.sin(a);
      this.sparkCol[i * 3] = c.r; this.sparkCol[i * 3 + 1] = c.g; this.sparkCol[i * 3 + 2] = c.b;
      spawned++;
    }
  }

  // ---- pick the beam volumes nearest the camera into the shared uniform ----
  _updateShaftUniforms(camPos) {
    const cands = [];
    const push = (x, z, r, ph) => {
      const dx = x - camPos.x, dz = z - camPos.z;
      cands.push([dx * dx + dz * dz, x, z, r, ph]);
    };
    if (this.chunkFactory) {
      for (const rec of this.chunkFactory.chunks.values()) {
        if (rec.shafts) for (const s of rec.shafts) push(s.x, s.z, s.r, s.ph);
      }
    }
    cands.sort((a, b) => a[0] - b[0]);
    const u = this.shaftU.uShaft.value;
    for (let i = 0; i < u.length; i++) {
      if (i < cands.length) u[i].set(cands[i][1], cands[i][2], cands[i][3], cands[i][4]);
      else u[i].set(0, -9999, 0, 0);
    }
  }

  // ---- nearest live billboards and holograms into the shared spill uniforms
  _updateAdLights(camPos, dt) {
    if (HASH_NOPool) {
      for (const v of this.adLightU.uAP.value) v.set(0, -9999, 0, 0);
      return;
    }
    const cands = [];
    if (this.chunkFactory) {
      for (const rec of this.chunkFactory.chunks.values()) {
        for (const a of rec.ads || []) {
          const dx = a.x - camPos.x, dy = a.y - camPos.y, dz = a.z - camPos.z;
          cands.push([dx * dx + dy * dy + dz * dz, a]);
        }
        for (const a of rec.holoGlows || []) {
          const dx = a.x - camPos.x, dy = a.y - camPos.y, dz = a.z - camPos.z;
          cands.push([dx * dx + dy * dy + dz * dz, a]);
        }
      }
    }
    cands.sort((p, q) => p[0] - q[0]);
    // Per-source eased intensity: slot membership changes discretely as the
    // car moves, and a hard swap blinks the wash on at full strength. Each
    // source eases toward its rank-faded target instead, so entering and
    // leaving the pool crossfades. Keyed by object identity holding plain
    // numbers — no string keys, no per-frame object churn.
    const ease = this._adEase || (this._adEase = new Map());
    const seen = this._adSeen || (this._adSeen = new Set());
    seen.clear();
    const k = Math.min(1, dt * 4);
    const out = [];
    for (let i = 0; i < cands.length && i < 40; i++) {
      const a = cands[i][1];
      seen.add(a);
      const fade = i < 5 ? 1 : i < 8 ? (8 - i) / 3 : 0;
      const e0 = ease.get(a) || 0;
      const e = e0 + (a.int * fade - e0) * k;
      ease.set(a, e);
      if (e > 0.004) out.push([e, a]);
    }
    for (const [a, e0] of ease) {
      if (seen.has(a)) continue;
      const e = e0 * Math.max(0, 1 - dt * 4);
      if (e < 0.004) ease.delete(a);
      else { ease.set(a, e); out.push([e, a]); }
    }
    out.sort((p, q) => q[0] - p[0]);
    const ap = this.adLightU.uAP.value, ac = this.adLightU.uAC.value;
    for (let i = 0; i < ap.length; i++) {
      if (i < out.length && i < ap.length) {
        const a = out[i][1];
        const wm = a.s != null ? holoFault(this.time, a.s) : 1;
        ap[i].set(a.x, a.y, a.z, out[i][0] * wm);
        ac[i].setRGB(a.r, a.g, a.b);
      } else ap[i].set(0, -9999, 0, 0);
    }
  }

  addShake(x) { this.shakeAmp = Math.min(1.2, this.shakeAmp + x); }

  // ---- per-frame ----
  update(dt, ships, player, camMode, paused) {
    this.time += dt;
    const tr = this.track;

    // adaptive resolution: the dt above is clamped by the frame loop, so the
    // fps estimate uses the real clock. Step the pixel ratio down when the
    // machine cannot hold framerate, back up when it can.
    const now = performance.now();
    const rdt = (now - this._lastNow) / 1000;
    this._lastNow = now;
    if (rdt > 0 && rdt < 1) this._fpsS += (1 / rdt - this._fpsS) * 0.06;
    this._prT += dt;
    if (this._prT > 1.5) {
      this._prT = 0;
      let pr = this._pr;
      if (this._fpsS < 28) pr = Math.max(0.6, pr - 0.25);
      else if (this._fpsS > 52) pr = Math.min(this._prCap, pr + 0.25);
      if (pr !== this._pr) {
        this._pr = pr;
        this.renderer.setPixelRatio(pr);
        this.resize();
      }
    }

    // uniforms
    if (this.chunkFactory) {
      this.chunkFactory.updateUniforms(this.time, this._boostGlow, this.wallFlash);
    }
    if (this.chunkFactory) this.chunkFactory.updateLights(this.time, this.camera.position);
    if (this.chunkFactory && !this._gridLightsBound) {
      // The grid was built before the chunk factory existed, so give it the
      // factory's live light pool rather than a second, permanently dark one.
      for (const [name, uniform] of Object.entries(this.chunkFactory.lightU)) {
        this.gridMesh.material.uniforms[name] = uniform;
      }
      this._gridLightsBound = true;
    }
    if (this.chunkFactory && !this._shaftUBound) {
      // one shared beam array for city walls, street floor and grid alike
      this.chunkFactory.cityMat.uniforms.uShaft = this.shaftU.uShaft;
      this.chunkFactory.cityMat.uniforms.uAP = this.adLightU.uAP;
      this.chunkFactory.cityMat.uniforms.uAC = this.adLightU.uAC;
      this._shaftUBound = true;
    }
    this._updateAdLights(this.camera.position, dt);
    this._updateShaftUniforms(this.camera.position);
    for (const m of this.smogMats) m.uniforms.uTime.value = this.time;
    if (this.gridMesh) this.gridMesh.material.uniforms.uTime.value = this.time;
    const bg = player && (player.boostActive || player.boostTimer > 0) ? 1 : 0;
    this._boostGlow = damp(this._boostGlow || 0, bg, 6, dt);
    this.wallFlash = Math.max(0, this.wallFlash - dt * 2.4);
    this.boostFlash = Math.max(0, this.boostFlash - dt * 3);

    // ships
    const camPos = this.camera.position;
    for (const ship of ships) {
      const mesh = ship._mesh;
      if (!mesh) continue;
      mesh.position.copy(ship.worldPos);
      // hover bob
      if (ship.grounded && !ship.falling) {
        this._v1.copy(ship.frame.up).multiplyScalar(Math.sin(this.time * 2.7 + ship._phase) * 0.045);
        mesh.position.add(this._v1);
      }
      // orientation: frame quat * pitch * roll
      this._q1.setFromAxisAngle(this._axisX, -ship.visPitch);
      mesh.quaternion.copy(ship.worldQuat).multiply(this._q1);
      this._q1.setFromAxisAngle(this._axisZ, ship.visRoll);
      mesh.quaternion.multiply(this._q1);
      // invuln flicker
      mesh.visible = ship.invulnT <= 0 || Math.floor(this.time * 14) % 2 === 0;

      // engine glow
      const glow = 0.55 + 0.9 * ship.speedNorm + (ship.boostActive ? 0.9 : 0) + (ship.boostTimer > 0 ? 0.4 : 0);
      const ud = mesh.userData;
      for (const e of ud.engines) {
        e.disc.material.color.copy(ud.color).multiplyScalar(clamp(glow, 0.3, 2.4));
        e.spr.material.opacity = clamp(0.22 + glow * 0.25, 0, 0.85);
        const spriteScale = (e.scale || 1.0) * (0.85 + glow * 0.25);
        e.spr.scale.set(spriteScale * 1.2, spriteScale * 0.65, 1);
      }
      ud.under.material.opacity = ship.grounded ? 0.24 + 0.06 * Math.sin(this.time * 3 + ship._phase) : 0.08;
      if (ud.brake) {
        const b = ship.brakeGlow || 0;
        ud.brake.material.color.setRGB(0.08 + b * 0.9, 0.01 + b * 0.04, 0.02 + b * 0.06);
      }

      // trails
      const fade = clamp((ship.speedNorm - 0.22) * 3, 0, 1) * (ship.boostActive ? 1.3 : 1);
      for (const t of ship._trails) {
        const showTrail = fade > 0.001;
        t.mesh.visible = showTrail;
        const local = this._v2.set(t.e === 0 ? -1.125 : 1.125, 0.67, -2.55);
        local.applyQuaternion(ship.worldQuat).add(ship.worldPos);
        if (t.hist.length === 0) {
          for (let i = 0; i < t.N; i++) t.hist.push(local.clone());
        } else {
          t.hist.unshift(local.clone());
          if (t.hist.length > t.N) t.hist.pop();
        }
        if (showTrail) this._updateTrail(t, fade, dt);
      }
    }

    // sparks
    {
      const p = this.sparkPos, v = this.sparkVel, life = this.sparkLife;
      let active = 0;
      for (let i = 0; i < this.sparkN; i++) {
        if (life[i] <= 0) { p[i * 3 + 1] = -9999; continue; }
        life[i] -= dt;
        v[i * 3 + 1] -= 26 * dt;
        p[i * 3] += v[i * 3] * dt;
        p[i * 3 + 1] += v[i * 3 + 1] * dt;
        p[i * 3 + 2] += v[i * 3 + 2] * dt;
        const f = clamp(life[i] * 2.2, 0, 1);
        this.sparkCol[i * 3] *= (0.92 + 0.08 * f);
        if (life[i] > 0) active++;
      }
      this.sparks.visible = active > 0;
      if (active) {
        this.sparks.geometry.attributes.position.needsUpdate = true;
        this.sparks.geometry.attributes.aColor.needsUpdate = true;
      }
    }

    this._updateSkid(dt);

    // speed lines
    {
      const sn = player ? player.speedNorm : 0;
      const targetOp = clamp((sn - 0.45) * 1.7, 0, 0.65) + this.boostFlash * 0.3;
      this.speedLines.material.opacity = damp(this.speedLines.material.opacity, targetOp, 8, dt);
      const showLines = this.speedLines.material.opacity > 0.01 && !!player;
      this.speedLines.visible = showLines;
      if (showLines) {
        const fwd = this._v1.set(0, 0, 1).applyQuaternion(this.camera.quaternion);
        const upv = this._v2.set(0, 1, 0).applyQuaternion(this.camera.quaternion);
        const len = 3 + sn * 16 + this.boostFlash * 8;
        for (let i = 0; i < this.lineN; i++) {
          const a = this.lineAnchors[i];
          const dx = a.x - camPos.x, dy = a.y - camPos.y, dz = a.z - camPos.z;
          const along = dx * fwd.x + dy * fwd.y + dz * fwd.z;
          if (along < -10 || along > 130 || a.y < -5000) {
            // respawn ahead of camera
            const t = 25 + Math.random() * 95;
            const ang = Math.random() * Math.PI * 2;
            const rad = 3.5 + Math.random() * 11;
            const rgt = this._tmpR.set(0, 0, 0);
            rgt.crossVectors(upv, fwd); // right = up x fwd
            a.copy(camPos)
              .addScaledVector(fwd, t)
              .addScaledVector(rgt, Math.cos(ang) * rad)
              .addScaledVector(upv, Math.sin(ang) * rad * 0.7);
          }
          const lp = this.linePos;
          lp[i * 6] = a.x; lp[i * 6 + 1] = a.y; lp[i * 6 + 2] = a.z;
          lp[i * 6 + 3] = a.x - fwd.x * len;
          lp[i * 6 + 4] = a.y - fwd.y * len;
          lp[i * 6 + 5] = a.z - fwd.z * len;
        }
        this.speedLines.geometry.attributes.position.needsUpdate = true;
      }
    }

    this._updateCamera(dt, player, camMode);
    this.sky.position.copy(camPos);
    // the ground grid and smog decks ride under the camera: their patterns
    // are world-space (grid) or camera-centred (smog), so nothing slides
    this.gridMesh.position.x = camPos.x;
    this.gridMesh.position.z = camPos.z;
    for (const m of this.smogMeshes) {
      m.position.x = camPos.x;
      m.position.z = camPos.z;
    }
    if (this.depthRT) {
      const shaftMat = this.chunkFactory && this.chunkFactory.shaftMat;
      if (shaftMat) {
        shaftMat.uniforms.uDepth.value = this.depthRT.depthTexture;
        shaftMat.uniforms.uNear.value = this.camera.near;
        shaftMat.uniforms.uFar.value = this.camera.far;
        shaftMat.uniforms.uInvRes.value.set(1 / this._renderW, 1 / this._renderH);
        // occluder-only depth pass so the beam march can stop at a tower face
        const cam = this.camera;
        const mask = cam.layers.mask;
        const prev = this.scene.overrideMaterial;
        cam.layers.set(1);
        this.scene.overrideMaterial = this.depthMat;
        this.renderer.setRenderTarget(this.depthRT);
        this.renderer.render(this.scene, cam);
        this.scene.overrideMaterial = prev;
        cam.layers.mask = mask;
        this.renderer.setRenderTarget(null);
      }
    }
    // ---- temporal motion blur ----
    const snB = player ? player.speedNorm : 0;
    const T = 0.02 + 0.13 * clamp(snB, 0, 1.1) + 0.10 * this._boostGlow;
    const bw = this._blurWarm > 0 ? Math.min(Math.exp(-dt / T), 0.92) : 0;
    this._blurWarm = (this._blurWarm || 0) + 1;
    this.renderer.setRenderTarget(this._blurA);
    this.renderer.render(this.scene, this.camera);
    this._blendMat.uniforms.tCur.value = this._blurA.texture;
    this._blendMat.uniforms.tPrev.value = this._blurPrev.texture;
    this._blendMat.uniforms.uMix.value = bw;
    this._blendMat.uniforms.uRadial.value = 0.45 * this._boostGlow;
    this._blurQuad.material = this._blendMat;
    this.renderer.setRenderTarget(this._blurOut);
    this.renderer.render(this._blurScene, this._blurCam);
    const btmp = this._blurPrev; this._blurPrev = this._blurOut; this._blurOut = btmp;
    this._copyMat.uniforms.tDiffuse.value = this._blurPrev.texture;
    this._blurQuad.material = this._copyMat;
    this.renderer.setRenderTarget(null);
    this.renderer.render(this._blurScene, this._blurCam);
  }

  _updateTrail(t, fade, dt) {
    const posAttr = t.mesh.geometry.attributes.position;
    const aAttr = t.mesh.geometry.attributes.aAlpha;
    const hist = t.hist;
    const n = Math.min(hist.length, t.N);
    for (let i = 0; i < t.N; i++) {
      const p = hist[Math.min(i, n - 1)] || hist[0];
      const q = hist[Math.min(i + 1, n - 1)] || p;
      let dx = p.x - q.x, dy = p.y - q.y, dz = p.z - q.z;
      const l = Math.hypot(dx, dy, dz) || 1;
      dx /= l; dy /= l; dz /= l;
      // side = dir x toCamera
      const tx = this.camera.position.x - p.x, ty = this.camera.position.y - p.y, tz = this.camera.position.z - p.z;
      let sx = dy * tz - dz * ty, sy = dz * tx - dx * tz, sz = dx * ty - dy * tx;
      const sl = Math.hypot(sx, sy, sz) || 1;
      const w = 0.10 * (1 - i / t.N) * (0.4 + fade);
      sx = (sx / sl) * w; sy = (sy / sl) * w; sz = (sz / sl) * w;
      posAttr.setXYZ(i * 2, p.x + sx, p.y + sy, p.z + sz);
      posAttr.setXYZ(i * 2 + 1, p.x - sx, p.y - sy, p.z - sz);
      const a = Math.pow(1 - i / t.N, 1.6) * fade * 0.5;
      aAttr.setX(i * 2, a);
      aAttr.setX(i * 2 + 1, a);
    }
    posAttr.needsUpdate = true;
    aAttr.needsUpdate = true;
  }

  groundedCamBlend(player, dt) {
    // The camera up-vector rides the track frame ONLY where the track goes
    // vertical (the loop). On normal track it stays near world-up so the
    // banking reads off the surface tilt against a level horizon; rolling
    // fully with the bank made corners read backwards.
    const vert = smoothstep(0.25, 0.65, Math.abs(player.frame.tan.y));
    const target = player.falling ? 0.15 : 0.22 + 0.72 * vert;
    this._blend = damp(this._blend, target, 6, dt);
    return this._blend;
  }

  _updateCamera(dt, player, mode) {
    const cam = this.camera;
    this.shakeAmp *= Math.exp(-3.2 * dt);
    let targetFov = 72;

    if (mode === 'flyby' && player) {
      // trackside flyby: the camera sits frozen on the ribbon ahead of the
      // ship (drive.js pins world.flybyS) and the ship streams past the lens
      const pf = this.track.frameAt(this.flybyS, this._ffr || (this._ffr = {}));
      this._v3.copy(pf.pos).addScaledVector(pf.up, 3.6).addScaledVector(pf.right, 4.8);
      this.camPos.lerp(this._v3, 1 - Math.exp(-5 * dt));
      this.camLook.lerp(this._v1.copy(player.worldPos), 1 - Math.exp(-10 * dt));
      targetFov = 64;
      this.camRoll = damp(this.camRoll, 0, 4, dt);
    } else if (player) {
      const sn = player.speedNorm;
      const fr = player.frame;
      const fwd = this._v1.set(0, 0, 1).applyQuaternion(player.worldQuat);
      const up = this._v2.copy(fr.up);
      // anchor: behind the hull along its heading, lifted along the TRACK up
      const dist = 6.4 + 2.8 * sn + (player.boostActive ? 0.7 : 0);
      const height = 2.3 + 0.75 * sn;
      // smoothing gets stiff with speed so the camera never trails 15 m at
      // 500 km/h; a velocity feed-forward cancels the residual steady-state lag
      const lam = 16 + 34 * sn;
      const k = 1 - Math.exp(-lam * dt);
      this._v3.copy(player.worldPos)
        .addScaledVector(fwd, -dist)
        .addScaledVector(up, height)
        .addScaledVector(fr.right, -player.vt * 0.010)
        .addScaledVector(fwd, player.vf / lam)
        .addScaledVector(fr.right, player.vt / lam);
      this.camPos.lerp(this._v3, k);
      const lookDesired = this._v4.copy(player.worldPos)
        .addScaledVector(fwd, 12 + 26 * sn)
        .addScaledVector(up, 1.2);
      this.camLook.lerp(lookDesired, 1 - Math.exp(-15 * dt));
      targetFov = 70 + 22 * sn + (player.boostActive ? 4 : 0);
      const rollT = player.visRoll * 0.5;
      this.camRoll = damp(this.camRoll, rollT, 6, dt);
      // camera up rides the track frame so banks and the loop read as banks
      this._v5.copy(UP).lerp(fr.up, this.groundedCamBlend(player, dt));
      this.camUp.lerp(this._v5, 1 - Math.exp(-10 * dt)).normalize();
    }

    this.fov = damp(this.fov, targetFov, 5, dt);
    if (Math.abs(cam.fov - this.fov) > 0.01) { cam.fov = this.fov; cam.updateProjectionMatrix(); }

    if (mode !== 'chase') this.camUp.lerp(UP, 1 - Math.exp(-4 * dt)).normalize();
    cam.position.copy(this.camPos);
    cam.up.copy(this.camUp);
    cam.lookAt(this.camLook);
    // shake + roll
    const sh = this.shakeAmp + (player && !player.falling ? player.speedNorm * player.speedNorm * 0.006 : 0);
    if (sh > 0.001) {
      cam.position.x += (Math.random() - 0.5) * sh * 0.9;
      cam.position.y += (Math.random() - 0.5) * sh * 0.7;
      cam.position.z += (Math.random() - 0.5) * sh * 0.9;
    }
    cam.rotateZ(this.camRoll + (Math.random() - 0.5) * sh * 0.05);
  }

  resize() {
    const w = innerWidth, h = innerHeight;
    const pr = this.renderer.getPixelRatio();
    const rw = Math.max(1, Math.floor(w * pr));
    const rh = Math.max(1, Math.floor(h * pr));
    this._renderW = rw;
    this._renderH = rh;
    this.renderer.setSize(w, h);
    if (this.depthRT) {
      // RenderTarget.setSize() resizes color textures, but a separately
      // assigned DepthTexture needs its image dimensions updated as well.
      if (this.depthRT.depthTexture) {
        this.depthRT.depthTexture.image.width = rw;
        this.depthRT.depthTexture.image.height = rh;
        this.depthRT.depthTexture.needsUpdate = true;
      }
      this.depthRT.setSize(rw, rh);
      this.depthRT.dispose();
    }
    for (const rt of [this._blurA, this._blurOut, this._blurPrev]) rt.setSize(rw, rh);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }
}

// tiny helper: deep-ish clone of uniform objects sharing Color/number values
function structuredCloneish(o) {
  const out = {};
  for (const k in o) out[k] = { value: o[k].value };
  return out;
}

export const SHAFT_SLOTS = 8;
// shared uniform block: the nearest beam volumes to the camera, so city walls
// and the street floor can pick up scattered light on the beams' own phase
export function makeShaftUniforms() {
  return {
    uShaft: { value: Array.from({ length: SHAFT_SLOTS }, () => new THREE.Vector4(0, -9999, 0, 0)) },
  };
}

// Volumetric light shafts: instanced cylinder proxies the fragment shader
// ray-marches through in world space — a fog beam with real depth. Density is
// analytic (soft radial falloff, hot at the street and dying upward), jittered
// per fragment to hide banding, and the march stops at the first occluding
// surface using the depth prepass texture, so towers genuinely cut the beams.
export function makeShaftMat() {
  return new THREE.ShaderMaterial({
    vertexShader: `
      varying vec3 vWorld; varying vec3 vC0; varying vec3 vC1; varying vec3 vC2; varying vec3 vC3;
      void main() {
        vC0 = instanceMatrix[0].xyz;
        vC1 = instanceMatrix[1].xyz;
        vC2 = instanceMatrix[2].xyz;
        vC3 = instanceMatrix[3].xyz;
        vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
        vWorld = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }`,
    fragmentShader: `
      #include <packing>
      varying vec3 vWorld; varying vec3 vC0; varying vec3 vC1; varying vec3 vC2; varying vec3 vC3;
      uniform float uTime; uniform sampler2D uDepth; uniform vec2 uInvRes;
      uniform float uNear; uniform float uFar; uniform float uDensity;
      void main() {
        vec3 ro = cameraPosition;
        vec3 rd = normalize(vWorld - ro);
        // instance frame: axis = column 1, radius = column 0 length, centre = col 3
        vec3 axis = normalize(vC1);
        float hh = 0.5 * length(vC1);
        float R = length(vC0);
        vec3 oc = ro - vC3;
        float dAx = dot(rd, axis);
        vec3 op = oc - axis * dot(oc, axis);
        vec3 dp = rd - axis * dAx;
        float a = dot(dp, dp);
        float b = 2.0 * dot(op, dp);
        float c = dot(op, op) - R * R;
        float disc = b * b - 4.0 * a * c;
        if (disc < 0.0) discard;
        float sq = sqrt(disc);
        float tA = (-b - sq) / (2.0 * a);
        float tB = (-b + sq) / (2.0 * a);
        float tY0, tY1;
        if (abs(dAx) < 1e-4) { if (abs(dot(oc, axis)) > hh) discard; tY0 = -1e9; tY1 = 1e9; }
        else { float y0 = (-hh - dot(oc, axis)) / dAx; float y1 = (hh - dot(oc, axis)) / dAx;
               tY0 = min(y0, y1); tY1 = max(y0, y1); }
        float tEnter = max(max(tA, tY0), 0.0);
        float tExit = min(tB, tY1);
        if (tExit <= tEnter) discard;
        // occlusion: stop the march at the first surface in front of the beam
        float tOcc = tExit;
        float dz = texture2D(uDepth, gl_FragCoord.xy * uInvRes).x;
        if (dz < 1.0) {
          float vz = perspectiveDepthToViewZ(dz * 2.0 - 1.0, uNear, uFar);
          vec3 rdV = (viewMatrix * vec4(rd, 0.0)).xyz;
          tOcc = min(tExit, (-vz) / max(-rdV.z, 1e-4));
          if (tOcc <= tEnter) discard;
        }
        const int STEPS = 18;
        float stepLen = (tOcc - tEnter) / float(STEPS);
        float jit = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453 + uTime);
        float seed = fract(vC3.x * 0.131 + vC3.z * 0.071);
        vec3 XA = normalize(vC0), ZA = normalize(vC2);
        float acc = 0.0;
        for (int i = 0; i < STEPS; i++) {
          float t = tEnter + (float(i) + jit) * stepLen;
          vec3 w = (ro + rd * t) - vC3;
          float hF = clamp(dot(w, axis) / (2.0 * hh) + 0.5, 0.0, 1.0);
          // the column sways more the higher it climbs, like a heat plume
          vec3 wl = w - (XA * sin(uTime * 0.45 + seed * 6.283) + ZA * cos(uTime * 0.37 + seed * 4.1))
                    * (R * 0.8 * hF * hF);
          float rad = length(wl - axis * dot(wl, axis)) / R;
          float prof = smoothstep(1.0, 0.7, rad);           // hard-edged column, soft rim
          prof *= pow(1.0 - hF, 1.7);                       // hot at the floor, dies upward
          prof *= 0.82 + 0.18 * sin(hF * 24.0 - uTime * 2.6 + seed * 6.283); // density ripples rise
          prof *= 0.70 + 0.30 * sin(uTime * 1.1 + seed * 6.283);             // pulse; wall pools share it
          acc += prof * stepLen;
        }
        vec3 col = vec3(1.0, 0.52, 0.20) * acc * uDensity;
        col *= exp(-length(vWorld - ro) * 0.0016);          // smog eats the far beams
        gl_FragColor = vec4(col, 1.0);
      }`,
    uniforms: {
      uTime: { value: 0 },
      uDepth: { value: null },
      uInvRes: { value: new THREE.Vector2(1 / 1280, 1 / 720) },
      uNear: { value: 0.3 },
      uFar: { value: 9000 },
      uDensity: { value: 0.026 },
    },
    transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
    side: THREE.DoubleSide, fog: false,
  });
}

// sodium light cones (searchlights / uplights) bleeding into the smog;
// shared by the fixed city and the endless chunk factory
export function makeConeGlowMat() {
  return new THREE.ShaderMaterial({
    vertexShader: `
      varying vec2 vUv; varying vec3 vN; varying vec3 vW;
      void main() {
        vUv = uv;
        vN = normalize(mat3(modelMatrix) * normal);
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vW = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }`,
    fragmentShader: `
      varying vec2 vUv; varying vec3 vN; varying vec3 vW;
      uniform vec3 uColor;
      void main() {
        vec3 V = normalize(cameraPosition - vW);
        float face = abs(dot(normalize(vN), V));
        float soft = pow(face, 1.6);
        float along = smoothstep(0.0, 0.18, vUv.y) * pow(max(1.0 - vUv.y, 0.0), 1.6);
        // fade out right at the camera: passing beside a cone must not wash
        // the whole near view; the beam reads from a respectful distance
        float fd = length(cameraPosition - vW);
        float a = soft * along * 0.5 * smoothstep(12.0, 70.0, fd);
        gl_FragColor = vec4(uColor * a, a);
      }`,
    uniforms: { uColor: { value: new THREE.Color().setRGB(1.0, 0.62, 0.28) } },
    transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
    side: THREE.DoubleSide, fog: false,
  });
}

// Shared uniform block for the endless city's real lights: up to eight
// sodium/teal/red sources pooled onto facades and street by cityFrag and
// gridFrag. Few but real: local falloff, normal-aligned, flickering.
export const LIGHT_SLOTS = 10;
export const STRIP_SLOTS = 4;
export function makeLightUniforms() {
  return {
    uLP: { value: Array.from({ length: LIGHT_SLOTS }, () => new THREE.Vector3(0, -9999, 0)) },
    uLC: { value: Array.from({ length: LIGHT_SLOTS }, () => new THREE.Color(0, 0, 0)) },
    uLI: { value: new Array(LIGHT_SLOTS).fill(0) },
    // horizontal strip lights: line-segment pools on facades
    uSP: { value: Array.from({ length: STRIP_SLOTS }, () => new THREE.Vector3(0, -9999, 0)) },
    uSE: { value: Array.from({ length: STRIP_SLOTS }, () => new THREE.Vector3(0, -9999, 0)) },
    uSC: { value: Array.from({ length: STRIP_SLOTS }, () => new THREE.Color(0, 0, 0)) },
    uSI: { value: new Array(STRIP_SLOTS).fill(0) },
  };
}