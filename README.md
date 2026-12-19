# AURORA SPIRE — Endless Drive

Open the page and it flies forever: one anti-grav ship on autopilot threading an
**endlessly generated track through an endless city**. No menus, no laps, no
rivals — a screensaver with a racing-game heart. The city, the route and the
districts are generated as you go; the ship never stops, never falls off
(it respawns itself), and the camera occasionally cuts to a trackside flyby.

Runs entirely in the browser (Three.js + vanilla JS, Vite dev server).

## Run

```sh
npm install
npm run dev        # vite dev server
```

Open the printed URL. Click once for sound (browser autoplay rules);
`M` toggles music, `H` hides the UI chrome, and after 8 s of no input the
chrome fades out entirely — true screensaver behaviour.

## Hash options

| Hash | What |
| --- | --- |
| *(none)* | endless drive, random city seed |
| `#seed=123` | deterministic city + route for that seed |
| `#t=90` | fast-forward the sim 90 s before first paint (debug shots) |

## The endless track (`src/stream.js`)

A turtle-driven centreline — heading, curvature and grade integrated station by
station — with a feature machine (straights, sweeps, esses, hairpins, kinks)
shaped per **district**. Districts run ~1.7–3.2 km each with their own
curvature scale, elevation energy and city density; crossing one flies you
under a gantry with the new sector's name on it, and the label crossfades in
the corner. Heading mean-reverts toward a slowly drifting target, so the route
wanders across the metropolis but never doubles back on itself.

The track is a moving window in memory: samples are generated ~3.4 km ahead of
the ship and trimmed behind it, so memory is flat no matter how long it runs.
Curvature is rate-limited so transitions read as real racing geometry; banking,
brake-warning boards and the AI speed profile finalise at margins behind the
generation front (the speed profile needs 1.5 km of look-ahead because a
braking shadow at 160 m/s runs ~1.35 km).

Boost pads and jump gaps are emitted per 480 m chunk once that chunk's
curvature is complete — gaps sit in the flattest window, with a kicker impulse
at the lip and a speed-profile floor so the autopilot always commits.

## The endless city (`src/chunks.js`)

Each chunk meshes its own ribbon, walls, pads, gantries, pylons, megaboards,
holograms and city blocks; chunks attach ~2.4 km ahead (inside the fog) and
dispose behind. The city uses the same four tiers as the fixed circuit —
coarse brutalist mass, corridor blocks, low filler, canyon walls hugging the
ribbon — plus deliberate close passes, all clearance-checked against a hash of
the track's entire centreline history so towers never intersect the ribbon.
A threat pass kills any building a later-generated stretch of track would cut
through, so folds and S-curves stay clean.

## Autopilot

The AI (`src/ai.js`) drives it: pure pursuit on a gentle organic weave of
the centreline, aiming for boost-pad lanes, with the streaming speed profile as
its throttle/brake target. Occasional organic mistakes keep it human; falls
self-respawn. Ship physics, banking, walls and jumps live in (`src/ship.js`).

## How it works (the interesting bits)

- **Track-space physics** (`src/ship.js`): the ship lives in `(s, t, y)` —
  distance along the spline, lateral offset, height above the ribbon — with
  velocities in the track frame. Loops, banking, jumps and walls decompose
  trivially; slip-angle is also the skill loop (lateral slide charges boost).
- **Streaming track** (`src/stream.js`): turtle centreline + feature machine,
  parallel-transported frames de-twisted against gravity, curvature-driven
  banking, windowed memory, per-chunk feature emission, streaming speed
  profile with full braking-shadow look-ahead.
- **AI** (`src/ai.js`): pure pursuit + the streaming speed profile, organic
  errors, ship avoidance.
- **Camera** (`src/world.js`): speed-compensated chase anchor with velocity
  feed-forward, up-vector blended into the track frame, hit-stop on impacts;
  in drive mode a periodic trackside **flyby** cuts to a frozen ribbon anchor
  and lets the ship stream past the lens.
- **Rendering** (`src/world.js`, `src/chunks.js`): custom shaders for the
  track/walls/pads/sky/grid/smog, instanced procedural metropolis with window
  grids and neon crowns, clearance-checked against the ribbon; ground grid and
  smog decks ride under the camera (world-space patterns, so nothing slides);
  stars parented to the sky dome.
- **Audio** (`src/audio.js`): fully synthesized — engine harmonics, wind, SFX
  and a 132 bpm synthwave loop whose lowpass opens with speed.

## Debug hooks

- `#seed=N&t=SECS` — deterministic city, fast-forwarded sim
- `window.__drive` — live handle (track/world/factory/player); `ff(secs)`,
  `flyby()`, `pause(bool)` pose helpers for screenshots
- `node scripts/sim-drive.mjs 10 12345` — headless autopilot health run