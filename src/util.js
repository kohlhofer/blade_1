export const TAU = Math.PI * 2;
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
export const wrapAngle = (a) => { a = a % TAU; if (a > Math.PI) a -= TAU; if (a < -Math.PI) a += TAU; return a; };
export const damp = (cur, target, lambda, dt) => lerp(cur, target, 1 - Math.exp(-lambda * dt));

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function formatTime(sec) {
  if (sec == null || !isFinite(sec)) return '--:--.---';
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(3)}`;
}

// gamepad rumble: dual-rumble pulse, silently skipped when unsupported
export function rumble(strong, weak, ms) {
  try {
    const gp = (navigator.getGamepads ? navigator.getGamepads() : [])[0];
    const act = gp && gp.vibrationActuator;
    if (act && act.playEffect) {
      act.playEffect('dual-rumble', {
        duration: ms,
        strongMagnitude: Math.min(1, Math.max(0, strong)),
        weakMagnitude: Math.min(1, Math.max(0, weak)),
      });
    }
  } catch (_) { /* no haptics */ }
}

export function formatDelta(sec) {
  if (sec == null || !isFinite(sec)) return '';
  const sign = sec >= 0 ? '+' : '-';
  return `${sign}${Math.abs(sec).toFixed(3)}`;
}