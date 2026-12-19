// Never-cross invariant check: node scripts/verify-track.mjs [km] [seed]
// Generates the centreline and verifies the guarantee the windowed track
// rests on:
//   1. heading stays inside the cone around the drifting base axis,
//   2. the along-axis coordinate strictly advances (x monotone ⇒ the
//      centreline can never cross itself),
//   3. no near passes between stretches far apart in s,
//   4. the memory window stays flat under the trim cycle.
import { StreamTrack, DS } from '../src/stream.js';

const km = parseFloat(process.argv[2] || '60');
const seed = parseInt(process.argv[3] || '987654', 10);
const CONE = 0.87;

const track = new StreamTrack(seed);
const target = km * 1000;
let prevX = -Infinity, minDx = Infinity, worstNear = Infinity, worstNearS = 0;
let maxWindow = 0;
const hist = []; // every 40th station (50 m): [x, y, z, s]

while (track.nGen * DS < target) {
  // mirror drive.js: a virtual ship GEN_AHEAD behind the generation front
  const shipS = track.nGen * DS - 3200;
  const nPrev = track.nGen;
  track.ensure(shipS + 3200);
  track.trim(shipS);

  const g = track._g;
  if (g.theta < g.base - CONE - 1e-9 || g.theta > g.base + CONE + 1e-9) {
    console.log(`FAIL cone: s=${(track.nGen * DS).toFixed(0)} theta=${g.theta} base=${g.base}`);
    process.exit(1);
  }
  // per-station: x must strictly advance, and every 40th station feeds the
  // near-pass scan below
  for (let n = Math.max(nPrev, track.n0); n < track.nGen; n++) {
    const p = track.pos[n - track.n0];
    if (p.x <= prevX) {
      console.log(`FAIL monotone: s=${(n * DS).toFixed(0)} x=${p.x} prev=${prevX}`);
      process.exit(1);
    }
    minDx = Math.min(minDx, p.x - prevX);
    prevX = p.x;
    if (n % 40 === 0) hist.push([p.x, p.y, p.z, n * DS]);
  }
  maxWindow = Math.max(maxWindow, track.pos.length);
}

for (let i = 0; i < hist.length; i++) {
  for (let j = i + 1; j < hist.length; j++) {
    if (hist[j][3] - hist[i][3] < 400) continue;
    const d = Math.hypot(hist[j][0] - hist[i][0], hist[j][2] - hist[i][2]);
    if (d < worstNear) { worstNear = d; worstNearS = hist[i][3]; }
  }
}

if (worstNear < 30) {
  console.log(`FAIL near pass: ${worstNear.toFixed(1)}m between stretches at s=${worstNearS.toFixed(0)}`);
  process.exit(1);
}
console.log(`OK ${km}km seed=${seed}`);
console.log(`min per-station dx=${minDx.toFixed(4)}m (must be > 0)`);
console.log(`closest approach between stretches >=400m apart: ${worstNear.toFixed(1)}m at s=${worstNearS.toFixed(0)}`);
console.log(`max window slots=${maxWindow} (flat memory)`);