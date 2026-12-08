// GLSL fragment shader library. Each effect implements:
//   vec3 effect(vec2 uv, vec2 p, float t)
// uv: 0..1 surface coordinates (y up), p: centred, aspect-corrected and scaled, t: effect time.
// Uniforms available: uRes, uP1, uP2, uC1..uC3 (palette), uAudio (level, bass, mid, high), uAudioReact.
// Visualizer helpers: audioSpec(x) / audioPeak(x) (spectrum and falling peak caps, 0..1, x 0 = bass),
// audioWave(x) (waveform, -1..1). Effects that call feedback(uv) get their own previous frame and
// skip the usual hue/intensity post-step (it would compound every frame); they apply it to what
// they draw new instead, and fade the old frame with feedbackFade().

export const COMMON = `#version 300 es
#define LP_FEEDBACK 0
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform float uTime, uIntensity, uScale, uP1, uP2, uHue, uAudioReact, uDeltaTime;
uniform sampler2D uAudioTex, uFeedback;
uniform vec2 uRes;
uniform vec3 uC1, uC2, uC3;
uniform vec4 uAudio;
#define PI 3.14159265
#define TAU 6.28318531

float hash11(float p) { p = fract(p * .1031); p *= p + 33.33; p *= p + p; return fract(p); }
float hash21(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
vec2 hash22(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * vec3(.1031, .1030, .0973)); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.xx + p3.yz) * p3.zy); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3. - 2. * f);
  return mix(mix(hash21(i), hash21(i + vec2(1, 0)), u.x), mix(hash21(i + vec2(0, 1)), hash21(i + vec2(1, 1)), u.x), u.y);
}
float fbm(vec2 p) {
  float v = 0., a = .5;
  mat2 m = mat2(1.6, 1.2, -1.2, 1.6);
  for (int i = 0; i < 5; i++) { v += a * noise(p); p = m * p; a *= .5; }
  return v;
}
vec3 pal(float t) {
  t = fract(t) * 3.;
  if (t < 1.) return mix(uC1, uC2, smoothstep(0., 1., t));
  if (t < 2.) return mix(uC2, uC3, smoothstep(0., 1., t - 1.));
  return mix(uC3, uC1, smoothstep(0., 1., t - 2.));
}
vec3 hueShift(vec3 c, float h) {
  const vec3 k = vec3(0.57735);
  float ca = cos(h * TAU);
  return c * ca + cross(k, c) * sin(h * TAU) + k * dot(k, c) * (1. - ca);
}
float level() { return uAudio.x * uAudioReact; }
float bass() { return uAudio.y * uAudioReact; }
float mids() { return uAudio.z * uAudioReact; }
float highs() { return uAudio.w * uAudioReact; }
float audioSpec(float x) { return texture(uAudioTex, vec2((clamp(x, 0., 1.) * 31. + .5) / 64., .125)).r; }
float audioPeak(float x) { return texture(uAudioTex, vec2((clamp(x, 0., 1.) * 31. + .5) / 64., .375)).r; }
float audioWave(float x) { return texture(uAudioTex, vec2((clamp(x, 0., 1.) * 63. + .5) / 64., .625)).r * 2. - 1.; }
vec3 feedback(vec2 uv) {
  if (any(lessThan(uv, vec2(0.))) || any(greaterThan(uv, vec2(1.)))) return vec3(0.);
  return texture(uFeedback, uv).rgb;
}
// keep = how much survives per frame at 60 fps; the floor lets dim trails really reach black.
vec3 feedbackFade(vec3 c, float keep) { return max(c * pow(keep, uDeltaTime * 60.) - 1. / 255., 0.); }
mat2 lpRot(float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }
`;

const MAIN = `
void main() {
  float aspect = uRes.x / max(uRes.y, 1.);
  vec2 p = (vUv - 0.5) * vec2(aspect, 1.) * 2. / max(uScale, 0.05);
  vec3 col = effect(vUv, p, uTime);
#if LP_FEEDBACK
  outColor = vec4(clamp(col, 0., 1.), 1.);
#else
  col = hueShift(col, uHue);
  col *= uIntensity * (1. + 0.5 * level());
  outColor = vec4(max(col, 0.), 1.);
#endif
}`;

/** Effects that read their previous frame (built-in or custom) call feedback(). */
export const usesFeedback = (src) => /\bfeedback\s*\(/.test(String(src || ''));
const withFeedback = (common, src) => (usesFeedback(src) ? common.replace('#define LP_FEEDBACK 0', '#define LP_FEEDBACK 1') : common);

export const EFFECT_GLSL = {
  none: `vec3 effect(vec2 uv, vec2 p, float t) { return vec3(0.); }`,

  aurora: `
vec3 effect(vec2 uv, vec2 p, float t) {
  vec3 col = mix(uC3 * 0.06, vec3(0.0, 0.004, 0.015), uv.y);
  vec2 sg = floor(uv * uRes / 3.);
  float s = hash21(sg);
  col += vec3(smoothstep(0.996, 1., s)) * (0.5 + 0.5 * sin(t * 2. + s * 60.));
  float layers = 2. + floor(uP1 * 4.);
  for (int i = 0; i < 6; i++) {
    float fi = float(i);
    if (fi >= layers) break;
    float base = -0.35 + fi * 0.13;
    float wave = base + 0.22 * sin(p.x * 0.7 + t * 0.25 + fi * 1.7)
               + 0.45 * (fbm(vec2(p.x * 0.6 + fi * 7.3, t * 0.1 + fi)) - 0.5);
    float d = p.y - wave;
    float glow = exp(-max(d, 0.) * (1.6 + (1. - uP2) * 3.)) * smoothstep(-0.04, 0.03, d);
    float rays = 0.35 + 1.1 * pow(fbm(vec2(p.x * 9. + fi * 3.1, t * 0.35)), 1.5);
    vec3 c = pal(fi * 0.17 + d * 0.35 + t * 0.015);
    col += c * glow * rays * 0.62 * (1. + bass() * 1.5);
  }
  return col;
}`,

  nebula: `
vec3 effect(vec2 uv, vec2 p, float t) {
  p *= 1.2;
  vec2 q = vec2(fbm(p + t * 0.04), fbm(p + vec2(5.2, 1.3) - t * 0.03));
  vec2 r = vec2(fbm(p + 3. * q + vec2(1.7, 9.2) + t * 0.06), fbm(p + 3. * q + vec2(8.3, 2.8)));
  float f = fbm(p + (1.5 + uP1 * 3.) * r);
  vec3 col = mix(uC1 * 0.15, uC2, clamp(f * f * 2.2, 0., 1.));
  col = mix(col, uC3, clamp(length(q) * 0.9 - 0.25, 0., 1.) * 0.85);
  col *= f * 1.7 * (1. + bass() * 0.8);
  float s = hash21(floor(uv * uRes / 2.));
  col += smoothstep(0.995, 1., s) * (0.4 + 0.6 * sin(t * 3. + s * 90.)) * uP2 * 1.5;
  return col;
}`,

  liquid: `
vec3 effect(vec2 uv, vec2 p, float t) {
  vec2 q = p * 1.3;
  for (int i = 1; i < 7; i++) {
    float fi = float(i);
    q += vec2(0.7 / fi * sin(fi * q.y + t + 0.3 * fi), 0.7 / fi * cos(fi * q.x + t * 0.8 + 0.3 * fi)) * (0.4 + uP1);
  }
  float v = 0.5 + 0.5 * sin(q.x + q.y + bass());
  vec3 col = pal(v * 0.8 + t * 0.03 + uP2 * length(q) * 0.15);
  return col * (0.55 + 0.55 * v);
}`,

  plasma: `
vec3 effect(vec2 uv, vec2 p, float t) {
  p *= 1.5;
  float v = sin(p.x * 3. + t) + sin(p.y * 3. + t * 1.3) + sin((p.x + p.y) * 2. + t * 0.7)
          + sin(length(p * vec2(1., 1.3)) * 4. - t * 1.5);
  v += uP1 * 2. * sin(length(p - vec2(sin(t * .4), cos(t * .3))) * 6. - t * 2.);
  vec3 col = pal(v * 0.125 + t * 0.05);
  float k = 0.5 + 0.5 * sin(v * PI);
  return col * mix(1., k * 1.4, uP2) * (1. + bass());
}`,

  fire: `
vec3 effect(vec2 uv, vec2 p, float t) {
  vec2 q = vec2(p.x, uv.y * 2.);
  float n = fbm(vec2(q.x * 1.6, q.y * 1.3 - t * 1.6));
  n += 0.5 * fbm(vec2(q.x * 3.2, q.y * 2.6 - t * 2.6));
  float h = (1.2 + uP1 * 1.4) - q.y * 0.85;
  float f = clamp(n * h - 0.35 + bass() * 0.35, 0., 1.6);
  f = pow(f, 1.2 + (1. - uP2) * 1.2);
  vec3 col = mix(vec3(0.), uC1, smoothstep(0., 0.35, f));
  col = mix(col, uC2, smoothstep(0.25, 0.8, f));
  col = mix(col, uC3, smoothstep(0.7, 1.25, f));
  return col;
}`,

  caustics: `
vec3 effect(vec2 uv, vec2 p, float t) {
  vec2 q = mod(p * 2.2, TAU) - 250.;
  vec2 i = q;
  float c = 1.;
  float inten = 0.005;
  float tt = t * 0.6;
  for (int n = 0; n < 5; n++) {
    float tn = tt * (1. - (3.5 / float(n + 1)));
    i = q + vec2(cos(tn - i.x) + sin(tn + i.y), sin(tn - i.y) + cos(tn + i.x));
    c += 1. / length(vec2(q.x / (sin(i.x + tn) / inten), q.y / (cos(i.y + tn) / inten)));
  }
  c /= 5.;
  c = 1.17 - pow(c, 1.4);
  float v = pow(abs(c), 8.);
  vec3 base = mix(uC1, uC2, clamp(uv.y * (0.6 + uP2) + 0.1 * sin(t * 0.3 + p.x), 0., 1.));
  return base * 0.65 + uC3 * clamp(v, 0., 1.5) * (0.3 + uP1) * (1. + bass());
}`,

  clouds: `
vec3 effect(vec2 uv, vec2 p, float t) {
  vec2 q = p + vec2(t * 0.12, t * 0.02);
  float f = fbm(q * 1.1 + fbm(q * 0.7 + t * 0.05) * (1. + uP1 * 2.5));
  float f2 = fbm(q * 2.6 - t * 0.09);
  vec3 sky = mix(uC1, uC2, uv.y);
  float c = smoothstep(0.55 - uP2 * 0.35, 0.95, f * 0.85 + f2 * 0.3);
  return mix(sky * 0.6, uC3, c) * (1. + bass() * 0.5);
}`,

  tunnel: `
vec3 effect(vec2 uv, vec2 p, float t) {
  float r = length(p);
  float a = atan(p.y, p.x);
  float z = 0.6 / (r + 0.04) + t * 2.;
  float rings = 0.5 + 0.5 * sin(z * PI * (0.6 + uP1 * 2.));
  float spokes = 0.5 + 0.5 * sin(a * (3. + floor(uP2 * 12.)) + z * 0.4);
  vec3 col = pal(z * 0.04 + a / TAU) * (pow(rings, 3.) * 0.9 + spokes * 0.35);
  col *= smoothstep(0.0, 0.5, r) * (1. + bass() * 1.5);
  col += pal(t * 0.1) * exp(-r * 5.) * 0.6 * (1. + bass() * 2.);
  return col;
}`,

  kaleidoscope: `
vec3 effect(vec2 uv, vec2 p, float t) {
  float seg = 3. + floor(uP1 * 12.);
  float r = length(p);
  float a = atan(p.y, p.x) + t * 0.1;
  float s = TAU / seg;
  a = mod(a, s);
  a = abs(a - s * 0.5);
  vec2 q = r * vec2(cos(a), sin(a));
  q += vec2(t * 0.15, t * 0.05);
  float f = fbm(q * 2. + fbm(q * 3. - t * 0.1) * (1. + uP2 * 2.5));
  vec3 col = pal(f * 1.6 + r * 0.3 - t * 0.05);
  col *= 0.3 + 1.3 * f * (1. + bass());
  col *= smoothstep(2.0, 0.3, r) * 0.8 + 0.2;
  return col;
}`,

  mandala: `
vec3 effect(vec2 uv, vec2 p, float t) {
  float r = length(p) + 1e-3;
  float a = atan(p.y, p.x);
  float arms = 2. + floor(uP1 * 8.);
  float s = sin(a * arms + log(r) * (3. + uP2 * 9.) - t * 2.);
  float g = smoothstep(0., 0.9, s) * exp(-r * 0.5);
  vec3 col = pal(r * 0.4 - t * 0.1 + a / TAU) * g * 1.5;
  col += pal(t * 0.05) * 0.07 / (r + 0.12) * (1. + bass() * 2.);
  return col;
}`,

  starwarp: `
vec3 effect(vec2 uv, vec2 p, float t) {
  vec3 col = vec3(0.);
  float density = 0.85 - uP2 * 0.4;
  for (int l = 0; l < 5; l++) {
    float fl = float(l);
    float depth = fract(t * 0.12 * (0.5 + uP1 * 2.5) + fl * 0.2);
    float sc = mix(18., 0.6, depth);
    float fade = smoothstep(0., 0.4, depth) * smoothstep(1., 0.85, depth);
    vec2 g = p * sc + fl * 17.31;
    vec2 id = floor(g);
    vec2 f = fract(g) - 0.5;
    vec2 o = hash22(id) - 0.5;
    float d = length(f - o * 0.7);
    float on = step(density, hash21(id + 3.7));
    float star = on * 0.025 / max(d, 0.004) * smoothstep(0.5, 0.1, d);
    col += pal(hash21(id) + fl * 0.13) * star * fade * (1. + bass());
  }
  return col;
}`,

  voronoi: `
vec3 effect(vec2 uv, vec2 p, float t) {
  vec2 g = p * 2.5;
  vec2 i = floor(g), f = fract(g);
  float d1 = 8., d2 = 8.;
  vec2 cid = vec2(0.);
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 b = vec2(float(x), float(y));
    vec2 o = hash22(i + b);
    o = 0.5 + 0.5 * sin(t * 0.6 + TAU * o);
    float d = length(b + o - f);
    if (d < d1) { d2 = d1; d1 = d; cid = i + b; } else if (d < d2) { d2 = d; }
  }
  float edge = d2 - d1;
  float h = hash21(cid);
  vec3 col = pal(h + t * 0.02) * (0.15 + 0.45 * (1. - d1));
  col *= 1. + uP2 * 0.8 * sin(h * TAU + t * 2.);
  col += uC3 * smoothstep(0.04 + uP1 * 0.15, 0., edge) * (1.1 + bass() * 2.);
  return col;
}`,

  hexgrid: `
vec4 hexCoords(vec2 p) {
  const vec2 s = vec2(1., 1.7320508);
  vec4 hc = floor(vec4(p, p - vec2(.5, 1.)) / s.xyxy) + .5;
  vec4 h = vec4(p - hc.xy * s, p - (hc.zw + .5) * s);
  return dot(h.xy, h.xy) < dot(h.zw, h.zw) ? vec4(h.xy, hc.xy) : vec4(h.zw, hc.zw + .5);
}
float hexDist(vec2 p) { p = abs(p); return max(dot(p, normalize(vec2(1., 1.7320508))), p.x); }
vec3 effect(vec2 uv, vec2 p, float t) {
  vec4 h = hexCoords(p * 3.5);
  float d = hexDist(h.xy);
  float wave = sin(length(h.zw) * 0.6 - t * 2. + hash21(h.zw) * uP1 * 8.);
  float w = max(wave, 0.);
  float fill = smoothstep(0.5, 0.44, d);
  float line = smoothstep(0.035, 0., abs(d - 0.45));
  vec3 c = pal(length(h.zw) * 0.05 + t * 0.05);
  return c * (fill * uP2 * 0.5 * (0.3 + w) + line * (0.25 + 1.1 * w) * (1. + bass() * 1.5));
}`,

  waves: `
vec3 effect(vec2 uv, vec2 p, float t) {
  vec3 col = vec3(0.);
  for (int i = 0; i < 12; i++) {
    float fi = float(i);
    float y = (fi / 11. - 0.5) * 1.8;
    float w = y + 0.15 * sin(p.x * (1.5 + fi * 0.2) + t * (0.8 + fi * 0.07) + fi)
            + 0.25 * (fbm(vec2(p.x * 0.8 + fi, t * 0.2)) - 0.5) * (1. + uP1 * 3.);
    float d = abs(p.y - w);
    col += pal(fi / 12. + t * 0.03) * (0.003 + 0.006 * uP2) / max(d, 0.002) * (1. + bass() * 1.5);
  }
  return col * 0.55;
}`,

  metaballs: `
vec3 effect(vec2 uv, vec2 p, float t) {
  float aspect = uRes.x / uRes.y;
  float v = 0.;
  for (int i = 0; i < 9; i++) {
    float fi = float(i);
    vec2 c = vec2(sin(t * 0.3 * (1. + fi * 0.13) + fi * 2.1) * 0.85 * aspect, sin(t * 0.23 * (1. + fi * 0.11) + fi * 1.7) * 0.85);
    float r = 0.14 + 0.1 * hash11(fi + 0.5) + 0.12 * uP1 + 0.05 * bass();
    vec2 d = p - c;
    v += r * r / max(dot(d, d), 1e-4);
  }
  float m = smoothstep(0.9, 1.05 + uP2 * 0.8, v);
  vec3 bg = mix(uC1 * 0.25, uC1 * 0.6, uv.y);
  vec3 blob = mix(uC2, uC3, clamp((v - 1.) * 0.25, 0., 1.));
  return mix(bg, blob, m) + uC2 * 0.25 * smoothstep(0.4, 1., v) * (1. - m);
}`,

  matrix: `
vec3 effect(vec2 uv, vec2 p, float t) {
  float cols = floor(20. + uP1 * 60.);
  float aspect = uRes.x / uRes.y;
  vec2 g = vec2(uv.x * cols, uv.y * cols / aspect * 1.6);
  vec2 id = floor(g);
  vec2 f = fract(g);
  float sp = 0.4 + hash11(id.x * 1.7) * 1.2;
  float rows = cols / aspect * 1.6;
  float head = fract(-t * sp * 0.12 + hash11(id.x * 3.7));
  float y = uv.y;
  float dist = fract(y - head);
  float trail = exp(-dist * (4. + (1. - uP2) * 18.));
  vec2 sub = floor(f * vec2(3., 5.));
  float flick = floor(t * (2. + 6. * hash21(id)));
  float on = step(0.4, hash21(id * 13.1 + sub + flick));
  float inside = step(0.12, f.x) * step(f.x, 0.88) * step(0.08, f.y) * step(f.y, 0.92);
  float glyph = on * inside;
  float isHead = smoothstep(1. / rows * 1.5, 0., dist);
  vec3 col = uC2 * glyph * trail * (1. + bass());
  col = mix(col, uC3 * glyph * 1.5, isHead);
  col += uC1 * 0.05 * trail;
  return col;
}`,

  gradient: `
vec3 effect(vec2 uv, vec2 p, float t) {
  float v = 0.5 + 0.5 * sin(p.x * (0.5 + uP1 * 2.) + t * 0.5) * cos(p.y * 0.8 + t * 0.3);
  return pal(v * 0.6 + t * 0.02) * (0.8 + 0.4 * bass());
}`,

  solid: `vec3 effect(vec2 uv, vec2 p, float t) { return uC1 * (1. + 0.5 * bass()); }`,

  testgrid: `
vec3 effect(vec2 uv, vec2 p, float t) {
  float n = 8. + floor(uP1 * 24.);
  vec2 gp = uv * n;
  vec2 g = abs(fract(gp + 0.5) - 0.5) / max(fwidth(gp), 1e-4);
  float line = 1. - clamp(min(g.x, g.y) - 0.5, 0., 1.);
  vec2 px = uv * uRes;
  vec2 c = abs(uv - 0.5) * uRes;
  float cross = 1. - step(2., min(c.x, c.y));
  float border = 1. - step(4., min(min(px.x, px.y), min(uRes.x - px.x, uRes.y - px.y)));
  vec2 pp = (uv - .5) * vec2(uRes.x / uRes.y, 1.);
  float lr = length(pp);
  float circ = 1. - clamp(abs(lr - 0.45) / max(fwidth(lr), 1e-4) - 0.5, 0., 1.);
  vec3 col = vec3(0.03) + vec3(0.55) * line;
  col = mix(col, vec3(0.3, 0.7, 1.), circ);
  col = mix(col, vec3(1., 0.25, 0.25), cross);
  col = mix(col, vec3(0.2, 1., 0.35), border);
  // corner markers: TL red, TR green, BR blue, BL yellow
  vec2 cu = vec2(uv.x, 1. - uv.y);
  float m = 0.06;
  if (cu.x < m && cu.y < m) col = vec3(1., 0.1, 0.1);
  if (cu.x > 1. - m && cu.y < m) col = vec3(0.1, 1., 0.1);
  if (cu.x > 1. - m && cu.y > 1. - m) col = vec3(0.2, 0.4, 1.);
  if (cu.x < m && cu.y > 1. - m) col = vec3(1., 1., 0.1);
  return col / max(uIntensity, 0.01);
}`,

  // ---------- visualizers (original, in the spirit of the classic music players) ----------
  spectrum: `
vec3 effect(vec2 uv, vec2 p, float t) {
  float n = floor(mix(12., 48., uP1));
  float mirror = step(0.5, uP2);
  float x = uv.x * n, i = floor(x), fx = fract(x);
  float bx = (i + .5) / n;
  float y = mirror > .5 ? abs(uv.y - .5) * 2. : uv.y;
  float gain = mix(.55, 1.25, uAudioReact);
  float h = min(.97, .02 + audioSpec(bx) * gain);
  float pk = min(.985, .02 + audioPeak(bx) * gain);
  float bar = step(.14, fx) * step(fx, .86);
  float led = step(.22, fract(y * 30.));
  vec3 c = y < .5 ? mix(uC1, uC2, y * 2.) : mix(uC2, uC3, y * 2. - 1.);
  vec3 col = c * bar * led * (step(y, h) + .06);
  float cap = bar * (1. - smoothstep(.006, .011, abs(y - pk - .012)));
  return max(col, mix(c, vec3(1.), .55) * cap);
}`,

  scope: `
float scopeY(float x) { return .5 + audioWave(x) * .42 * mix(.5, 1.4, uAudioReact); }
vec3 effect(vec2 uv, vec2 p, float t) {
  float e = .5 / 63.;
  float y = scopeY(uv.x);
  float slope = (scopeY(uv.x + e) - scopeY(uv.x - e)) / (2. * e) * uRes.y / uRes.x;
  float d = abs(uv.y - y) * uRes.y / sqrt(1. + slope * slope);
  float px = uRes.y / 720.;
  float thick = mix(1.5, 7., uP1) * px;
  float core = 1. - smoothstep(thick * .5, thick, d);
  float glow = exp(-d / (thick * mix(2., 10., uP2)));
  vec2 g = uv * vec2(10., 8.);
  vec2 gd = abs(fract(g + .5) - .5) / fwidth(g);
  float grid = 1. - min(min(gd.x, gd.y), 1.);
  vec3 c = pal(uv.x * .5 + t * .03);
  return uC1 * .1 * grid + c * glow * .7 + mix(c, vec3(1.), .5) * core;
}`,

  circscope: `
vec3 effect(vec2 uv, vec2 p, float t) {
  vec2 q = lpRot(t * .15) * p;
  float r = length(q), a = atan(q.y, q.x);
  float x = abs(fract(a / TAU) * 2. - 1.);           // mirrored around the circle: no seam
  float R = .52 + bass() * .12;
  float rr = R + audioWave(fract(x * .5 + t * .02)) * .28 * mix(.5, 1.4, uAudioReact);
  float px = 2. / uRes.y;
  float d = abs(r - rr);
  float ring = (1. - smoothstep(px * mix(1., 4., uP1), px * mix(2.5, 7., uP1), d)) + exp(-d / (px * 18.)) * .5;
  // spectrum spikes pointing inwards
  float segs = floor(mix(24., 96., uP2));
  float sa = fract(a / TAU * segs);
  float band = audioSpec(abs(fract(floor(a / TAU * segs) / segs) * 2. - 1.));
  float inner = R * .82;
  float spike = step(abs(sa - .5), .28) * step(r, inner) * step(inner - band * .45, r);
  // pulsing dots on the outer orbit
  float dots = 0.;
  for (int i = 0; i < 12; i++) {
    float fi = float(i);
    vec2 c = (R + .25 + audioSpec(fi / 11.) * .15) * vec2(cos(fi / 12. * TAU - t * .3), sin(fi / 12. * TAU - t * .3));
    dots += exp(-length(q - c) / (px * (3. + audioSpec(fi / 11.) * 10.)));
  }
  vec3 c1 = pal(a / TAU + t * .05), c2 = pal(r + t * .08);
  return c1 * ring + c2 * spike * .9 + uC3 * dots * .6;
}`,

  barswaves: `
vec3 effect(vec2 uv, vec2 p, float t) {
  float n = floor(mix(16., 64., uP1));
  float x = uv.x * n, fx = fract(x);
  float bx = (floor(x) + .5) / n;
  float h = audioSpec(abs(bx * 2. - 1.)) * .42 * mix(.55, 1.3, uAudioReact) + .01;  // lows in the middle
  float y = uv.y - .5;
  float bar = step(.18, fx) * step(fx, .82);
  float up = step(0., y) * step(y, h);
  float down = step(y, 0.) * step(-y, h * .6) * (1. + y / max(h * .6, .001)) * .45;  // softer reflection
  vec3 bc = pal(bx * .8 + t * .02);
  vec3 col = bc * bar * (up * (.55 + y / max(h, .001) * .6) + down);
  // waveform ribbon on top
  float wy = audioWave(uv.x) * .18 * mix(.5, 1.4, uAudioReact) + .5 + .03 * sin(uv.x * 6. + t);
  float d = abs(uv.y - wy) * uRes.y;
  float px = uRes.y / 720.;
  float line = (1. - smoothstep(1.5 * px, 3. * px, d)) + exp(-d / (px * mix(6., 26., uP2))) * .5;
  // a faint horizon
  float hz = exp(-abs(y) * 60.) * .25;
  return col + uC3 * line + uC2 * hz;
}`,

  swirl: `
vec3 effect(vec2 uv, vec2 p, float t) {
  float k = uDeltaTime * 60.;
  float aspect = uRes.x / uRes.y;
  vec2 c = vec2(.5) + .08 * vec2(sin(t * .31), cos(t * .23));
  vec2 d = (uv - c) * vec2(aspect, 1.);
  float r = length(d);
  float rot = (.004 + .016 * uP1) * (1. + bass() * 1.5) + .006 * sin(r * 7. - t);
  float zoom = pow(1. - (.003 + .009 * uP1) * (1. + bass()), k);
  d = lpRot(rot * k) * d * zoom;
  d += .0025 * k * (.3 + uP2) * vec2(sin(d.y * 11. + t * 2.), cos(d.x * 11. - t * 1.7));
  vec3 prev = feedbackFade(hueShift(feedback(c + d / vec2(aspect, 1.)), .0015 * k), .965);
  // new ink: a rotating oscilloscope line through the centre, and a bass ring
  vec2 q = lpRot(t * .21) * p;
  float wy = audioWave(clamp(q.x * .5 + .5, 0., 1.)) * .35 * mix(.5, 1.4, uAudioReact);
  float px = 2. / uRes.y;
  float line = (1. - smoothstep(px * 1.5, px * 3.5, abs(q.y - wy))) * step(abs(q.x), 1.);
  float lows = audioSpec(.08) * mix(.5, 1.4, uAudioReact);
  float ring = (1. - smoothstep(px, px * 3., abs(length(p) - .2 - lows * .35))) * (.35 + lows);
  vec3 ink = hueShift(pal(t * .07 + length(p) * .3), uHue) * (line + ring) * uIntensity;
  return max(prev, ink);
}`,

  echotunnel: `
vec3 effect(vec2 uv, vec2 p, float t) {
  float k = uDeltaTime * 60.;
  float aspect = uRes.x / uRes.y;
  vec2 d = (uv - .5) * vec2(aspect, 1.);
  d = lpRot((.002 + mids() * .01) * k * sin(t * .2)) * d * pow(1. + (.012 + .025 * uP1) * (1. + bass()), k);
  vec3 prev = feedbackFade(feedback(.5 + d / vec2(aspect, 1.)), .975);
  // new ring at the rim, shaped by the spectrum
  float r = length(p), a = atan(p.y, p.x);
  float spokes = floor(mix(1., 8., uP2));
  float x = abs(fract(a / TAU * spokes + t * .03) * 2. - 1.);
  float R = .82 + audioSpec(x) * .25 * mix(.5, 1.4, uAudioReact);
  float px = 2. / uRes.y;
  float ring = 1. - smoothstep(px * 2., px * 5., abs(r - R));
  vec3 ink = hueShift(pal(t * .1 + x * .3), uHue) * ring * uIntensity;
  return max(prev, ink);
}`,

  pulsekaleido: `
vec2 kaleidoFold(vec2 d, float segs, float spin) {
  float r = length(d), a = atan(d.y, d.x) + spin;
  float w = TAU / segs;
  a = abs(mod(a, w) - w * .5);
  return r * vec2(cos(a), sin(a));
}
vec3 effect(vec2 uv, vec2 p, float t) {
  float k = uDeltaTime * 60.;
  float aspect = uRes.x / uRes.y;
  float segs = floor(mix(4., 12., uP1));
  // the previous frame, folded into mirrored wedges and slowly expanding outwards
  vec2 d = kaleidoFold((uv - .5) * vec2(aspect, 1.), segs, t * .05);
  d = lpRot(.008 * k * (1. + mids())) * d * pow(.982 - .01 * bass(), k);
  vec3 prev = feedbackFade(feedback(.5 + d / vec2(aspect, 1.)), .972);
  // new ink, drawn in the same folded space so it is symmetric from the start
  vec2 q = kaleidoFold(p, segs, t * .05);
  vec3 ink = vec3(0.);
  float w = TAU / segs;
  for (int i = 0; i < 5; i++) {
    float fi = float(i);
    float e = audioSpec(.05 + fi * .22) * mix(.5, 1.5, uAudioReact);
    float ang = w * .5 * (.5 + .5 * sin(t * (.4 + fi * .13) + fi * 2.3));  // anywhere inside the wedge
    float rad = .15 + .6 * (.5 + .5 * sin(t * (.23 + fi * .07) + fi * 1.3));
    vec2 c = rad * vec2(cos(ang), sin(ang));
    float s = (.03 + .1 * e) * mix(.6, 1.6, uP2);
    ink += pal(fi * .2 + t * .05) * smoothstep(s, s * .35, length(q - c));
  }
  return max(prev, hueShift(ink, uHue) * uIntensity);
}`,

  smoke: `
vec3 effect(vec2 uv, vec2 p, float t) {
  float k = uDeltaTime * 60.;
  float aspect = uRes.x / uRes.y;
  // gentle swirl plus a 4-tap blur: the trails spread out like smoke
  vec2 d = (uv - .5) * vec2(aspect, 1.);
  float r = length(d);
  d = lpRot(.003 * k * sin(t * .13 + r * 3.)) * d * pow(.997, k);
  d += .0015 * k * vec2(noise(d * 4. + t * .3) - .5, noise(d * 4. - t * .3 + 7.) - .5);
  vec2 s = .5 + d / vec2(aspect, 1.);
  vec2 o = (1. + uP2 * 2.) / uRes;
  vec3 prev = (feedback(s + vec2(o.x, 0.)) + feedback(s - vec2(o.x, 0.)) + feedback(s + vec2(0., o.y)) + feedback(s - vec2(0., o.y))) * .25;
  prev = feedbackFade(prev, .985);
  // glowing orbs on slow Lissajous paths, swelling with the music
  vec3 ink = vec3(0.);
  float n = floor(mix(2., 6., uP1));
  for (int i = 0; i < 6; i++) {
    float fi = float(i);
    if (fi >= n) break;
    vec2 c = vec2(sin(t * (.23 + fi * .07) + fi * 1.7) * aspect * .7, sin(t * (.31 + fi * .05) + fi * 2.9) * .7);
    float e = audioSpec(fi / max(n - 1., 1.));
    float rad = .07 + .14 * e * mix(.5, 1.5, uAudioReact);
    ink += pal(fi / n + t * .03) * exp(-length(p - c) / rad) * (.6 + e);
  }
  return max(prev, hueShift(min(ink, vec3(1.)), uHue) * uIntensity);
}`,

  // ---------- scenery: calm, epic landscapes (procedural, animated) ----------
  mountainlake: `
// Peaks: sharpened ridged noise. Shading uses the broad slope (no high-frequency stripes) plus
// diagonal 2D gullies and a ragged snow line, so faces read as rock and snow, not columns.
float mtProfile(float x, float seed, float freq, int oct) {
  float h = 0., a = 1., f = freq, n = 0.;
  for (int i = 0; i < 6; i++) {
    if (i >= oct) break;
    h += a * pow(1. - abs(noise(vec2(x * f, seed + float(i) * 7.3)) * 2. - 1.), 2.);
    n += a; a *= .45; f *= 2.2;
  }
  return h / n;
}
vec3 mtShade(vec2 s, float h, float slope, float sunSide, vec3 rockShadow, vec3 rockLit, vec3 snowShadow, vec3 snowLit) {
  float depth = h - s.y;
  float gully = fbm(vec2(s.x * 14. + depth * 9. * sign(slope), depth * 22.));
  float lit = clamp(smoothstep(-.8, .8, slope * sunSide) + (gully - .5) * .9, 0., 1.);
  float snow = smoothstep(.16, .06, depth + (gully - .5) * .12) + smoothstep(.62, .7, gully) * .5;
  snow = clamp(snow, 0., 1.);
  return mix(mix(rockShadow, rockLit, lit), mix(snowShadow, snowLit, lit), snow);
}

vec2 mlSun(float hor) { return vec2(-.42, hor + .14); }
vec3 mlSky(vec2 s, float t, float hor) {
  vec3 sky = mix(uC2, uC1, pow(smoothstep(hor - .02, 1., s.y), .6));
  float d = length(s - mlSun(hor));
  sky += uC3 * (exp(-d * 7.) * .55 + exp(-d * 30.) * .4) + uC3 * smoothstep(.042, .036, d);
  float c = fbm(vec2(s.x * 1.6 + t * .012, s.y * 7.));
  c = smoothstep(.62 - .3 * uP1, .9, c) * smoothstep(hor + .2, hor + .45, s.y);
  vec3 cloud = mix(uC1 * .8 + .1, uC3, exp(-d * 2.5) * .8);
  return mix(sky, cloud, c * .75);
}
float mlFar(float x) { return .44 * mtProfile(x + 3., 1., .55, 5) * (.55 + .45 * noise(vec2(x * .7, 4.))); }
float mlNear(float x) { return .16 * mtProfile(x + 11., 2., 1.3, 4); }
vec3 mlLand(vec2 s, float t, float hor) {
  vec3 col;
  vec3 haze = mix(uC2, uC1, .35);
  float h1 = hor + mlFar(s.x);
  if (s.y >= h1) col = mlSky(s, t, hor);
  else {
    float slope = (mlFar(s.x + .02) - mlFar(s.x - .02)) / .04;
    vec3 m = mtShade(s, h1, slope, 1., vec3(.16, .19, .28), vec3(.5, .42, .42), vec3(.5, .58, .76), vec3(1., .93, .86));
    col = mix(m, haze, .3 + .25 * smoothstep(h1 - .3, hor, s.y) * 0.);
  }
  float h2 = hor + mlNear(s.x) - .01;
  if (s.y < h2) {
    float slope = (mlNear(s.x + .02) - mlNear(s.x - .02)) / .04;
    col = mix(mix(vec3(.06, .1, .11), vec3(.16, .2, .17), smoothstep(-.5, .5, slope)), haze, .25);
  }
  // pines along the shore
  float k = 70., id = floor(s.x * k), fx = fract(s.x * k) - .5;
  float top = hor + .012 + .04 * hash11(id) * (.4 + .6 * noise(vec2(s.x * 3., 9.)));
  float w = .48 * (top - s.y) / (top - hor + .001);
  w *= .7 + .3 * fract((top - s.y) * 160.);
  if (s.y > hor && s.y < top && abs(fx) < w) col = vec3(.03, .06, .05);
  if (s.y > hor && s.y < hor + .006) col = vec3(.03, .05, .05);
  col = mix(col, haze * 1.05, exp(-(s.y - hor) * 30.) * .4);     // mist on the water line
  return col;
}
vec3 effect(vec2 uv, vec2 p, float t) {
  float aspect = uRes.x / uRes.y;
  vec2 s = vec2((uv.x - .5) * aspect, uv.y);
  float hor = .36;
  if (s.y >= hor) return mlLand(s, t, hor);
  float depth = hor - s.y;
  float waves = .3 + uP2;
  float rip = (noise(vec2(s.x * 9. / (depth + .05), 1. / (depth + .015) + t * .6)) - .5) * .02 * waves * (depth * 2.5 + .15);
  vec2 r = vec2(s.x + rip * .4, hor + depth + rip);
  vec3 col = mlLand(r, t, hor) * vec3(.62, .7, .78);
  col = mix(col, uC1 * .35, smoothstep(0., .35, depth) * .5);
  float sx = mlSun(hor).x;
  float g = exp(-abs(s.x - sx + rip) / (.02 + depth * .25)) * smoothstep(.55, .75, noise(vec2(s.x * 70., s.y * 260. + t * 1.5)));
  col += uC3 * g * .9 * (1. - smoothstep(.0, .35, depth) * .6);
  return col;
}`,

  campfire: `
float cfPine(vec2 s, float k, float base, float hmax, float seed) {
  float id = floor(s.x * k), fx = fract(s.x * k) - .5;
  float top = base + hmax * (.4 + .6 * hash11(id + seed));
  float w = .5 * (top - s.y) / (top - base + .001) * (.72 + .28 * fract((top - s.y) * 110.));
  return step(s.y, top) * step(abs(fx), w);
}
vec3 cfFire(float h) {
  return h < .35 ? mix(vec3(.3, .02, 0.), vec3(.95, .25, .02), h / .35)
       : h < .7 ? mix(vec3(.95, .25, .02), vec3(1., .66, .15), (h - .35) / .35)
       : mix(vec3(1., .66, .15), vec3(1., .95, .75), clamp((h - .7) / .4, 0., 1.));
}
vec3 effect(vec2 uv, vec2 p, float t) {
  float aspect = uRes.x / uRes.y;
  vec2 s = vec2((uv.x - .5) * aspect, uv.y);
  float flick = .85 + .15 * noise(vec2(t * 7., 1.)) + .12 * noise(vec2(t * 17., 3.)) + .25 * bass();
  // night sky with twinkling stars and a faint milky band
  vec3 col = mix(vec3(.01, .015, .05), vec3(.04, .07, .16), pow(uv.y, .7));
  vec2 cell = floor(s * 110.), f = fract(s * 110.) - .5;
  float hs = hash21(cell);
  float star = step(.982, hs) * smoothstep(.16, 0., length(f - (hash22(cell) - .5) * .6)) * (.55 + .45 * sin(t * 2.5 + hs * 60.));
  col += vec3(.9, .92, 1.) * star * smoothstep(.38, .6, uv.y);
  col += vec3(.18, .16, .25) * smoothstep(.62, 1., fbm(vec2(s.x * 2. + s.y * 1.5, s.y * 3.))) * smoothstep(.45, .9, uv.y) * .6;
  // dark hills and forest behind
  float hill = .34 + .05 * noise(vec2(s.x * 1.5, 4.));
  if (s.y < hill || cfPine(s, 26., hill - .01, .13, 0.) > 0.) col = vec3(.012, .02, .03);
  if (cfPine(s + vec2(.37, 0.), 14., hill - .05, .2, 7.) > 0.) col = vec3(.006, .01, .015);
  // ground, lit by the fire
  vec2 fp = vec2(0., .2);
  float ground = .27 + .015 * sin(s.x * 2.3);
  if (s.y < ground) col = vec3(.05, .035, .028) * (.6 + .5 * noise(s * vec2(40., 80.)));
  float glow = exp(-length((s - fp) * vec2(1., 2.4)) * 2.6) * flick;
  col += vec3(1., .42, .12) * glow * (s.y < ground ? .9 : .22);
  // stones around the fire
  bool stoneZone = abs(s.x - fp.x) < .26 && abs(s.y - fp.y) < .07;
  for (int i = 0; i < 7; i++) {
    if (!stoneZone) break;
    float fi = float(i), a = fi / 7. * TAU;
    vec2 c = fp + vec2(cos(a) * .2, sin(a) * .035 - .01);
    float d = length((s - c) * vec2(1., 1.8)) - .028 - .008 * hash11(fi);
    if (d < 0. && sin(a) < .3) col = vec3(.1, .09, .085) * (.5 + .9 * glow) + vec3(.35, .15, .05) * smoothstep(.0, -.03, -(s.y - c.y)) * glow;
  }
  // logs
  for (int i = 0; i < 2; i++) {
    vec2 q = lpRot(i == 0 ? .32 : -.32) * (s - fp - vec2(0., .005));
    float d = length(max(abs(q) - vec2(.13, .012), 0.)) - .012;
    if (d < 0.) col = mix(vec3(.08, .045, .025), vec3(.85, .25, .03) * flick, smoothstep(.0, .02, q.y + .012) * .8);
  }
  // flames: three tongues of noisy fire (only evaluated in a box around the fire)
  float size = .75 + .55 * uP1;
  float heat = 0.;
  bool nearFire = abs(s.x - fp.x) < .25 * size && s.y > fp.y - .03 && s.y < fp.y + .5 * size;
  for (int i = 0; i < 3; i++) {
    if (!nearFire) break;
    float fi = float(i);
    vec2 q = (s - fp - vec2((fi - 1.) * .035, .0)) / size;
    float y = q.y;
    float hgt = (.28 + .08 * sin(t * 3. + fi * 2.)) * (fi == 1. ? 1.2 : .8) * (.9 + .3 * bass());
    float n = fbm(vec2(q.x * 7. + fi * 3., y * 5. - t * 3.2));
    float wob = (n - .5) * .16 * (y * 3. + .15);
    float width = .07 * (1. - smoothstep(-.02, hgt, y)) + .004;
    float m = smoothstep(width, width * .2, abs(q.x + wob)) * smoothstep(-.03, .01, y) * smoothstep(hgt, hgt * .55, y + (n - .5) * .12);
    heat = max(heat, m * (1.15 - y / hgt * .9));
  }
  if (heat > 0.) col = mix(col, cfFire(heat), clamp(heat * 1.6, 0., 1.)) + cfFire(heat) * heat * .25;
  // rising embers
  float sparks = 8. + 28. * uP2;
  bool emberZone = abs(s.x - fp.x) < .3 && s.y > fp.y && s.y < fp.y + .75;
  for (int i = 0; i < 36; i++) {
    float fi = float(i);
    if (fi >= sparks || !emberZone) break;
    float hsh = hash11(fi * 3.7);
    float life = fract(t * (.22 + .25 * hsh) + hsh * 9.);
    vec2 ep = fp + vec2((hsh - .5) * .1 + sin(t * 2. + fi) * .05 * life, .04 + life * (.35 + .3 * hash11(fi)));
    float b = exp(-length(s - ep) / .0035) * (1. - life) * (.6 + .4 * sin(t * 20. + fi));
    col += vec3(1., .55, .18) * b * 1.4;
  }
  return col;
}`,

  palacewindow: `
// distance inside a pointed (gothic) arch window: positive inside
float pwWin(vec2 q, float hw, float bottom, float spring) {
  float d = min(hw - abs(q.x), q.y - bottom);
  if (q.y > spring) d = min(q.y - bottom, min(2. * hw - length(q - vec2(hw, spring)), 2. * hw - length(q - vec2(-hw, spring))));
  return d;
}
vec3 pwOutside(vec2 v, float t) {
  vec3 col = mix(vec3(.12, .18, .34), vec3(.02, .04, .12), smoothstep(-.1, .45, v.y));
  vec2 moon = vec2(.09, .24);
  float md = length(v - moon);
  col += vec3(.6, .7, .9) * exp(-md * 9.) * .5 + vec3(1., .98, .9) * smoothstep(.035, .03, md);
  vec2 cell = floor(v * 140.);
  col += step(.988, hash21(cell)) * smoothstep(.0, .2, v.y) * .8 * (.6 + .4 * sin(t * 2. + hash21(cell) * 40.));
  // snowy hills, far to near, lit by the moon
  for (int i = 0; i < 3; i++) {
    float fi = float(i);
    float hh = -.05 - fi * .07 + .05 * sin(v.x * (2.5 + fi) + fi * 1.7) + .025 * noise(vec2(v.x * 5., fi));
    // pines standing on this hill, drawn first so the hill in front can hide their feet
    float k = 34. - fi * 7., id = floor(v.x * k), fx = fract(v.x * k) - .5;
    float base = hh - .004, top = base + .028 + fi * .016 + .01 * hash11(id * 3.1);
    float tw = .42 * (top - v.y) / (top - base) * (.75 + .25 * fract((top - v.y) * 140.));
    bool pine = hash11(id * 1.7 + fi) > .5 && v.y > base && v.y < top && abs(fx) < tw;
    if (pine) col = vec3(.02, .045, .07) + vec3(.05, .07, .1) * (1. - fi * .3);
    if (v.y < hh) {
      float shade = .55 + .45 * smoothstep(-.3, .3, cos(v.x * (2.5 + fi) + fi * 1.7));
      col = mix(vec3(.38, .45, .62), vec3(.82, .87, .98), shade) * (.65 + fi * .17);
      // a few warm cottage windows on the middle hill
      if (i == 1) {
        float cid = floor(v.x * 9.);
        vec2 lp = vec2((cid + .5) / 9., hh - .03);
        if (hash11(cid + 4.) > .55) col += vec3(1., .7, .3) * exp(-length(v - lp) / .004) * (.8 + .2 * sin(t * 3. + cid));
      }
    }
  }
  // falling snow in three depths
  float amount = .25 + .75 * uP1;
  for (int i = 0; i < 3; i++) {
    float fi = float(i);
    float sc = 14. + fi * 10.;
    vec2 q = v * sc + vec2(sin(t * .4 + fi) * .8, t * (1.2 - fi * .25));
    vec2 c = floor(q), f = fract(q) - .5;
    vec2 o = (hash22(c + fi * 5.) - .5) * .7;
    float r = (.07 - fi * .015);
    col += vec3(.95) * smoothstep(r, r * .3, length(f - o)) * step(hash21(c + fi), amount) * (.9 - fi * .2);
  }
  return col;
}
vec3 effect(vec2 uv, vec2 p, float t) {
  float aspect = uRes.x / uRes.y;
  vec2 s = vec2((uv.x - .5) * aspect, uv.y - .5);
  float hw = .2, bottom = -.33, spring = .02;
  float dIn = pwWin(s, hw, bottom, spring);
  float candle = .85 + .1 * noise(vec2(t * 6., 2.)) + .05 * noise(vec2(t * 15., 5.));
  vec3 col;
  if (dIn > 0.) {
    col = pwOutside(s, t);
    // leaded glass: thin diamond lattice and frost near the frame
    vec2 g = s * 22.;
    float lat = min(abs(fract(g.x + g.y) - .5), abs(fract(g.x - g.y) - .5));
    col *= .82 + .18 * smoothstep(.0, .06, lat);
    col = mix(col, vec3(.85, .9, 1.), smoothstep(.05, .0, dIn) * (.3 + .5 * fbm(s * 40.)));
    // tracery: mullion, transom and a round oculus
    float bar = min(abs(s.x), abs(s.y - spring));
    if (s.y > spring + .1) bar = abs(length(s - vec2(0., spring + .19)) - .07);
    if (bar < .007) col = vec3(.18, .15, .13) * (.6 + .4 * candle);
  } else {
    // stone wall: ashlar blocks, lit warm by a candle from below-left and cool by the moon near the window
    vec2 b = s * vec2(8., 16.);
    b.x += mod(floor(b.y), 2.) * .5;
    vec2 fb = fract(b);
    float mortar = smoothstep(.0, .05, min(min(fb.x, 1. - fb.x) * .5, min(fb.y, 1. - fb.y)));
    vec3 stone = vec3(.36, .29, .23) * (.75 + .3 * noise(floor(b) * 3.1) + .15 * fbm(s * 30.));
    col = stone * (.35 + .65 * mortar);
    float warm = exp(-length(s - vec2(-.75, -.5)) * 1.6) * candle;
    float cool = exp(-max(-dIn, 0.) * 9.);
    col *= vec3(1., .6, .35) * warm * 1.4 + vec3(.25, .32, .5) * cool * .6 + .06;
    // carved stone frame around the opening
    if (dIn > -.035) col = vec3(.42, .38, .34) * (.45 + .55 * smoothstep(-.035, -.012, dIn)) * (vec3(.5, .55, .7) * .9 + .25 * candle);
    // windowsill
    if (abs(s.x) < hw + .07 && s.y < bottom && s.y > bottom - .035) col = vec3(.5, .46, .42) * (.55 + .45 * smoothstep(bottom - .035, bottom, s.y)) * (.6 + .3 * candle);
  }
  // velvet curtains, drawn open (P2), with soft folds
  float open = hw + .06 + uP2 * .25;
  float edge = open + .07 * smoothstep(.2, -.25, s.y) * (1. - smoothstep(-.25, -.45, s.y)) * 0. + .05 * sin(s.y * 4.);
  if (abs(s.x) > edge && s.y < .47) {
    float fold = .5 + .5 * sin(abs(s.x) * 70. + sin(s.y * 5.) * 2.5);
    vec3 velvet = vec3(.34, .03, .06) * (.35 + .9 * fold) + vec3(.5, .1, .1) * pow(fold, 18.) * .4;
    float shade = .5 + .5 * smoothstep(edge, edge + .2, abs(s.x));
    col = velvet * (.4 + .8 * candle * exp(-length(s - vec2(-.75, -.5)) * .9)) * shade;
  }
  // curtain rod
  if (s.y > .47 && s.y < .49) col = vec3(.55, .42, .2) * (.5 + .5 * smoothstep(.47, .485, s.y));
  return col * (1. - .5 * pow(length(uv - .5) * 1.25, 2.5));
}`,

  sunsetocean: `
vec3 effect(vec2 uv, vec2 p, float t) {
  float aspect = uRes.x / uRes.y;
  vec2 s = vec2((uv.x - .5) * aspect, uv.y);
  float hor = .42;
  vec2 sun = vec2(.0, hor + .03 + uP1 * .3);
  vec3 col;
  if (s.y >= hor) {
    col = mix(uC2, uC1, pow(smoothstep(hor, 1., s.y), .55));
    float d = length(s - sun);
    col += uC3 * (exp(-d * 5.) * .45 + exp(-d * 18.) * .35);
    col = mix(col, uC3 * 1.1 + .1, smoothstep(.075, .068, d));
    // long thin clouds, lit from below near the sun
    float c = fbm(vec2(s.x * 1.2 + t * .008, s.y * 16.));
    c = smoothstep(.55, .85, c) * smoothstep(hor + .04, hor + .18, s.y) * (1. - smoothstep(.75, .95, s.y));
    col = mix(col, mix(uC1 * .7, uC3 * 1.1, exp(-abs(s.x - sun.x) * 2.)), c * .7);
    // birds
    for (int i = 0; i < 3; i++) {
      float fi = float(i);
      vec2 bp = vec2(fract(t * .015 + fi * .37) * 2.6 - 1.3, .72 + .06 * fi + .02 * sin(t * .5 + fi)) * vec2(aspect * .5, 1.);
      vec2 q = (s - bp) / (.018 - fi * .003);
      float flap = sin(t * 5. + fi * 2.) * .35;
      float wing = abs(q.x) * (.35 + flap) - q.x * q.x * .25;
      if (abs(q.x) < 1. && abs(q.y - wing) < .09) col *= .15;
    }
  } else {
    float depth = hor - s.y;
    float z = .03 / (depth + .003);
    float swell = .4 + uP2;
    float w = noise(vec2(s.x * z * 2.5, z * .7 + t * .35)) * .6 + noise(vec2(s.x * z * 7. - t * .25, z * 2.2 + t * .8)) * .4;
    // the sea mirrors the sky: warm near the horizon, deeper colour close to us
    vec3 sea = mix(uC2 * .75, uC1 * .55 + vec3(0., .02, .05), smoothstep(0., .3, depth));
    sea *= .6 + .7 * w * swell;
    float width = .04 + depth * .9;
    float glit = exp(-abs(s.x - sun.x) / width * 1.4) * pow(clamp(w + (noise(vec2(s.x * 50., s.y * 180. + t * 2.)) - .5) * .6, 0., 1.), 3.) * 2.2;
    col = sea + uC3 * glit * (1.2 - uP1 * .5);
    col += vec3(.9) * smoothstep(.82, .95, w) * smoothstep(.05, .3, depth) * .15 * swell; // foam on crests
  }
  return col;
}`,

  foggyforest: `
float ffPine(vec2 s, float k, float base, float hmax, float seed) {
  float id = floor(s.x * k), fx = fract(s.x * k) - .5;
  fx += (hash11(id + seed * 3.) - .5) * .3;
  float top = base + hmax * (.45 + .55 * hash11(id + seed));
  float w = .5 * (top - s.y) / (top - base + .001) * (.7 + .3 * fract((top - s.y) / hmax * 7.));
  float trunk = step(abs(fx), .04) * step(s.y, base + .02);
  return max(step(base, s.y) * step(s.y, top) * step(abs(fx), w), trunk);
}
vec3 effect(vec2 uv, vec2 p, float t) {
  float aspect = uRes.x / uRes.y;
  vec2 s = vec2((uv.x - .5) * aspect, uv.y);
  vec2 sun = vec2(-aspect * .32, .95);
  vec3 sky = mix(uC2, uC1, smoothstep(.2, 1., s.y));
  sky += uC3 * exp(-length(s - sun) * 3.) * .6;
  vec3 col = sky;
  vec3 fogC = mix(uC1, uC2, .5) * 1.02;
  float fogAmt = .4 + .6 * uP1;
  for (int i = 0; i < 5; i++) {
    float fi = float(i);
    float base = .42 - fi * .085;
    float k = 9. - fi * 1.4;
    float hm = .22 + fi * .07;
    float tree = ffPine(s + vec2(fi * 3.7, 0.), k, base, hm, fi);
    if (s.y < base) tree = 1.;
    vec3 tc = mix(vec3(.05, .09, .07), vec3(.02, .035, .03), fi / 4.);
    float haze = mix(.82, .12, fi / 4.) * fogAmt + (1. - fogAmt) * .1;
    if (tree > 0.) col = mix(tc, fogC, haze);
    // drifting fog band in front of each layer
    float band = fbm(vec2(s.x * 1.3 + t * .02 * (fi + 1.) + fi * 5., s.y * 5. - fi));
    float fz = smoothstep(.35, .85, band) * exp(-abs(s.y - base + .02) * 9.) * fogAmt;
    col = mix(col, fogC, fz * .7);
  }
  // light shafts from the sun through the trees
  vec2 d = s - sun;
  float a = atan(d.y, d.x);
  float rays = smoothstep(.45, .9, noise(vec2(a * 18., t * .05))) * smoothstep(1.6, .2, length(d));
  col += uC3 * rays * uP2 * .35;
  // motes of dust in the light
  vec2 g = s * 30. + vec2(t * .2, -t * .1);
  vec2 c = floor(g), f = fract(g) - .5;
  col += uC3 * smoothstep(.06, .0, length(f - (hash22(c) - .5) * .7)) * step(.93, hash21(c)) * rays * 1.5;
  return col;
}`,

  cloudsea: `
// Peaks: sharpened ridged noise. Shading uses the broad slope (no high-frequency stripes) plus
// diagonal 2D gullies and a ragged snow line, so faces read as rock and snow, not columns.
float mtProfile(float x, float seed, float freq, int oct) {
  float h = 0., a = 1., f = freq, n = 0.;
  for (int i = 0; i < 6; i++) {
    if (i >= oct) break;
    h += a * pow(1. - abs(noise(vec2(x * f, seed + float(i) * 7.3)) * 2. - 1.), 2.);
    n += a; a *= .45; f *= 2.2;
  }
  return h / n;
}
vec3 mtShade(vec2 s, float h, float slope, float sunSide, vec3 rockShadow, vec3 rockLit, vec3 snowShadow, vec3 snowLit) {
  float depth = h - s.y;
  float gully = fbm(vec2(s.x * 14. + depth * 9. * sign(slope), depth * 22.));
  float lit = clamp(smoothstep(-.8, .8, slope * sunSide) + (gully - .5) * .9, 0., 1.);
  float snow = smoothstep(.16, .06, depth + (gully - .5) * .12) + smoothstep(.62, .7, gully) * .5;
  snow = clamp(snow, 0., 1.);
  return mix(mix(rockShadow, rockLit, lit), mix(snowShadow, snowLit, lit), snow);
}

// a range in the back and one big summit on the left, both rising out of the clouds
float csFar(float x) { return .3 + .3 * mtProfile(x + 5., 3., .8, 5); }
float csBig(float x) {
  float base = pow(max(0., 1. - abs(x + .4) / .95), 1.6);
  return .22 + .55 * base + .1 * (mtProfile(x * .9 - .6, 9., 1.4, 5) - .5) * (.3 + base);
}
vec3 effect(vec2 uv, vec2 p, float t) {
  float aspect = uRes.x / uRes.y;
  vec2 s = vec2((uv.x - .5) * aspect, uv.y);
  vec2 sun = vec2(aspect * .28, .5);
  vec3 col = mix(uC2, uC1, pow(smoothstep(.35, 1., s.y), .7));
  float d = length(s - sun);
  col += uC3 * (exp(-d * 4.) * .5 + exp(-d * 16.) * .4) + uC3 * smoothstep(.05, .044, d);
  bool belowClouds = s.y < .27;  // fully hidden by the cloud sea: skip the peaks
  float h1 = belowClouds ? 0. : csFar(s.x);
  if (!belowClouds && s.y < h1) {
    float slope = (csFar(s.x + .02) - csFar(s.x - .02)) / .04;
    col = mix(mtShade(s, h1, slope, -1., vec3(.18, .2, .34), vec3(.6, .42, .36), vec3(.48, .55, .78), uC3 * 1.05), uC2 * .9, .4);
  }
  float h2 = belowClouds ? 0. : csBig(s.x);
  if (!belowClouds && s.y < h2) {
    float slope = (csBig(s.x + .02) - csBig(s.x - .02)) / .04;
    col = mtShade(s, h2, slope, -1., vec3(.12, .14, .26), vec3(.55, .36, .28), vec3(.42, .5, .74), mix(uC3, vec3(1.), .25));
  }
  // the sea of clouds, rolling slowly (nothing to do high in the sky)
  if (belowClouds) col = vec3(.4, .45, .62);
  float top = .36 + .035 * fbm(vec2(s.x * 2.5 + t * .02, t * .01));
  float c = s.y > .48 ? 0. : fbm(vec2(s.x * 3. + t * .025, s.y * 9. - t * .01));
  float edge = smoothstep(top + .03, top - .04, s.y + (c - .5) * .08 * (1. + uP1));
  vec3 cloud = mix(vec3(.4, .45, .62), mix(uC3, vec3(1.), .4), smoothstep(.25, .75, c) * smoothstep(top - .25, top, s.y));
  cloud += uC3 * exp(-abs(s.x - sun.x) * 1.5) * smoothstep(top - .1, top, s.y) * .25;
  col = mix(col, cloud, edge);
  // shafts of light from the sun
  vec2 dd = s - sun;
  float rays = smoothstep(.5, .95, noise(vec2(atan(dd.y, dd.x) * 14., t * .04))) * smoothstep(1.5, .1, length(dd));
  col += uC3 * rays * uP2 * .3;
  return col;
}`,

  testbars: `
vec3 effect(vec2 uv, vec2 p, float t) {
  vec3 bars[8] = vec3[8](vec3(1.), vec3(1., 1., 0.), vec3(0., 1., 1.), vec3(0., 1., 0.), vec3(1., 0., 1.), vec3(1., 0., 0.), vec3(0., 0., 1.), vec3(0.));
  if (uv.y < 0.25) return vec3(floor(uv.x * 16.) / 15.);
  int i = int(clamp(floor(uv.x * 8.), 0., 7.));
  return bars[i] * 0.75 / max(uIntensity, 0.01);
}`,
};

export function effectFragmentSource(id) {
  const body = EFFECT_GLSL[id] || EFFECT_GLSL.none;
  return withFeedback(COMMON, body) + body + MAIN;
}

const PHOTO_HELPERS = `
float hash21(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
vec2 hash22(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * vec3(.1031, .1030, .0973)); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.xx + p3.yz) * p3.zy); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3. - 2. * f);
  return mix(mix(hash21(i), hash21(i + vec2(1, 0)), u.x), mix(hash21(i + vec2(0, 1)), hash21(i + vec2(1, 1)), u.x), u.y);
}
float fbm(vec2 p) {
  float v = 0., a = .5;
  mat2 m = mat2(1.6, 1.2, -1.2, 1.6);
  for (int i = 0; i < 5; i++) { v += a * noise(p); p = m * p; a *= .5; }
  return v;
}
`;

// One-off "stylise" pass. Output keeps the source texture's orientation (row 0 = top of the
// photo) because it samples and writes at the same vUv, so the photo pass reads both alike.
export const ART_FS = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uSrc;
uniform vec2 uSize;     // target size in pixels
uniform int uStyle;     // 1 oil, 2 watercolour, 3 sketch, 4 pointillism
uniform float uAmount;  // 0..1
uniform int uMaxR;      // Kuwahara brush radius cap in pixels (lower for video)
${PHOTO_HELPERS}
vec3 src(vec2 uv) { return texture(uSrc, clamp(uv, 0., 1.)).rgb; }
float lum(vec2 uv) { return dot(src(uv), vec3(0.299, 0.587, 0.114)); }
float sobel(vec2 uv, float d) {
  vec2 t = d / uSize;
  float tl = lum(uv + vec2(-t.x, t.y)), tc = lum(uv + vec2(0., t.y)), tr = lum(uv + t);
  float ml = lum(uv - vec2(t.x, 0.)), mr = lum(uv + vec2(t.x, 0.));
  float bl = lum(uv - t), bc = lum(uv - vec2(0., t.y)), br = lum(uv + vec2(t.x, -t.y));
  float gx = -tl - 2. * ml - bl + tr + 2. * mr + br;
  float gy = -bl - 2. * bc - br + tl + 2. * tc + tr;
  return length(vec2(gx, gy));
}
// Fixed 9x9 taps (81) whose spacing grows with the radius: a large brush costs the same
// as a small one, so a slow TV GPU can't time out on a big photo.
vec3 kuwahara(vec2 uv, float r) {
  vec2 tx = (r / 4.) / uSize;
  vec3 m0 = vec3(0.), m1 = vec3(0.), m2 = vec3(0.), m3 = vec3(0.);
  vec3 s0 = vec3(0.), s1 = vec3(0.), s2 = vec3(0.), s3 = vec3(0.);
  for (int j = -4; j <= 4; j++) {
    for (int i = -4; i <= 4; i++) {
      vec3 c = src(uv + vec2(float(i), float(j)) * tx);
      vec3 c2 = c * c;
      if (i <= 0 && j <= 0) { m0 += c; s0 += c2; }
      if (i >= 0 && j <= 0) { m1 += c; s1 += c2; }
      if (i <= 0 && j >= 0) { m2 += c; s2 += c2; }
      if (i >= 0 && j >= 0) { m3 += c; s3 += c2; }
    }
  }
  const float n = 25.;
  m0 /= n; m1 /= n; m2 /= n; m3 /= n;
  float v0 = dot(abs(s0 / n - m0 * m0), vec3(1.)), v1 = dot(abs(s1 / n - m1 * m1), vec3(1.));
  float v2 = dot(abs(s2 / n - m2 * m2), vec3(1.)), v3 = dot(abs(s3 / n - m3 * m3), vec3(1.));
  vec3 best = m0; float bv = v0;
  if (v1 < bv) { best = m1; bv = v1; }
  if (v2 < bv) { best = m2; bv = v2; }
  if (v3 < bv) { best = m3; }
  return best;
}
void main() {
  float k = clamp(uAmount, 0., 1.);
  float sc = uSize.y / 800.;
  vec2 p = vUv * uSize;
  vec3 c = src(vUv);
  if (uStyle == 1) {
    float r = min(float(uMaxR), 2. + k * 6. * max(sc, 0.5));
    c = kuwahara(vUv, r);
    float l = dot(c, vec3(0.299, 0.587, 0.114));
    c = mix(vec3(l), c, 1.15 + 0.15 * k);
  } else if (uStyle == 2) {
    vec2 asp = vec2(uSize.x / uSize.y, 1.);
    vec2 warp = (vec2(fbm(vUv * asp * 6.), fbm(vUv * asp * 6. + 3.7)) - 0.5) * 0.012 * k;
    vec3 acc = vec3(0.);
    for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++)
      acc += src(vUv + warp + vec2(float(i), float(j)) * (1. + k * 3.) * sc / uSize);
    c = acc / 9.;
    c = mix(c, floor(c * 5. + 0.5) / 5., 0.35 * k);
    float e = sobel(vUv + warp, (1. + k * 2.) * max(sc, 0.5));
    c *= 1. - clamp(e * 2., 0., 1.) * 0.55 * k;
    c = mix(c, vec3(1.), 0.1 + 0.1 * k);
    c *= 0.92 + 0.08 * fbm(p / (40. * sc));
    c *= 0.95 + 0.05 * noise(p / (3. * sc));
  } else if (uStyle == 3) {
    float l = 0.;
    for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) l += lum(vUv + vec2(float(i), float(j)) * sc / uSize);
    l /= 9.;
    float sp = (6. + (1. - k) * 3.) * max(sc, 0.5);
    float w = 1.1 * max(sc, 0.5);
    float h1 = 1. - smoothstep(w * 0.5, w * 0.5 + 1., abs(fract((p.x + p.y) / (sp * 1.4)) - 0.5) * sp * 1.4);
    float h2 = 1. - smoothstep(w * 0.5, w * 0.5 + 1., abs(fract((p.x - p.y) / (sp * 1.4)) - 0.5) * sp * 1.4);
    float h3 = 1. - smoothstep(w * 0.5, w * 0.5 + 1., abs(fract(p.y / sp) - 0.5) * sp);
    float hatch = max(h1 * (1. - smoothstep(0.5, 0.72, l)), max(h2 * (1. - smoothstep(0.3, 0.48, l)), h3 * (1. - smoothstep(0.12, 0.26, l))));
    float e = smoothstep(0.08, 0.35, sobel(vUv, 1.5 * max(sc, 0.5)));
    float ink = clamp(max(e, hatch * 0.85), 0., 1.) * (0.75 + 0.25 * noise(p * 0.5));
    vec3 paper = vec3(0.96, 0.95, 0.92) * (0.95 + 0.05 * fbm(p / (30. * sc)));
    c = mix(paper, vec3(0.22, 0.22, 0.26), ink * (0.6 + 0.4 * k));
  } else if (uStyle == 4) {
    float cell = (5. + k * 9.) * max(sc, 0.4);
    vec3 col = vec3(0.95, 0.93, 0.88);
    for (int layer = 0; layer < 2; layer++) {
      vec2 off = vec2(float(layer) * cell * 0.5);
      vec2 id = floor((p + off) / cell);
      for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
        vec2 cid = id + vec2(float(i), float(j));
        vec2 ctr = (cid + 0.5 + (hash22(cid + float(layer) * 17.) - 0.5) * 0.7) * cell - off;
        vec3 cc = src(ctr / uSize);
        float cl = dot(cc, vec3(0.299, 0.587, 0.114));
        cc = clamp(mix(vec3(cl), cc, 1.45), 0., 1.);
        float r = cell * (0.42 + 0.12 * hash21(cid + 3.));
        float a = smoothstep(r, r - 1.2, length(p - ctr));
        col = mix(col, cc, a * 0.9);
      }
    }
    c = col;
  }
  o = vec4(clamp(c, 0., 1.), 1.);
}`;

// Photo / video pass: fit, frame, mat, canvas texture and the "painting itself" reveal.
// Frame and mat widths are fractions of the surface's shorter side, using the surface's true
// aspect (uAspect), not the render target's, so the frame is equally thick on every side.
export const MEDIA_FS = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTex, uTex2;     // current photo, next photo (gallery)
uniform vec2 uTexSize, uTexSize2;
uniform vec3 uKB1, uKB2;           // Ken Burns per photo: zoom, pan x, pan y
uniform float uMix, uSeed;         // gallery transition 0..1, per-slide pattern seed
uniform int uTrans;                // 0 crossfade, 1 brush strokes
uniform float uAspect, uFit, uIntensity, uHue, uFrameW, uMatW, uPaint, uWeave;
uniform int uFrame; // 0 none, 1 wood, 2 gold, 3 gallery, 4 canvas, 5 polaroid
uniform vec3 uFrameColor, uMatColor;
${PHOTO_HELPERS}
vec3 hueShift(vec3 c, float h) {
  const vec3 k = vec3(0.57735);
  float ca = cos(h * 6.28318531);
  return c * ca + cross(k, c) * sin(h * 6.28318531) + k * dot(k, c) * (1. - ca);
}
const vec2 LIGHT = vec2(-0.7071, 0.7071); // from the top-left
vec3 photoAt(sampler2D tex, vec2 texSize, vec3 kb, vec2 puv, vec2 area) {
  float ra = area.x / max(area.y, 1e-5);
  float ta = texSize.x / max(texSize.y, 1.);
  vec2 s = vec2(1.);
  if (uFit < 0.5) s = ra > ta ? vec2(1., ta / ra) : vec2(ra / ta, 1.);
  else if (uFit < 1.5) s = ra > ta ? vec2(ra / ta, 1.) : vec2(1., ta / ra);
  vec2 uv = (puv - 0.5) * s + 0.5;
  if (uv.x < 0. || uv.x > 1. || uv.y < 0. || uv.y > 1.) return vec3(-1.); // letterbox
  // Ken Burns inside the photo's own box: zoom >= 1 and a bounded pan keep it within 0..1,
  // so it never uncovers the letterbox.
  uv = (uv - 0.5) / max(kb.x, 1.) + 0.5 + kb.yz;
  return texture(tex, vec2(uv.x, 1. - uv.y)).rgb;
}

// Brush-stroke reveal: strokes follow a smooth direction field (no per-cell blocks); large
// regions are blocked in first, and the order is spread over 0..1 so it fills in evenly.
float revealMask(vec2 puv, vec2 area, float progress, float seed) {
  vec2 sp = puv * vec2(area.x / area.y, 1.) + seed * vec2(3.7, 1.3);
  float a = fbm(sp * 1.3 + 7.1) * 6.2831;
  vec2 r = mat2(cos(a), sin(a), -sin(a), cos(a)) * sp;
  float stroke = noise(r * vec2(22., 4.)) * 0.6 + noise(r * vec2(45., 8.)) * 0.4;
  float order = smoothstep(0.26, 0.74, 0.6 * fbm(sp * 1.8 + 3.1) + 0.4 * stroke);
  return smoothstep(order - 0.04, order + 0.04, progress * 1.1 - 0.05);
}

// Current photo, blended into the next one during a gallery transition.
vec3 photoBlend(vec2 puv, vec2 area, vec3 bar) {
  vec3 a = photoAt(uTex, uTexSize, uKB1, puv, area);
  if (a.x < 0.) a = bar;
  if (uMix <= 0.) return a;
  vec3 b = photoAt(uTex2, uTexSize2, uKB2, puv, area);
  if (b.x < 0.) b = bar;
  float m = uTrans == 1 ? revealMask(puv, area, uMix, uSeed) : uMix;
  return mix(a, b, m);
}
float mirror1(float x) { return x < 0. ? -x : (x > 1. ? 2. - x : x); }

vec3 frameColor(float along, float across, vec2 dir, float seed) {
  float lit = dot(-dir, LIGHT);
  vec3 c = uFrameColor;
  if (uFrame == 1) { // wood: grain runs along each side, rounded profile, inner lip
    float g = fbm(vec2(along * 3., across * 2. + seed * 7.));
    float grain = 0.5 + 0.5 * sin((across * 9. + g * 5. + along * 0.4) * 6.2831);
    float fine = noise(vec2(along * 120., across * 6. + seed * 3.));
    c *= mix(0.7, 1.12, grain) * (0.92 + 0.12 * fine);
    c *= 0.85 + 0.45 * lit * cos(across * 3.14159);
    c += uFrameColor * 0.25 * smoothstep(0.84, 0.93, across) * (1. - smoothstep(0.93, 1., across));
    c *= smoothstep(0., 0.05, across) * 0.6 + 0.4;
  } else if (uFrame == 2) { // gold: three ridges, beading, specular
    float slope = cos(across * 9.42478);
    float l = lit * slope;
    vec3 base = c * (0.5 + 0.6 * (0.5 + 0.5 * l));
    float bead = 0.5 + 0.5 * sin(along * 95.);
    float beadMask = smoothstep(0.36, 0.4, across) * (1. - smoothstep(0.6, 0.64, across));
    base *= mix(1., 0.7 + 0.55 * bead, beadMask);
    base += vec3(1., 0.93, 0.7) * pow(max(l, 0.), 6.) * 0.8;
    base *= 0.94 + 0.08 * fbm(vec2(along, across) * 25. + seed);
    c = base * (smoothstep(0., 0.04, across) * 0.5 + 0.5);
  } else if (uFrame == 3) { // gallery: flat, slight sheen
    c *= 0.9 + 0.3 * lit * cos(across * 3.14159) + 0.08 * fbm(vec2(along * 8., across));
  } else if (uFrame == 5) { // polaroid paper
    c *= 0.96 + 0.04 * fbm(vec2(along, across) * 40. + seed);
    c *= 1. - 0.12 * smoothstep(0.82, 1., across);
  }
  return c;
}

void main() {
  vec2 size = uAspect >= 1. ? vec2(uAspect, 1.) : vec2(1., 1. / uAspect);
  vec2 q = vUv * size;
  // Fine textures (canvas threads, mat paper) fade out when they'd be under ~3 px, e.g. on a
  // small preview, instead of aliasing into moiré.
  float fine = 1. - smoothstep(0.08, 0.16, fwidth(q.x) * 380. / 6.2831);
  float fw = uFrame == 0 ? 0. : uFrameW;
  vec4 b = vec4(fw); // left, right, bottom, top
  if (uFrame == 5) b.z = fw * 3.2;
  float mw = (uFrame >= 1 && uFrame <= 3) ? uMatW : 0.;
  vec2 pmin = vec2(b.x + mw, b.z + mw);
  vec2 pmax = size - vec2(b.y + mw, b.w + mw);
  vec2 area = max(pmax - pmin, vec2(1e-4));
  vec2 puv = (q - pmin) / area;

  float rl = q.x / max(b.x, 1e-5), rr = (size.x - q.x) / max(b.y, 1e-5);
  float rb = q.y / max(b.z, 1e-5), rt = (size.y - q.y) / max(b.w, 1e-5);
  float rmin = min(min(rl, rr), min(rb, rt));
  bool inPhoto = q.x >= pmin.x && q.x <= pmax.x && q.y >= pmin.y && q.y <= pmax.y;
  vec3 col;

  if (fw > 0. && rmin < 1.) {
    float along; vec2 dir; float seed; float sideShade;
    if (rmin == rl)      { along = q.y; dir = vec2(1., 0.);  seed = 1.; sideShade = 0.62; }
    else if (rmin == rr) { along = q.y; dir = vec2(-1., 0.); seed = 2.; sideShade = 0.42; }
    else if (rmin == rb) { along = q.x; dir = vec2(0., 1.);  seed = 3.; sideShade = 0.38; }
    else                 { along = q.x; dir = vec2(0., -1.); seed = 4.; sideShade = 0.75; }
    if (uFrame == 4) { // stretched canvas: the photo wraps around the sides
      vec3 c = photoBlend(vec2(mirror1(puv.x), mirror1(puv.y)), area, vec3(0.));
      col = c * sideShade * mix(0.75, 1., rmin) * (1. - 0.5 * smoothstep(0.9, 1., rmin));
    } else {
      col = frameColor(along, rmin, dir, seed);
    }
  } else if (!inPhoto) { // mat (passe-partout) with a bevelled inner cut
    col = uMatColor * (0.97 + 0.03 * noise(q * 300.) * fine);
    float dIn = max(max(pmin.x - q.x, q.x - pmax.x), max(pmin.y - q.y, q.y - pmax.y));
    float bevel = 0.006;
    if (dIn < bevel) {
      vec2 n = (pmin.x - q.x) == dIn ? vec2(1., 0.) : (q.x - pmax.x) == dIn ? vec2(-1., 0.) : (pmin.y - q.y) == dIn ? vec2(0., 1.) : vec2(0., -1.);
      col = vec3(0.97) * (0.88 + 0.2 * dot(-n, LIGHT));
    }
    float dOut = min(min(q.x - b.x, size.x - b.y - q.x), min(q.y - b.z, size.y - b.w - q.y));
    col *= 1. - 0.25 * exp(-max(dOut, 0.) / 0.012) * (fw > 0. ? 1. : 0.);
  } else {
    // letterbox bars take the mat colour inside a frame
    vec3 c = photoBlend(puv, area, (fw > 0. || mw > 0.) ? uMatColor : vec3(0.));
    if (fw > 0. && mw <= 0. && uFrame != 4) {
      float dTop = (pmax.y - q.y), dLeft = (q.x - pmin.x);
      c *= (1. - 0.3 * exp(-dTop / 0.012)) * (1. - 0.22 * exp(-dLeft / 0.012));
    }
    if (uPaint >= 0.) c = mix(vec3(0.93, 0.91, 0.86), c, revealMask(puv, area, uPaint, 0.));
    col = c;
  }
  // Canvas threads only on the painted surface (and the wrapped sides of a stretched canvas),
  // never on the mat or a wooden / gold frame.
  bool woven = inPhoto || (uFrame == 4 && fw > 0. && rmin < 1.);
  if (uWeave > 0. && woven) col *= 1. - uWeave * fine * 0.1 * (0.5 + 0.5 * sin(q.x * 380.) * sin(q.y * 380.));
  outColor = vec4(max(hueShift(col, uHue) * uIntensity, 0.), 1.);
}`;

// ---------- user-written effects ----------
const COMMON_OFFSET = COMMON.split('\n').length - 1; // lines before the user's first line

export function customFragmentSource(glsl) {
  return withFeedback(COMMON, glsl) + String(glsl) + '\n' + MAIN;
}

/**
 * Convert a WebGL shader info log into errors relative to the user's code.
 * Errors that fall after the user's last line are in our main(): usually a missing
 * effect() function or unbalanced braces.
 */
export function parseShaderErrors(log, glsl) {
  const userLines = String(glsl).split('\n').length;
  const out = [];
  for (const raw of String(log || '').split('\n')) {
    const m = raw.match(/ERROR:\s*\d+:(\d+):\s*(.*)$/);
    if (!m) continue;
    const line = Number(m[1]) - COMMON_OFFSET;
    if (line >= 1 && line <= userLines) out.push({ line, message: m[2].trim() });
    else out.push({ line: null, message: `${m[2].trim()} — ¿falta la función effect() o hay llaves sin cerrar? / missing effect() or unbalanced braces?` });
  }
  if (!out.length && log) out.push({ line: null, message: String(log).trim().slice(0, 300) });
  return out;
}

/** Small stable hash used to cache compiled custom programs. */
export function hashString(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}
