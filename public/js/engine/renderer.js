// Projection-mapping render pipeline (WebGL2).
//
//  1. Each surface renders its effect into an offscreen target (bg) and, optionally,
//     a GPU particle system into a second persistent target (fx) that keeps trails.
//  2. Surfaces are composited into the scene target through a per-surface homography
//     (corner pin), with soft edges, opacity and blend mode.
//  3. The final pass warps the scene through the global keystone, applies protection
//     masks, edge blending, colour correction, flips and master fades.
import { Program, Target, FULLSCREEN_VS, createFullscreenTriangle, hexToRgb } from './gl.js';
import { effectFragmentSource, usesFeedback, usesStatic, staticFragmentSource, MEDIA_FS, ART_FS, EFFECT_GLSL, customFragmentSource, parseShaderErrors, hashString } from './effects-glsl.js';
import { ParticleSystem } from './particles.js';
import { squareToQuad, invert3, toGL } from '../core/homography.js';
import { withBase } from '../core/base.js';
import { PARTICLE_MODE_INDEX, normalizeState, FRAME_STYLE_INDEX, ART_STYLE_INDEX, gallerySchedule, kenBurns } from '../core/catalog.js';

const COMPOSE_FS = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uBg, uFx;
uniform float uHasBg, uHasFx, uOpacity, uFeather;
uniform mat3 uInv;
void main() {
  vec2 p = vec2(vUv.x, 1. - vUv.y);
  vec3 h = uInv * vec3(p, 1.);
  if (h.z <= 0.) discard;
  vec2 uv = h.xy / h.z;
  float e = min(min(uv.x, 1. - uv.x), min(uv.y, 1. - uv.y));
  if (e < -0.01) discard;
  float fw = max(fwidth(uv.x), fwidth(uv.y)) * 1.2;
  float a = smoothstep(0., max(uFeather, fw), e) * uOpacity;
  vec2 tuv = vec2(uv.x, 1. - uv.y);
  vec3 c = vec3(0.);
  if (uHasBg > 0.5) c += texture(uBg, tuv).rgb;
  if (uHasFx > 0.5) c += texture(uFx, tuv).rgb;
  o = vec4(c * a, a);
}`;

const FINAL_FS = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uScene, uMask, uSnap;
uniform mat3 uKInv;
uniform vec2 uFlip, uRes;
uniform float uHasMask, uBright, uContrast, uGamma, uSat, uTemp, uVignette, uFade, uSnapMix, uBlendGamma;
uniform vec4 uBlend; // left, right, top, bottom (fraction of output)
uniform int uTest;

float ramp(float x) {
  x = clamp(x, 0., 1.);
  float c = x < 0.5 ? 0.5 * pow(2. * x, 2.) : 1. - 0.5 * pow(2. * (1. - x), 2.);
  return pow(c, 1. / max(uBlendGamma, 0.1));
}
vec3 grid(vec2 s) {
  vec2 g = s * 16.;
  vec2 d = abs(fract(g + 0.5) - 0.5) / max(fwidth(g), 1e-4);
  float line = 1. - clamp(min(d.x, d.y) - 0.5, 0., 1.);
  vec2 c = abs(s - 0.5) / max(fwidth(s), 1e-4);
  float cross = 1. - clamp(min(c.x, c.y) - 1., 0., 1.);
  vec3 col = vec3(0.04) + vec3(0.7) * line;
  col = mix(col, vec3(1., 0.2, 0.3), cross);
  float m = 0.05;
  if (s.x < m && s.y < m) col = vec3(1., 0.15, 0.15);
  if (s.x > 1. - m && s.y < m) col = vec3(0.15, 1., 0.15);
  if (s.x > 1. - m && s.y > 1. - m) col = vec3(0.2, 0.45, 1.);
  if (s.x < m && s.y > 1. - m) col = vec3(1., 1., 0.15);
  return col;
}
void main() {
  vec2 p = vec2(vUv.x, 1. - vUv.y);
  if (uFlip.x > 0.5) p.x = 1. - p.x;
  if (uFlip.y > 0.5) p.y = 1. - p.y;
  vec3 h = uKInv * vec3(p, 1.);
  vec2 s = h.xy / h.z;
  float e = min(min(s.x, 1. - s.x), min(s.y, 1. - s.y));
  float fw = max(fwidth(s.x), fwidth(s.y));
  float inside = h.z > 0. ? smoothstep(0., fw * 1.5, e) : 0.;
  vec3 col;
  if (uTest == 1) {
    col = grid(s) * inside;
  } else if (uTest == 2) {
    col = vec3(1.);
  } else {
    vec2 tuv = vec2(s.x, 1. - s.y);
    col = texture(uScene, tuv).rgb;
    if (uSnapMix > 0.001) col = mix(col, texture(uSnap, tuv).rgb, uSnapMix);
    col *= inside;
    col = (col - 0.5) * uContrast + 0.5;
    col *= uBright;
    float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(l), col, uSat);
    col *= vec3(1. + uTemp * 0.25, 1. + uTemp * 0.02, 1. - uTemp * 0.25);
    col = pow(max(col, 0.), vec3(1. / max(uGamma, 0.05)));
    float v = length((p - 0.5) * vec2(uRes.x / uRes.y, 1.));
    col *= mix(1., smoothstep(1.0, 0.25, v), uVignette);
    col *= uFade;
  }
  if (uHasMask > 0.5) col *= texture(uMask, p).r;
  float eb = 1.;
  if (uBlend.x > 0.) eb *= ramp(p.x / uBlend.x);
  if (uBlend.y > 0.) eb *= ramp((1. - p.x) / uBlend.y);
  if (uBlend.z > 0.) eb *= ramp(p.y / uBlend.z);
  if (uBlend.w > 0.) eb *= ramp((1. - p.y) / uBlend.w);
  o = vec4(clamp(col * eb, 0., 1.), 1.);
}`;

const SOLID_FS = `#version 300 es
precision highp float;
out vec4 o;
uniform vec4 uColor;
void main() { o = uColor; }`;

const FIT = { cover: 0, contain: 1, stretch: 2 };
// Audio texture for the visualizer effects: row 0 spectrum, row 1 falling peak caps, row 2 waveform.
const SPEC_N = 32, WAVE_N = 64, AUDIO_TEX_W = 64, AUDIO_TEX_H = 4;
const AUDIO_UNIT = 4, FEEDBACK_UNIT = 5, STATIC_UNIT = 6;
// Pixels of a still layer drawn per frame: a full-HD layer completes in ~10 frames, and no single
// draw is long enough to stall a TV's GPU.
const STATIC_BUDGET = 220000;
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

export class Renderer {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.opts = { preview: false, ignoreFlip: false, maxParticles: 250000, transitions: true, maxSize: 4096, ...opts };
    const gl = canvas.getContext('webgl2', {
      antialias: false, alpha: false, depth: false, stencil: false,
      premultipliedAlpha: false, preserveDrawingBuffer: !!opts.preserveDrawingBuffer, powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL2 no está disponible en este navegador / WebGL2 is not available');
    this.gl = gl;
    this.tri = createFullscreenTriangle(gl);
    this.effectProgs = new Map();
    this.compose = new Program(gl, FULLSCREEN_VS, COMPOSE_FS, null, 'compose');
    this.final = new Program(gl, FULLSCREEN_VS, FINAL_FS, null, 'final');
    this.solid = new Program(gl, FULLSCREEN_VS, SOLID_FS, null, 'solid');
    this.mediaProg = new Program(gl, FULLSCREEN_VS, MEDIA_FS, null, 'media');
    this.artProg = new Program(gl, FULLSCREEN_VS, ART_FS, null, 'art');
    this.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
    this.stats = { artPasses: 0 };
    // Wall-clock time (ms) for things every screen must agree on, like which gallery photo is
    // showing. clockOffset aligns this device with the server; timeOverride is for tests.
    this.clockOffset = 0;
    this.timeOverride = null;
    this.scene = new Target(gl, 2, 2);
    this.snap = new Target(gl, 2, 2);
    this.runtimes = new Map();
    this.state = normalizeState(null);
    this.remoteAudio = { v: [0, 0, 0, 0], s: null, w: null, at: 0 };
    this.audioValues = [0, 0, 0, 0];
    this.spectrum = new Float32Array(SPEC_N);
    this.peaks = new Float32Array(SPEC_N);
    this.peakHold = new Float32Array(SPEC_N);
    this.wave = new Float32Array(WAVE_N).fill(0.5);
    this.audioBytes = new Uint8Array(AUDIO_TEX_W * AUDIO_TEX_H);
    this.audioTex = this.#createAudioTex();
    this.maskTex = this.#createTex();
    this.maskKey = '';
    this.hasMask = false;
    this.maskCanvas = document.createElement('canvas');
    this.fade = 1;
    this.snapMix = 0;
    this.signature = null;
    this.time = 0;
    this.fps = 60;
    this.autoScale = 1;
    this.lowFpsTime = 0;
    this.highFpsTime = 0;
    this.lost = false;
    this.errors = new Set();
    this.customErrors = new Map(); // custom effect id -> [{line, message}]
    this.usedCustom = new Set();
    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.lost = true; });
    canvas.addEventListener('webglcontextrestored', () => this.opts.onContextRestored?.());
  }

  #createTex() {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    return t;
  }

  #createAudioTex() {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, AUDIO_TEX_W, AUDIO_TEX_H, 0, gl.RED, gl.UNSIGNED_BYTE, this.audioBytes);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    return t;
  }

  #uploadAudioTex() {
    const b = this.audioBytes, gl = this.gl;
    for (let i = 0; i < SPEC_N; i++) {
      b[i] = Math.round(Math.min(1, this.spectrum[i]) * 255);
      b[AUDIO_TEX_W + i] = Math.round(Math.min(1, this.peaks[i]) * 255);
    }
    for (let i = 0; i < WAVE_N; i++) b[AUDIO_TEX_W * 2 + i] = Math.round(Math.max(0, Math.min(1, this.wave[i])) * 255);
    gl.bindTexture(gl.TEXTURE_2D, this.audioTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, AUDIO_TEX_W, AUDIO_TEX_H, gl.RED, gl.UNSIGNED_BYTE, b);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  }

  effectProgram(id) {
    if (!EFFECT_GLSL[id]) id = 'none';
    let p = this.effectProgs.get(id);
    if (p) return p;
    try {
      p = new Program(this.gl, FULLSCREEN_VS, effectFragmentSource(id), null, `effect:${id}`);
    } catch (e) {
      console.error(e);
      this.errors.add(`${id}: ${e.message}`);
      p = id === 'none' ? null : this.effectProgram('none');
    }
    this.effectProgs.set(id, p);
    return p;
  }

  /** Compile a user-written effect. Returns { ok, errors, key }. Successful programs stay cached. */
  compileCustom(glsl) {
    const key = `custom:${hashString(String(glsl))}`;
    const cached = this.effectProgs.get(key);
    if (cached) return { ok: true, errors: [], key };
    if (cached === null) return { ok: false, errors: this.failedLogs?.get(key) || [], key };
    try {
      const p = new Program(this.gl, FULLSCREEN_VS, customFragmentSource(glsl), null, 'custom', { quiet: true });
      this.effectProgs.set(key, p);
      return { ok: true, errors: [], key };
    } catch (e) {
      const errors = parseShaderErrors(e.log || e.message, glsl);
      this.effectProgs.set(key, null);
      (this.failedLogs ||= new Map()).set(key, errors);
      return { ok: false, errors, key };
    }
  }

  #customProgram(s, rt) {
    const c = s.custom;
    if (!c?.glsl) return null;
    const res = this.compileCustom(c.glsl);
    if (res.ok) {
      rt.lastGoodKey = res.key;
      this.customErrors.delete(c.id);
    } else {
      this.customErrors.set(c.id, { name: c.name, errors: res.errors });
    }
    // On a broken edit keep showing the last shader that worked on this surface.
    this.usedCustom.add(res.key); // keep failures cached too, or they'd recompile every frame
    const key = res.ok ? res.key : rt.lastGoodKey;
    if (!key) return null;
    this.usedCustom.add(key);
    return this.effectProgs.get(key) || null;
  }

  /** Free custom programs no surface uses any more (live editing would otherwise leak one per edit). */
  #evictCustom() {
    const keep = new Set(this.usedCustom);
    for (const rt of this.runtimes.values()) if (rt.lastGoodKey) keep.add(rt.lastGoodKey);
    for (const [key, p] of this.effectProgs) {
      if (!key.startsWith('custom:') || keep.has(key)) continue;
      p?.dispose();
      this.effectProgs.delete(key);
      this.failedLogs?.delete(key);
    }
    this.usedCustom.clear();
  }

  /** Compile every effect up-front (used by tests and the thumbnail generator). */
  compileAll() {
    for (const id of Object.keys(EFFECT_GLSL)) {
      this.effectProgram(id);
      if (usesStatic(EFFECT_GLSL[id])) this.#staticProgram(EFFECT_GLSL[id]);
    }
    return [...this.errors];
  }

  #staticProgram(src) {
    const key = `static:${hashString(String(src))}`;
    if (this.effectProgs.has(key)) return this.effectProgs.get(key);
    let p = null;
    try {
      p = new Program(this.gl, FULLSCREEN_VS, staticFragmentSource(src), null, key, { quiet: true });
    } catch (e) {
      console.error(e);
      this.errors.add(`${key}: ${e.message}`);
    }
    this.effectProgs.set(key, p);
    return p;
  }

  #disposeStatic(rt) {
    if (!rt.stat) return;
    rt.stat.ready?.dispose();
    rt.stat.pending?.dispose();
    rt.stat = null;
  }

  /**
   * Keep an effect's still layer up to date. A new size or parameter set starts a fresh render
   * into a spare target, a few strips per frame; until it is done the previous layer (or a quick
   * quarter-resolution one) stays on screen.
   */
  #updateStatic(rt, src, setUniforms) {
    const gl = this.gl;
    const prog = this.#staticProgram(src);
    if (!prog) return;
    const w = rt.bg.w, h = rt.bg.h;
    const st = (rt.stat ||= { ready: null, pending: null, key: null, row: h });
    const key = `${hashString(String(src))}|${w}x${h}|${setUniforms.key}`;
    const draw = (target, y0, y1) => {
      target.bind();
      prog.use();
      setUniforms(prog, target.w, target.h);
      if (y0 !== undefined) {
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(0, y0, target.w, y1 - y0);
      }
      this.tri.draw();
      gl.disable(gl.SCISSOR_TEST);
    };
    if (st.key !== key) {
      st.key = key;
      st.row = 0;
      if (!st.pending) st.pending = new Target(gl, w, h);
      else st.pending.resize(w, h);
      if (!st.ready) {
        st.ready = new Target(gl, Math.max(16, Math.round(w / 4)), Math.max(16, Math.round(h / 4)));
        draw(st.ready);
      }
    }
    if (st.row < h) {
      const rows = Math.max(8, Math.floor(STATIC_BUDGET / w));
      const y1 = Math.min(h, st.row + rows);
      draw(st.pending, st.row, y1);
      st.row = y1;
      if (st.row >= h) [st.ready, st.pending] = [st.pending, st.ready];
    }
  }

  setState(state) {
    this.state = normalizeState(state);
    // custom.id (not the code) so live shader editing doesn't trigger a crossfade on every keystroke
    const sig = this.state.surfaces.map((s) => `${s.effect}${s.effect === 'custom' ? ':' + s.custom?.id : ''}|${s.particles.mode}|${s.media?.url}`).join(',') + `#${this.state.sceneId}`;
    if (this.opts.transitions && this.signature !== null && sig !== this.signature && this.scene.w > 2) {
      this.#snapshot();
      this.snapMix = 1;
    }
    this.signature = sig;
  }

  /** v: [level, bass, mid, high]; s: 32 spectrum bytes; w: 64 waveform bytes (both optional). */
  setRemoteAudio(v, s, w) {
    if (!(Array.isArray(v) || ArrayBuffer.isView(v)) || v.length !== 4) return;
    const bytes = (a, n) => ((Array.isArray(a) || ArrayBuffer.isView(a)) && a.length === n ? Float32Array.from(a, (x) => Math.max(0, Math.min(255, +x || 0)) / 255) : null);
    this.remoteAudio = { v: Array.from(v, (x) => Math.max(0, Math.min(2, +x || 0))), s: bytes(s, SPEC_N), w: bytes(w, WAVE_N), at: performance.now() };
  }

  #snapshot() {
    const gl = this.gl;
    this.snap.resize(this.scene.w, this.scene.h);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.scene.fb);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.snap.fb);
    gl.blitFramebuffer(0, 0, this.scene.w, this.scene.h, 0, 0, this.snap.w, this.snap.h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
  }

  #computeAudio(dt) {
    const a = this.state.audio || {};
    let target = [0, 0, 0, 0];
    if (a.mode === 'bpm') {
      const bpm = Math.max(30, Math.min(240, a.bpm || 120));
      const phase = (this.time * bpm / 60) % 1;
      const bar = (this.time * bpm / 240) % 1;
      const bass = Math.exp(-phase * 7);
      const mid = Math.exp(-((phase + 0.5) % 1) * 10) * 0.6;
      const high = Math.exp(-((phase * 4) % 1) * 12) * 0.35;
      target = [bass * 0.7 + 0.1 * Math.sin(bar * Math.PI * 2) + 0.1, bass, mid, high];
    } else if (a.mode === 'remote' || a.mode === 'mic') {
      const age = performance.now() - this.remoteAudio.at;
      target = age < 600 ? this.remoteAudio.v : [0, 0, 0, 0];
    }
    const k = 1 - Math.exp(-dt * 25);
    this.audioValues = this.audioValues.map((v, i) => v + (target[i] - v) * k);
    this.#computeSpectrum(dt, a.mode);
    return this.audioValues;
  }

  /**
   * Spectrum, peak caps and waveform for the visualizers. Real data when a microphone feeds us;
   * otherwise a synthetic signal (from the BPM, or a slow idle one) so they never sit black.
   */
  #computeSpectrum(dt, mode) {
    const live = (mode === 'remote' || mode === 'mic') && performance.now() - this.remoteAudio.at < 600;
    const [lv, bass, mid, high] = this.audioValues;
    const t = this.time;
    const synthetic = !live || !this.remoteAudio.s;
    const idle = !live && mode !== 'bpm';
    for (let i = 0; i < SPEC_N; i++) {
      const x = i / (SPEC_N - 1);
      let target;
      if (!synthetic) target = this.remoteAudio.s[i];
      else if (idle) {
        // A calm, always-moving "music-shaped" curve: louder lows, wandering bumps.
        target = 0.22 + 0.18 * (1 - x) + 0.12 * Math.sin(t * 1.3 + x * 9) + 0.08 * Math.sin(t * 2.9 - x * 17 + Math.sin(t * 0.7) * 3);
        target *= 0.8 + 0.2 * Math.sin(t * 0.5 + i);
      } else {
        // From the 4 bands (BPM mode or an older controller that only sends those).
        const shape = Math.exp(-x * 4) * bass * 1.1 + Math.exp(-Math.pow((x - 0.45) * 3, 2)) * mid * 0.95 + Math.exp(-Math.pow((x - 0.85) * 4, 2)) * high * 0.9;
        target = (shape + lv * 0.2 + 0.08 * (1 - x)) * (0.8 + 0.35 * Math.sin(i * 12.9898 + t * 7.0));
      }
      target = Math.max(0, Math.min(1, target));
      const cur = this.spectrum[i];
      this.spectrum[i] = cur + (target - cur) * (1 - Math.exp(-dt * (target > cur ? 35 : 9)));
      // Peak caps: jump up, hold briefly, then fall.
      if (this.spectrum[i] >= this.peaks[i]) { this.peaks[i] = this.spectrum[i]; this.peakHold[i] = 0.35; }
      else if ((this.peakHold[i] -= dt) <= 0) this.peaks[i] = Math.max(this.spectrum[i], this.peaks[i] - dt * 0.6);
    }
    if (live && this.remoteAudio.w) this.wave.set(this.remoteAudio.w);
    else {
      const amp = idle ? 0.18 : Math.min(0.45, 0.08 + lv * 0.25);
      for (let i = 0; i < WAVE_N; i++) {
        const x = i / (WAVE_N - 1);
        const y = Math.sin(x * Math.PI * 4 + t * 3) * (0.6 + 0.4 * (idle ? 0.5 : bass))
          + Math.sin(x * Math.PI * 11 - t * 5) * (idle ? 0.25 : 0.2 + 0.4 * mid)
          + Math.sin(x * Math.PI * 27 + t * 9) * (idle ? 0.08 : 0.25 * high);
        this.wave[i] = 0.5 + 0.5 * y * amp;
      }
    }
    this.#uploadAudioTex();
  }

  #runtime(s) {
    let rt = this.runtimes.get(s.id);
    if (!rt) {
      rt = { bg: new Target(this.gl, 4, 4), fx: null, ps: null, psMode: null, time: Math.random() * 100, media: null };
      this.runtimes.set(s.id, rt);
    }
    return rt;
  }

  #disposeRuntime(rt) {
    rt.bg.dispose();
    rt.prev?.dispose();
    this.#disposeStatic(rt);
    rt.fx?.dispose();
    rt.ps?.dispose();
    this.#pruneMedia(rt, new Set());
  }

  now() {
    return this.timeOverride ?? Date.now() + this.clockOffset;
  }

  #disposeEntry(media) {
    media.disposed = true;
    if (media.el instanceof HTMLVideoElement) { media.el.pause(); media.el.removeAttribute('src'); media.el.load(); }
    this.gl.deleteTexture(media.tex);
    media.art?.dispose();
    media.art = null;
  }

  /** Keep only the media in `keep` (a single photo, or a gallery's current + next); free the rest. */
  #pruneMedia(rt, keep) {
    if (!rt.medias) return;
    for (const [url, m] of rt.medias) {
      if (!keep.has(url)) { this.#disposeEntry(m); rt.medias.delete(url); }
    }
  }

  /** Get or start loading one image / video. Files that fail to load are remembered in rt.failedUrls. */
  #mediaEntry(rt, url, type) {
    rt.medias ||= new Map();
    let media = rt.medias.get(url);
    if (media) return media;
    const isVideo = type === 'video' || /\.(mp4|webm|mov|m4v|ogv)(\?|$)/i.test(url);
    media = { url, tex: this.#createTex(), ready: false, failed: false, w: 1, h: 1, el: null, isVideo, art: null, artKey: null, disposed: false };
    const fail = () => { media.failed = true; (rt.failedUrls ||= new Set()).add(url); };
    if (isVideo) {
      const v = document.createElement('video');
      v.crossOrigin = 'anonymous';
      v.muted = true; v.loop = true; v.playsInline = true; v.autoplay = true;
      v.setAttribute('playsinline', '');
      v.src = withBase(url);
      v.addEventListener('loadeddata', () => { media.ready = true; media.w = v.videoWidth; media.h = v.videoHeight; });
      v.addEventListener('error', fail);
      v.play().catch(() => {});
      media.el = v;
    } else {
      this.#loadImage(media, () => !media.disposed, fail);
    }
    rt.medias.set(url, media);
    return media;
  }

  #media(rt, m) {
    if (!m?.url) { this.#pruneMedia(rt, new Set()); return null; }
    const media = this.#mediaEntry(rt, m.url, m.type);
    this.#pruneMedia(rt, new Set([m.url]));
    if (media.isVideo) {
      const gl = this.gl;
      const v = media.el;
      v.loop = m.loop !== false;
      v.muted = m.muted !== false;
      if (v.paused && v.readyState >= 2) v.play().catch(() => {});
      if (media.ready && v.readyState >= 2) {
        gl.bindTexture(gl.TEXTURE_2D, media.tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, v);
      }
    }
    return media;
  }

  /**
   * Decode a photo honouring its EXIF orientation (phone pictures) and shrink it to fit the
   * GPU's texture limit. Falls back to a plain <img> on browsers without these options.
   */
  async #loadImage(media, stillWanted, onFail = () => {}) {
    const gl = this.gl;
    const upload = (src, w, h) => {
      if (!stillWanted()) return;
      gl.bindTexture(gl.TEXTURE_2D, media.tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      gl.generateMipmap(gl.TEXTURE_2D); // photos are usually far larger than the surface
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      media.w = w; media.h = h; media.ready = true;
    };
    const max = Math.min(this.maxTex, 4096);
    try {
      const res = await fetch(withBase(media.url));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      let bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
      if (Math.max(bmp.width, bmp.height) > max) {
        const k = max / Math.max(bmp.width, bmp.height);
        const small = await createImageBitmap(bmp, { resizeWidth: Math.round(bmp.width * k), resizeHeight: Math.round(bmp.height * k), resizeQuality: 'high' });
        bmp.close();
        bmp = small;
      }
      upload(bmp, bmp.width, bmp.height);
      bmp.close();
    } catch (e) {
      console.warn('[media] createImageBitmap path failed, using <img>:', e.message);
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        let src = img, w = img.naturalWidth, h = img.naturalHeight;
        if (Math.max(w, h) > max) {
          const k = max / Math.max(w, h);
          const c = document.createElement('canvas');
          c.width = Math.round(w * k); c.height = Math.round(h * k);
          c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
          src = c; w = c.width; h = c.height;
        }
        upload(src, w, h);
      };
      img.onerror = () => { console.warn('[media] could not load', media.url); onFail(); };
      img.src = withBase(media.url);
      media.el = img;
    }
  }

  /** Stylise the photo once into a cached target (re-run only when the inputs change; every frame for video). */
  #artPass(media, style, amount) {
    const gl = this.gl;
    const maxSide = media.isVideo ? 960 : 1400;
    const k = Math.min(1, maxSide / Math.max(media.w, media.h, 1));
    const w = Math.max(8, Math.round(media.w * k)), h = Math.max(8, Math.round(media.h * k));
    if (!media.art) media.art = new Target(gl, w, h);
    else media.art.resize(w, h);
    const key = `${media.url}|${style}|${amount.toFixed(3)}|${w}x${h}`;
    if (media.artKey === key && !media.isVideo) return media.art.tex;
    media.artKey = key;
    media.art.bind();
    this.artProg.use().i('uSrc', 0).v2('uSize', w, h).i('uStyle', style).f('uAmount', amount).i('uMaxR', media.isVideo ? 3 : 8);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, media.tex);
    this.tri.draw();
    this.stats.artPasses++;
    return media.art.tex;
  }

  #surfaceSize(s, W, H) {
    const c = s.corners.map(([x, y]) => [x * W, y * H]);
    const w = Math.max(dist(c[0], c[1]), dist(c[3], c[2]));
    const h = Math.max(dist(c[0], c[3]), dist(c[1], c[2]));
    const max = Math.min(2048, this.opts.maxSize);
    const k = Math.min(1, max / Math.max(w, h, 1));
    return [Math.max(16, Math.round(w * k)), Math.max(16, Math.round(h * k))];
  }

  #renderSurface(s, dt, W, H, audio) {
    const gl = this.gl;
    const rt = this.#runtime(s);
    const [w, h] = this.#surfaceSize(s, W, H);
    // Only reallocate when the size changes noticeably (dragging corners must stay smooth).
    if (Math.abs(rt.bg.w - w) / w > 0.12 || Math.abs(rt.bg.h - h) / h > 0.12) {
      rt.bg.resize(w, h);
      rt.prev?.resize(w, h);
      rt.fx?.resize(w, h);
    }
    const prm = s.params;
    const colors = (prm.colors || []).map(hexToRgb);
    while (colors.length < 3) colors.push([1, 1, 1]);
    rt.time += dt * (prm.speed ?? 0.5) * 2;

    rt.hasBg = s.effect !== 'none';
    if (s.effect === 'media') {
      const g = s.media.gallery || {};
      const art = s.media.art || {};
      const frame = s.media.frame || {};
      let A = null, B = null, sched = null;
      if (g.enabled && g.items?.length) {
        const listKey = g.items.map((it) => it.url).join('|');
        if (rt.galleryKey !== listKey) { rt.galleryKey = listKey; rt.failedUrls = new Set(); }
        // Deleted / unreadable files are skipped instead of stalling the show.
        const usable = g.items.filter((it) => !rt.failedUrls?.has(it.url));
        if (usable.length) {
          const elapsed = (this.now() - (g.startedAt || 0)) / 1000;
          sched = gallerySchedule(elapsed, usable.length, g.seconds, g.transition === 'cut' ? 0 : g.transitionSeconds, g.shuffle, g.seed);
          const ua = usable[sched.cur].url, ub = usable[sched.next].url;
          A = this.#mediaEntry(rt, ua, 'image');
          B = this.#mediaEntry(rt, ub, 'image'); // preloaded (and stylised) early in the slot
          this.#pruneMedia(rt, new Set([ua, ub]));
        } else {
          this.#pruneMedia(rt, new Set());
        }
      } else {
        A = this.#media(rt, s.media);
      }
      if (A?.ready) {
        const styleIdx = ART_STYLE_INDEX[art.style] || 0;
        const amount = Math.max(0, Math.min(1, art.amount ?? 0.6));
        const texA = styleIdx > 0 ? this.#artPass(A, styleIdx, amount) : A.tex;
        let texB = texA, sizeB = [A.w, A.h], mix = 0, kb1 = [1, 0, 0], kb2 = [1, 0, 0], seed = 0;
        if (sched) {
          kb1 = kenBurns(sched.curSlot, sched.curProgress, g.kenBurns, g.seed);
          if (B?.ready) {
            texB = styleIdx > 0 ? this.#artPass(B, styleIdx, amount) : B.tex;
            sizeB = [B.w, B.h];
            mix = sched.mix;
            kb2 = kenBurns(sched.nextSlot, sched.nextProgress, g.kenBurns, g.seed);
          }
          seed = (sched.nextSlot % 97) * 1.37; // a different brush pattern for every slide
        }
        // "Painting itself" (single photo only) runs on its own real-time clock, restarted when
        // the photo or style changes or when the controller asks for a replay (paintRun).
        let paint = -1;
        if (!sched) {
          const paintKey = `${A.url}|${art.style}|${!!art.paint}|${art.paintRun || 0}`;
          if (rt.paintKey !== paintKey) { rt.paintKey = paintKey; rt.paintTime = 0; }
          rt.paintTime += dt;
          if (art.paint) {
            const dur = Math.max(3, art.paintSeconds || 20);
            const t = art.paintLoop ? rt.paintTime % (dur + 8) : rt.paintTime;
            paint = Math.min(1.2, t / dur);
          }
        }
        const fi = FRAME_STYLE_INDEX[frame.style] || 0;
        rt.bg.bind();
        this.mediaProg.use()
          .v2('uTexSize', A.w, A.h).v2('uTexSize2', sizeB[0], sizeB[1]).f('uAspect', w / h)
          .f('uFit', FIT[s.media.fit] ?? 0).f('uIntensity', prm.intensity ?? 1).f('uHue', prm.hue || 0).i('uTex', 0).i('uTex2', 1)
          .v3('uKB1', kb1).v3('uKB2', kb2).f('uMix', mix).f('uSeed', seed).i('uTrans', g.transition === 'paint' ? 1 : 0)
          .i('uFrame', fi).f('uFrameW', frame.width ?? 0.07).f('uMatW', frame.mat ?? 0)
          .v3('uFrameColor', hexToRgb(frame.color || '#8a5a2b')).v3('uMatColor', hexToRgb(frame.matColor || '#eeeae0'))
          .f('uPaint', paint).f('uWeave', fi === 4 ? 1 : art.style === 'oil' ? 0.6 : 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, texB);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, texA);
        this.tri.draw();
      } else {
        rt.bg.bind();
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
    } else {
      if (rt.medias?.size) this.#pruneMedia(rt, new Set());
      if (rt.hasBg) {
        const prog = s.effect === 'custom' ? this.#customProgram(s, rt) : this.effectProgram(s.effect);
        // Feedback effects read their own previous frame: draw into the spare target while
        // sampling the last one, then swap so the compose step sees the new frame.
        const src = s.effect === 'custom' ? s.custom?.glsl : EFFECT_GLSL[s.effect];
        const wantsFb = usesFeedback(src);
        const setUniforms = (pr, w, h) => pr
          .i('uAudioTex', AUDIO_UNIT).i('uFeedback', FEEDBACK_UNIT).i('uStatic', STATIC_UNIT).f('uDeltaTime', dt)
          .f('uTime', rt.time).v2('uRes', w, h)
          .f('uIntensity', prm.intensity ?? 1).f('uScale', prm.scale ?? 1).f('uHue', prm.hue || 0)
          .f('uP1', prm.p1 ?? 0.5).f('uP2', prm.p2 ?? 0.5).f('uAudioReact', prm.audio ?? 0.5)
          .v3('uC1', colors[0]).v3('uC2', colors[1]).v3('uC3', colors[2]).v4('uAudio', audio);
        // The still layer only depends on what can change its picture, never on time.
        setUniforms.key = [prm.p1, prm.p2, prm.scale, colors.flat().map((c) => c.toFixed(3)).join(',')].join('|');
        if (usesStatic(src) && prog) this.#updateStatic(rt, src, setUniforms);
        else this.#disposeStatic(rt);
        const fbKey = wantsFb ? `${s.effect}:${s.custom?.id || ''}` : null;
        if (wantsFb) {
          if (!rt.prev) rt.prev = new Target(gl, rt.bg.w, rt.bg.h);
          if (rt.fbKey !== fbKey) { rt.prev.clearTo(); rt.bg.clearTo(); }
          gl.activeTexture(gl.TEXTURE0 + FEEDBACK_UNIT);
          gl.bindTexture(gl.TEXTURE_2D, rt.bg.tex);
          rt.prev.bind();
        } else {
          if (rt.prev) { rt.prev.dispose(); rt.prev = null; }
          rt.bg.bind();
        }
        rt.fbKey = fbKey;
        if (wantsFb) rt.prev.bind(); else rt.bg.bind(); // the still layer may have bound its own target
        gl.activeTexture(gl.TEXTURE0 + AUDIO_UNIT);
        gl.bindTexture(gl.TEXTURE_2D, this.audioTex);
        gl.activeTexture(gl.TEXTURE0 + STATIC_UNIT);
        gl.bindTexture(gl.TEXTURE_2D, rt.stat?.ready?.tex || null);
        gl.activeTexture(gl.TEXTURE0);
        if (prog) {
          setUniforms(prog.use(), rt.bg.w, rt.bg.h);
          this.tri.draw();
        }
        gl.activeTexture(gl.TEXTURE0 + STATIC_UNIT);
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.activeTexture(gl.TEXTURE0);
        if (wantsFb) {
          gl.activeTexture(gl.TEXTURE0 + FEEDBACK_UNIT);
          gl.bindTexture(gl.TEXTURE_2D, null); // never leave a render target bound as a texture
          gl.activeTexture(gl.TEXTURE0);
          [rt.bg, rt.prev] = [rt.prev, rt.bg];
        }
      }
    }

    const pc = s.particles || {};
    const modeIndex = PARTICLE_MODE_INDEX[pc.mode] ?? -1;
    if (modeIndex >= 0) {
      const count = Math.min(this.opts.maxParticles, Math.max(10, pc.count | 0));
      if (!rt.ps) rt.ps = new ParticleSystem(gl, count);
      else if (rt.ps.count !== count || rt.psMode !== pc.mode) rt.ps.alloc(count);
      rt.psMode = pc.mode;
      if (!rt.fx) rt.fx = new Target(gl, rt.bg.w, rt.bg.h);
      const pcolors = (pc.colors || prm.colors || []).map(hexToRgb);
      while (pcolors.length < 3) pcolors.push([1, 1, 1]);
      const audioReact = prm.audio ?? 0.5;
      const cfg = {
        modeIndex, speed: pc.speed ?? 0.5, p1: pc.p1 ?? 0.5, p2: pc.p2 ?? 0.5,
        aspect: rt.fx.w / rt.fx.h, size: pc.size ?? 0.4, px: rt.fx.h / 720,
        bass: audio[1] * audioReact, level: audio[0] * audioReact, high: audio[3] * audioReact,
        c1: pcolors[0], c2: pcolors[1], c3: pcolors[2],
      };
      rt.ps.update(dt, cfg);
      rt.fx.bind();
      const trails = Math.max(0, Math.min(1, pc.trails ?? 0));
      if (trails <= 0.001) {
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      } else {
        const keep = Math.pow(Math.min(0.995, 1 - Math.pow(1 - trails, 1.6) * 0.9), Math.min(dt, 0.1) * 60);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
        this.solid.use().v4('uColor', [0, 0, 0, 1 - keep]);
        this.tri.draw();
        gl.blendEquation(gl.FUNC_REVERSE_SUBTRACT);
        gl.blendFunc(gl.ONE, gl.ONE);
        this.solid.use().v4('uColor', [1.5 / 255, 1.5 / 255, 1.5 / 255, 0]);
        this.tri.draw();
        gl.blendEquation(gl.FUNC_ADD);
        gl.disable(gl.BLEND);
      }
      rt.ps.draw(cfg);
      rt.hasFx = true;
    } else {
      if (rt.ps) { rt.ps.dispose(); rt.ps = null; rt.psMode = null; }
      if (rt.fx) { rt.fx.dispose(); rt.fx = null; }
      rt.hasFx = false;
    }
    return rt;
  }

  #updateMask(W, H) {
    const masks = (this.state.masks || []).filter((m) => m.enabled !== false && m.points?.length >= 3);
    const mw = Math.max(64, Math.min(1024, Math.round(W / 2)));
    const mh = Math.max(36, Math.round(mw * H / W));
    const key = JSON.stringify([mw, mh, masks]);
    if (key === this.maskKey) return;
    this.maskKey = key;
    this.hasMask = masks.length > 0;
    if (!this.hasMask) return;
    const c = this.maskCanvas;
    c.width = mw; c.height = mh;
    const ctx = c.getContext('2d');
    const includes = masks.filter((m) => m.mode === 'include');
    const excludes = masks.filter((m) => m.mode !== 'include');
    ctx.filter = 'none';
    ctx.fillStyle = includes.length ? '#000' : '#fff';
    ctx.fillRect(0, 0, mw, mh);
    const draw = (m, color) => {
      const blur = Math.max(0, (m.feather || 0) * mw);
      ctx.filter = blur > 0.3 ? `blur(${blur.toFixed(1)}px)` : 'none';
      ctx.fillStyle = color;
      ctx.beginPath();
      m.points.forEach(([x, y], i) => (i ? ctx.lineTo(x * mw, y * mh) : ctx.moveTo(x * mw, y * mh)));
      ctx.closePath();
      ctx.fill();
    };
    includes.forEach((m) => draw(m, '#fff'));
    excludes.forEach((m) => draw(m, '#000'));
    ctx.filter = 'none';
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
  }

  #resizeCanvas() {
    const out = this.state.output;
    const scale = Math.min(out.renderScale ?? 1, this.autoScale);
    const dpr = Math.min(window.devicePixelRatio || 1, this.opts.preview ? 1.5 : 2);
    const cw = this.canvas.clientWidth || this.canvas.width;
    const ch = this.canvas.clientHeight || this.canvas.height;
    let w = Math.round(cw * dpr * scale);
    let h = Math.round(ch * dpr * scale);
    const k = Math.min(1, this.opts.maxSize / Math.max(w, h));
    w = Math.max(2, Math.round(w * k)); h = Math.max(2, Math.round(h * k));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    return [w, h];
  }

  #autoQuality(dt) {
    const out = this.state.output;
    if (!out.autoQuality || this.opts.preview) { this.autoScale = 1; return; }
    if (this.fps < 42) { this.lowFpsTime += dt; this.highFpsTime = 0; }
    else if (this.fps > 57) { this.highFpsTime += dt; this.lowFpsTime = 0; }
    else { this.lowFpsTime = 0; this.highFpsTime = 0; }
    if (this.lowFpsTime > 3 && this.autoScale > 0.45) { this.autoScale = Math.round((this.autoScale - 0.1) * 100) / 100; this.lowFpsTime = 0; }
    if (this.highFpsTime > 12 && this.autoScale < 1) { this.autoScale = Math.min(1, Math.round((this.autoScale + 0.1) * 100) / 100); this.highFpsTime = 0; }
  }

  /** Render one frame. dt in seconds. */
  render(dt) {
    if (this.lost) return;
    const gl = this.gl;
    dt = Math.max(0, Math.min(dt, 0.1));
    this.time += dt;
    if (dt > 0) this.fps += (1 / Math.max(dt, 1e-3) - this.fps) * 0.05;
    this.#autoQuality(dt);
    const [W, H] = this.#resizeCanvas();
    if (this.scene.resize(W, H)) this.snapMix = 0;
    const audio = this.#computeAudio(dt);
    const st = this.state;

    // 1. surfaces
    const alive = new Set();
    const drawn = [];
    for (const s of st.surfaces) {
      alive.add(s.id);
      if (s.visible === false || (s.opacity ?? 1) <= 0) continue;
      drawn.push([s, this.#renderSurface(s, dt, W, H, audio)]);
    }
    for (const [id, rt] of this.runtimes) if (!alive.has(id)) { this.#disposeRuntime(rt); this.runtimes.delete(id); }
    if (this.usedCustom.size || this.failedLogs?.size) this.#evictCustom();
    for (const id of this.customErrors.keys()) {
      if (!st.surfaces.some((s) => s.effect === 'custom' && s.custom?.id === id)) this.customErrors.delete(id);
    }

    // 2. compose
    this.scene.bind();
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    this.compose.use().i('uBg', 0).i('uFx', 1);
    for (const [s, rt] of drawn) {
      if (s.blend === 'add' || s.blend === 'screen') gl.blendFunc(gl.ONE, gl.ONE);
      else gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, rt.bg.tex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, rt.fx ? rt.fx.tex : rt.bg.tex);
      this.compose
        .m3('uInv', toGL(invert3(squareToQuad(s.corners))))
        .f('uOpacity', s.opacity ?? 1).f('uFeather', (s.feather || 0) * 0.5)
        .f('uHasBg', rt.hasBg ? 1 : 0).f('uHasFx', rt.hasFx ? 1 : 0);
      this.tri.draw();
    }
    gl.disable(gl.BLEND);

    // 3. output
    this.#updateMask(W, H);
    const out = st.output;
    const target = st.master.blackout ? 0 : (st.master.brightness ?? 1);
    this.fade += (target - this.fade) * (1 - Math.exp(-dt * 6));
    this.snapMix = Math.max(0, this.snapMix - dt / 1.2);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, H);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.scene.tex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.snap.tex);
    const eb = out.edgeBlend || {};
    const flip = this.opts.ignoreFlip ? [0, 0] : [out.flipX ? 1 : 0, out.flipY ? 1 : 0];
    const test = { grid: 1, white: 2 }[out.testPattern] || 0;
    this.final.use()
      .i('uScene', 0).i('uMask', 1).i('uSnap', 2)
      .m3('uKInv', toGL(invert3(squareToQuad(out.keystone))))
      .v2('uFlip', flip[0], flip[1]).v2('uRes', W, H)
      .f('uHasMask', this.hasMask ? 1 : 0)
      .f('uBright', out.brightness ?? 1).f('uContrast', out.contrast ?? 1).f('uGamma', out.gamma ?? 1)
      .f('uSat', out.saturation ?? 1).f('uTemp', out.temperature || 0).f('uVignette', out.vignette || 0)
      .f('uFade', this.fade).f('uSnapMix', this.snapMix * this.snapMix)
      .v4('uBlend', [eb.left || 0, eb.right || 0, eb.top || 0, eb.bottom || 0]).f('uBlendGamma', eb.gamma || 2.2)
      .i('uTest', test);
    this.tri.draw();
    gl.activeTexture(gl.TEXTURE0);
  }

  get effectiveScale() {
    return Math.min(this.state.output.renderScale ?? 1, this.autoScale);
  }

  dispose() {
    for (const rt of this.runtimes.values()) this.#disposeRuntime(rt);
    this.runtimes.clear();
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
