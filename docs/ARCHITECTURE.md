# Architecture / Arquitectura

## Overview

```
server/            Node.js (Express + ws) — no build step
  index.js         HTTP/HTTPS servers, REST API, static files, mDNS, self-signed cert
  hub.js           Real-time WebSocket hub (displays ⇄ controllers), playlist scheduler
  store.js         Atomic JSON-file storage (data/ volume)
public/            Browser code — plain ES modules, no bundler
  index.html       Controller (phone / desktop)
  display.html     Display (projector / TV)
  js/core/         Shared by browser AND server: catalog, homography, i18n, net, audio
  js/engine/       WebGL2 engine: renderer, effect shaders, GPU particles
  js/controller/   Controller UI: panels, drag handles, thumbnails
  js/display/      Display runtime
android-tv/        Kotlin WebView wrapper with mDNS discovery
test/              node:test unit tests
```

No bundler on purpose: anyone can clone, edit a `.js` file and reload.

## State model

Each display owns one **state** document (persisted in `data/displays/<id>.json`):

```js
{
  sceneId, sceneName,
  master:   { brightness, blackout },
  surfaces: [{ id, name, visible, corners: [[x,y]×4], effect, params, particles, media, opacity, feather, blend }],
  masks:    [{ id, name, enabled, mode: 'exclude'|'include', feather, points: [[x,y]…] }],
  output:   { keystone: [[x,y]×4], flipX, flipY, brightness, contrast, gamma, saturation, temperature,
              vignette, edgeBlend: { left, right, top, bottom, gamma }, renderScale, autoQuality, testPattern, showFps },
  audio:    { mode: 'off'|'bpm'|'remote'|'mic', bpm },
}
```

All coordinates are normalised (0..1, y down). Corners are ordered TL, TR, BR, BL.

- **Surface corners** live in *scene space* (before keystone).
- **Masks** live in *output space* (after keystone, as the audience sees it).
- **Flip** is applied last, only on the display (the controller preview shows the audience view).

Scenes (`data/scenes/*.json` and the built-in `PRESET_SCENES`) hold surfaces + masks + audio. Applying a scene in
**content** mode (`applyScene` in `catalog.js`) swaps only what is shown and keeps every corner, mask and optic setting —
so calibrating once is enough.

## Render pipeline (`engine/renderer.js`)

1. **Surface pass** — for each surface, the effect fragment shader renders into an offscreen target sized to the
   surface's on-screen footprint. If particles are enabled, a `ParticleSystem` advances with transform feedback and is
   drawn additively into a second persistent target that fades each frame (trails).
2. **Compose pass** — each surface is drawn full-screen; the fragment shader applies the inverse homography of its
   corners to find the source UV (perspective-correct corner pin), with anti-aliased / feathered edges.
3. **Output pass** — the scene is warped through the inverse keystone homography, colour-corrected, multiplied by the
   mask texture (polygons rasterised with blur on a 2D canvas), edge-blended, flipped and faded. Scene changes
   cross-fade from a snapshot.

Auto quality lowers the internal resolution if the display can't hold ~45 fps and raises it back when it can.

## Photos: frames and painterly styles

A surface with `effect: 'media'` shows an uploaded image or video. `media.frame` and `media.art` add:

- **Decoding**: images are decoded with `createImageBitmap(…, { imageOrientation: 'from-image' })`, so phone photos keep
  their EXIF rotation, and shrunk to fit `MAX_TEXTURE_SIZE` (capped at 4096). Mipmaps avoid shimmer when a large
  photo is shown small. Browsers without those options fall back to a plain `<img>`.
- **Stylise pass** (`ART_FS`): oil (Kuwahara with a fixed 81-tap kernel whose spacing grows with the brush size, so
  a slow TV GPU can't time out), watercolour, pencil and pointillism. For a still image it runs **once** into a cached
  target, keyed by url, style, strength and size; for video it runs every frame at a lower resolution.
- **Photo pass** (`MEDIA_FS`): fit, frame, mat (passe-partout), canvas weave and the "paints itself" reveal. Frame
  and mat widths are fractions of the surface's shorter side, computed from the surface's **true** aspect (`uAspect`),
  not the render target's, which is only reallocated on >12% size changes. That keeps the frame equally thick on
  every side while you drag corners.
- **Paint-in**: its own real-time clock per surface, restarted when the photo or style changes or when `art.paintRun`
  is incremented (the "Paint again" button), so preview and projector replay together.

Old states and scenes without these fields are completed by `normalizeMedia()`.

### Gallery (slideshow)

`media.gallery` lists photos (images only: a preloaded video would autoplay hidden) and holds `seconds`,
`transition` (`fade`, `paint`, `cut`), `transitionSeconds`, `kenBurns`, `shuffle`, `seed` and `startedAt`.

- **Shared clock**: `startedAt` is a wall-clock timestamp. Every renderer computes the current photo from
  `now() - startedAt`, where `now()` is `Date.now()` corrected by the offset the server sends in its `welcome`
  message. Previews and projectors therefore show the same photo without any per-frame messages, and a slow
  display can't fall behind.
- **Schedule**: `gallerySchedule()` in `catalog.js` is pure and unit-tested. Slot k shows photo order(k) and blends
  into order(k+1) during its last `transitionSeconds`. Each photo's Ken Burns progress counts from the moment it
  starts fading in, so nothing jumps when "next" becomes "current". Shuffle is a seeded permutation per cycle that
  never repeats a photo back to back.
- **Ken Burns** (`kenBurns()`): zoom in only, with a pan bounded by the zoom, applied inside the photo's own box, so
  it never uncovers letterbox bars.
- **Rendering**: the photo pass receives the current and next photo (`uTex`, `uTex2`) with their own size and Ken
  Burns, and blends them (`uMix`), reusing the brush-stroke mask for the `paint` transition. The frame and mat stay
  put. The renderer keeps only those two photos loaded, each with its own cached stylise target; the next one is
  decoded and stylised early in the slot. Files that fail to load (for example, deleted) are skipped.

## Access control (Cloudflare Access mode)

With `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` set, `server/index.js` resolves a role for every
request and WebSocket upgrade (upgrades bypass Express, so they are checked separately):

| Role | How | May |
|---|---|---|
| `user` | valid Cloudflare Access JWT (`Cf-Access-Jwt-Assertion` header or `CF_Authorization` cookie), checked against the team's signing keys (`server/access.js`) | everything |
| `display` | `lp_display` cookie holding a display key (`server/displaykeys.js`, HMAC-signed, revocable by rotating the secret) | public app code, `/media`, `/api/qr`, WebSocket **as a display only** |
| `none` | anything else | public app code, `/api/health`, `/api/info` (minimal), exchanging a display key |

With Access on, data is split into **spaces** (`server/spaces.js`): `data/` is the space `main` (everything that
existed before), `data/spaces/<id>/` the rest, `data/spaces.json` owners and members. There is no global store: every
API route gets its space from one middleware (`x-lp-space` header, membership checked), WebSocket upgrades settle the
space before any message (`/ws?space=` for controllers, the display key's space for screens), and photos are served
only to members or to screens paired to that space. A display key carries its space (`s`); keys without one belong to
`main`. See [spaces.md](spaces.md).

`/screen/…` is served exactly like `/…`: it exists only so Cloudflare Access can bypass one path for
screens. Permissions come from the role, never from the path. Without those variables every caller is
`user` (LAN mode, unchanged). See [cloudflare-tunnel.md](cloudflare-tunnel.md).

## Protocol (WebSocket `/ws`, JSON)

| From | Message | Meaning |
|---|---|---|
| any | `hello {role, id?, name?, w?, h?, token?}` | identify |
| display | `init-state {state}` | seed state if the server has none |
| display | `stats {fps, w, h, renderScale}` | relayed to controllers |
| controller | `subscribe {displayId}` | receive that display's state |
| controller | `state {displayId, state}` | replace state (persisted + relayed) |
| controller | `apply-scene {displayIds, sceneId, mode}` | server-side scene application |
| controller | `audio {displayId, v:[level,bass,mid,high]}` | live audio levels (not persisted) |
| controller | `cmd {displayId, cmd, value}` | `identify`, `reload`, `guides`, `info` |
| controller | `rename`, `forget`, `playlist` | display management |

## Writing effects in the app (no code checkout)

The **Create** tab is a live GLSL editor: write `effect()`, it compiles as you type (errors are mapped to your own
line numbers), and the last version that compiled is shown on the preview and, after a clean preview frame, on the
display. Effects are saved to `data/effects/*.json` (`/api/effects`) and can be exported / imported as
`*.lpfx.json` files to share with others.

A surface using a custom effect stores `effect: 'custom'` and `custom: { id, name, glsl, p1Label, p2Label }`, so the
shader travels with display state, scenes and playlists — displays never fetch the library. Displays report compile
failures back in their `stats` message (`shaderErrors`) and keep rendering the last working shader.

## Adding a built-in effect

1. Add GLSL in `public/js/engine/effects-glsl.js`:
   ```glsl
   vec3 effect(vec2 uv, vec2 p, float t) { return pal(fbm(p + t * .1)); }
   ```
   Helpers: `noise`, `fbm`, `hash21`, `hash22`, `pal(t)` (3-colour palette), `bass()`, `level()`, uniforms `uP1`, `uP2`.
   Visualizers also get `audioSpec(x)` / `audioPeak(x)` (32-band log spectrum and falling peak caps)
   and `audioWave(x)` (64-sample waveform), read from a small audio texture the renderer refreshes
   every frame. With a microphone this is real data (the controller sends it at ~30 Hz, the server
   validates the array sizes); in BPM mode or with no audio it is synthesised so the screen never
   goes black. An effect that calls `feedback(uv)` gets its own previous frame: the renderer keeps
   a second target per surface and ping-pongs them, and skips the hue/intensity post-step for it.
   Effects with a heavy part that never moves (the ray-marched terrain of the landscapes in
   `engine/scenes-glsl.js`) define `vec4 sceneStatic(vec2 uv, vec2 p)`: the renderer draws it once
   into a cached texture, in horizontal strips over a few frames (a quarter-resolution pass shows
   first), redraws it only when the size or a parameter changes, and `effect()` reads it back with
   `staticLayer(uv)`. Its alpha is free for the effect to use as a mask (sky, water, depth...).
2. Add metadata in `public/js/core/catalog.js` (`EFFECTS`): names (es/en), category, palette, labels for p1/p2.
3. `npm test` checks the two lists match. The thumbnail is generated automatically the first time the controller loads.

## Adding a particle system

Add a mode to `PARTICLES` in `catalog.js` (order = mode index), then implement its `spawn` branch, update branch and
render branch in `engine/particles.js`.
