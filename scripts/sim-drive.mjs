// Headless endless-drive probe: node scripts/sim-drive.mjs [minutes] [seed]
// Drives the streaming track with the AI controller and reports health:
// falls, walls, speed sanity, generation cadence, memory window size.
import { StreamTrack, DS, CHUNK_LEN, GEN_AHEAD } from '../src/stream.js';
import { Ship, SHIP_CLASSES } from '../src/ship.js';
import { AIController } from '../src/ai.js';

const minutes = parseFloat(process.argv[2] || '10');
const seed = parseInt(process.argv[3] || '12345', 10);

const track = new StreamTrack(seed);
track.ensure(GEN_AHEAD + 400);

const ship = new Ship(track, SHIP_CLASSES[0], { name: 'TEST', color: 0x00eaff, isPlayer: true });
ship.reset(60, 0);
ship.vf = 110; // cruising start
const ctl = new AIController(track, 7);
ship.aiSkill = 0.955;

const dt = 1 / 60;
let t = 0;
let falls = 0, walls = 0, pads = 0, jumps = 0, respawns = 0, scrapes = 0;
let minV = Infinity, maxV = 0, sumV = 0, nSamples = 0;
let minY = Infinity, maxY = -Infinity;
let lastS = ship.s;
let stalls = 0;
const chunkTimes = [];
let attached = new Set();
const attachMargin = 2400, detachMargin = 650;

const t0 = Date.now();
let genMs = 0;
const endT = minutes * 60;
while (t < endT) {
  t += dt;
  const g0 = Date.now();
  track.ensure(ship.s + GEN_AHEAD);
  track.trim(ship.s);
  genMs += Date.now() - g0;

  // chunk attach/detach bookkeeping (mirrors drive.js)
  const kShip = Math.floor(ship.s / CHUNK_LEN);
  const kFront = Math.floor((ship.s + attachMargin) / CHUNK_LEN);
  for (let k = kShip; k <= kFront; k++) {
    if (!attached.has(k)) {
      const slice = track.sliceChunk(k);
      if (!slice) { console.log(`MISSING SLICE k=${k} shipS=${ship.s.toFixed(0)} n0=${track.n0} nGen=${track.nGen}`); process.exit(1); }
      attached.add(k);
      chunkTimes.push(Date.now());
    }
  }
  for (const k of [...attached]) {
    if ((k + 1) * CHUNK_LEN < ship.s - detachMargin) { attached.delete(k); }
  }

  const c = ctl.update(ship, dt);
  const ev = [];
  ship.update(dt, c, ev);
  for (const e of ev) {
    if (e.type === 'fall') falls++;
    else if (e.type === 'wall') walls++;
    else if (e.type === 'scrape') scrapes++;
    else if (e.type === 'pad') pads++;
    else if (e.type === 'jump') jumps++;
    else if (e.type === 'respawn') respawns++;
  }
  if (!isFinite(ship.s) || !isFinite(ship.y) || !isFinite(ship.vf)) {
    console.log('NaN state at t=' + t.toFixed(1), ship.s, ship.y, ship.vf);
    process.exit(1);
  }
  if (ship.s <= lastS + 1e-9) stalls++;
  lastS = ship.s;
  const v = ship.vf;
  if (v < minV) minV = v;
  if (v > maxV) maxV = v;
  sumV += v; nSamples++;
  const fr = track.frameAt(ship.s, {});
  if (fr.pos.y < minY) minY = fr.pos.y;
  if (fr.pos.y > maxY) maxY = fr.pos.y;
}

const wall = Date.now() - t0;
console.log(`seed=${seed} sim=${minutes}min wall=${wall}ms (ensure+trim ${genMs}ms)`);
console.log(`distance=${(ship.s / 1000).toFixed(2)}km avgV=${(sumV / nSamples).toFixed(1)}m/s minV=${minV.toFixed(1)} maxV=${maxV.toFixed(1)}`);
console.log(`falls=${falls} respawns=${respawns} walls=${walls} scrapes=${scrapes} pads=${pads} jumps=${jumps} stalls=${stalls}`);
let histN = 0;
for (const a of track._hist.values()) histN += a.length;
console.log(`trackY range=[${minY.toFixed(1)}, ${maxY.toFixed(1)}] chunksAttached=${chunkTimes.length} live=${attached.size} histPts=${histN} windowSlots=${track.pos.length}`);
console.log(`pads live=${track.pads.length} kickers live=${track.kickers.length} n0=${track.n0} nGen=${track.nGen} finV=${track.finV} finB=${track.finB}`);
// districts seen
const seen = new Set();
for (let s = 0; s < ship.s; s += 500) seen.add(track.districtAt(s));
console.log(`districts seen=${seen.size} current=${track.districtAt(ship.s)}`);