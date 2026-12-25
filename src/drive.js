// AURORA SPIRE — ENDLESS DRIVE
// The whole app: one ship on autopilot over an endlessly generated city
// track. No laps, no rivals, no menus — open the page and it flies forever.
//
// Hash options:
//   #seed=N   deterministic city + route
//   #t=SECS   fast-forward the sim before first paint (debug shots)
import * as THREE from 'three';
import { StreamTrack, CHUNK_LEN, GEN_AHEAD } from './stream.js';
import { ChunkFactory } from './chunks.js';
import { World } from './world.js';
import { Ship, SHIP_CLASSES } from './ship.js';
import { AIController } from './ai.js';
import { AudioSys } from './audio.js';
import { clamp } from './util.js';

const hash = location.hash;
const seedM = hash.match(/seed=(\d+)/);
const seed = seedM ? parseInt(seedM[1], 10) : (Math.random() * 0x7fffffff) >>> 0;

document.title = 'AURORA SPIRE — Endless Drive';

const driveUIDom = document.getElementById('driveUI');
if (driveUIDom) driveUIDom.style.display = '';

// ---------------------------------------------------------------- world
const canvas = document.getElementById('game');
const track = new StreamTrack(seed);
const world = new World(canvas, track);
const factory = new ChunkFactory();
world.chunkFactory = factory;

track.ensure(GEN_AHEAD + 600);

const player = new Ship(track, SHIP_CLASSES[0], { name: 'YOU', color: 0x00eaff, isPlayer: true });
player.cssColor = '#00eaff';
player.aiSkill = 0.955;
world.addShipMesh(player);
const ships = [player];
const ai = new AIController(track, 7);

const audio = new AudioSys();

// ---------------------------------------------------------------- chunk lifecycle
const ATTACH_AHEAD = 2400;   // chunks mesh up to this far ahead (inside the fog)
const DETACH_BEHIND = 650;
const attached = new Set();
let lastFront = track.nGen;

function manageChunks() {
  const s = player.s;
  track.ensure(s + GEN_AHEAD);
  track.trim(s);
  if (track.nGen !== lastFront) {
    factory.threaten(track, lastFront, track.nGen);
    lastFront = track.nGen;
  }

  const kFront = Math.floor((s + ATTACH_AHEAD) / CHUNK_LEN);
  const kMin = Math.max(0, Math.floor((s - DETACH_BEHIND) / CHUNK_LEN));
  for (let k = kMin; k <= kFront; k++) {
    if (attached.has(k)) continue;
    const slice = track.sliceChunk(k);
    if (!slice) continue;
    if (factory.attach(world.scene, track, slice)) attached.add(k);
  }
  // Deleting the current Set entry is safe during iteration and avoids
  // allocating a snapshot array on every frame.
  for (const k of attached) {
    if ((k + 1) * CHUNK_LEN < s - DETACH_BEHIND) {
      factory.detach(world.scene, k);
      attached.delete(k);
    }
  }
}

// pre-attach the opening chunks
manageChunks();

// ---------------------------------------------------------------- events
let scrapeCd = 0;
let driftCd = 0;
const events = [];
function handleEvents(events) {
  for (const ev of events) {
    switch (ev.type) {
      case 'pad':
        audio.pad(); world.boostFlash = 1; world.addShake(0.1);
        break;
      case 'jump':
        audio.jump(); world.addShake(0.12);
        break;
      case 'land': {
        const hard = ev.power > 30;
        world.addShake(clamp(ev.power / 55, 0.05, 0.4));
        world.spawnSparks(player.worldPos, 8, 0x9fd8ff, 8);
        audio.land(hard ? ev.power : ev.power * 0.6);
        if (hard) world.hitStop = 0.05;
        break;
      }
      case 'wall': {
        const p = clamp(ev.power / 26, 0.15, 1);
        world.wallFlash = 1;
        world.addShake(0.1 + p * 0.35);
        world.spawnSparks(player.worldPos, Math.round(6 + p * 12), 0xffc46b, 10 + ev.power * 0.5);
        audio.wall(ev.power);
        if (ev.power > 16) world.hitStop = 0.05;
        break;
      }
      case 'scrape':
        if (scrapeCd <= 0) { scrapeCd = 0.12; audio.scrape(ev.power); }
        break;
      case 'fall':
        audio.fall(); world.hitStop = 0.06;
        break;
      case 'respawn':
        audio.respawn();
        break;
    }
  }
}

// ---------------------------------------------------------------- districts
const districtEl = document.getElementById('driveDistrict');
let curDistrict = -1;
function updateDistrict() {
  const d = track.districtAt(player.s);
  if (d === curDistrict || !districtEl) return;
  curDistrict = d;
  // crossfade: fade out, swap the text, fade back in
  districtEl.classList.remove('show');
  setTimeout(() => {
    districtEl.textContent = 'SECTOR ' + String(d + 1).padStart(2, '0') + ' · ' + track.districtCfgAt(player.s + 50).name;
    districtEl.classList.add('show');
  }, 350);
}

// ---------------------------------------------------------------- flyby cam
let camMode = 'chase';
let flyby = null;         // {s, t0}
let nextFlyby = 30 + Math.random() * 25;
let runT = 0;

function updateCameraMode(dt) {
  runT += dt;
  if (!flyby && runT > nextFlyby) {
    flyby = { s: player.s + 120, t0: runT };
    camMode = 'flyby';
    world.flybyS = flyby.s;
  }
  if (flyby && (player.s > flyby.s - 30 || runT - flyby.t0 > 14)) {
    flyby = null;
    camMode = 'chase';
    nextFlyby = runT + 40 + Math.random() * 35;
  }
}

// ---------------------------------------------------------------- sim step
function step(dt) {
  manageChunks();
  scrapeCd -= dt; driftCd -= dt;
  const ctrl = ai.update(player, dt);
  events.length = 0;
  player.update(dt, ctrl, events);
  handleEvents(events);

  // drift feedback: sparks, skid marks, skid voice
  if (player.grounded && !player.falling && player.drift > 0.25) {
    world.spawnSparks(player.worldPos, player.drift > 0.6 ? 2 : 1, 0x9fd8ff, 8);
    if (driftCd <= 0) { driftCd = 0.18; audio.drift(player.drift); }
    world.addSkid(player);
  }
  // wall grind voice when hugging an edge
  let grind = 0;
  if (player.grounded && !player.falling &&
    Math.abs(player.t) > player.frame.width / 2 - 1.35 && player.vf > 25) {
    grind = clamp(player.vf / 90, 0.2, 1);
  }
  audio.setGrind(grind, player.speedNorm);
  audio.setMusicIntensity(clamp(player.speedNorm * 0.8 + (player.boostActive ? 0.35 : 0), 0, 1));
  audio.updateEngine(player, dt, true);

  updateCameraMode(dt);
  updateDistrict();
  world.update(dt, ships, player, camMode);
}

// ---------------------------------------------------------------- frame loop
let lastTs = 0;
function frame(ts) {
  requestAnimationFrame(frame);
  const dt = Math.min((ts - lastTs) / 1000 || 0.016, 1 / 30);
  lastTs = ts;
  if (paused) return;
  step(dt);
  idleT += dt;
  if (idleT > 8 && !uiHidden) {
    document.body.classList.add('idle');
    driveUI.style.opacity = '0';
  }
}

// ---------------------------------------------------------------- input / idle
const driveUI = document.getElementById('driveUI');
let uiHidden = false;
let idleT = 0;
let paused = false;

function wake() {
  idleT = 0;
  document.body.classList.remove('idle');
  if (!uiHidden) driveUI.style.opacity = '';
}

addEventListener('pointerdown', () => { wake(); enableAudio(); });
addEventListener('keydown', (e) => {
  wake();
  enableAudio();
  if (e.code === 'KeyM' && audio.ctx) {
    audio.musicOn = !audio.musicOn;
    if (audio.musicBus) audio.musicBus.gain.value = audio.musicOn ? 0.17 : 0;
  }
  if (e.code === 'KeyE') audio.setSfxOn(!audio.sfxOn);
  if (e.code === 'KeyH') {
    uiHidden = !uiHidden;
    driveUI.style.opacity = uiHidden ? '0' : '';
  }
});

let audioOn = false;
function enableAudio() {
  if (audioOn) return;
  audioOn = true;
  audio.init();
  audio.addEngine(player);
  audio.startMusic();
  const hint = document.getElementById('driveHint');
  if (hint) hint.classList.add('gone');
}

document.addEventListener('visibilitychange', () => {
  paused = document.hidden;
  if (!audio.ctx) return;
  if (document.hidden) audio.stopMusic();
  else if (audioOn) audio.startMusic();
});

// ---------------------------------------------------------------- boot
const ffM = hash.match(/t=(\d+)/);
if (ffM) {
  // deterministic fast-forward for headless screenshots
  const secs = parseFloat(ffM[1]);
  for (let t = 0; t < secs; t += 1 / 60) step(1 / 60);
  for (let i = 0; i < 90; i++) world.update(1 / 60, ships, player, camMode);
}
updateDistrict();
requestAnimationFrame(frame);

// debug hooks
window.__drive = {
  track, world, factory, player, ai, audio, seed,
  get state() { return { s: player.s, v: player.vf, camMode, chunks: attached.size, pr: world._pr }; },
  // pose helpers for screenshots: run the sim forward, or force a flyby now
  ff: (secs) => { for (let t = 0; t < secs; t += 1 / 60) step(1 / 60); },
  flyby: () => { flyby = { s: player.s + 120, t0: runT }; camMode = 'flyby'; world.flybyS = flyby.s; },
  pause: (p) => { paused = !!p; },
};

// ---- #fps: frame-rate readout for triage on weak machines
if (location.hash.includes('fps')) {
  const el = document.createElement('div');
  el.style.cssText = 'position:fixed;right:10px;top:10px;z-index:50;' +
    'font:12px/1.2 ui-monospace,monospace;color:#9fe8ff;background:rgba(0,0,0,.5);' +
    'padding:4px 8px;border-radius:4px;pointer-events:none';
  document.body.appendChild(el);
  let frames = 0, last = performance.now();
  const tick = (now) => {
    frames++;
    if (now - last >= 1000) {
      el.textContent = Math.round((frames * 1000) / (now - last)) + ' fps';
      frames = 0; last = now;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}