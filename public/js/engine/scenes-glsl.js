// Scenery effects: realistic landscapes rendered procedurally (no photos).
// Each scene splits its work in two:
//   sceneStatic(uv, p) - the expensive part that never moves (ray-marched terrain, walls,
//                        trees). The renderer draws it once, in strips over several frames.
//   effect(uv, p, t)   - what moves every frame (water, clouds, fire, snow, light shafts),
//                        reading the still part back with staticLayer(uv).
// The still layer is stored tone-mapped (0..1); its alpha channel tells the moving pass what
// each pixel is (sky, terrain, water...), documented per scene.

// Shared toolkit, pasted into each scene (every effect compiles on its own).
const KIT = `
const mat2 lpM2 = mat2(.8, -.6, .6, .8);
// value noise with analytic derivatives (x: value, yz: gradient)
vec3 noiseD(vec2 x) {
  vec2 i = floor(x), f = fract(x);
  vec2 u = f * f * f * (f * (f * 6. - 15.) + 10.);
  vec2 du = 30. * f * f * (f * (f - 2.) + 1.);
  float a = hash21(i), b = hash21(i + vec2(1., 0.)), c = hash21(i + vec2(0., 1.)), d = hash21(i + vec2(1., 1.));
  return vec3(a + (b - a) * u.x + (c - a) * u.y + (a - b - c + d) * u.x * u.y,
              du * (vec2(b - a, c - a) + (a - b - c + d) * u.yx));
}
// "eroded" fbm: octaves are damped where the slope is steep, so valleys stay smooth and ridges sharp
float erodedFbm(vec2 p, int oct) {
  float a = 0., b = 1.;
  vec2 d = vec2(0.);
  for (int i = 0; i < 11; i++) {
    if (i >= oct) break;
    vec3 n = noiseD(p);
    d += n.yz;
    a += b * n.x / (1. + dot(d, d));
    b *= .5;
    p = lpM2 * p * 2.;
  }
  return a;
}
vec3 aces(vec3 x) { return clamp((x * (2.51 * x + .03)) / (x * (2.43 * x + .59) + .14), 0., 1.); }
vec3 sunColorOf(vec3 sun) { return mix(vec3(1.5, .55, .22), vec3(1.6, 1.5, 1.35), smoothstep(.0, .45, sun.y)); }
// physically flavoured sky: deep zenith, warm horizon at low sun, Mie glow around the sun
vec3 skyColor(vec3 rd, vec3 sun) {
  float sy = clamp(sun.y, -.1, 1.);
  float h = max(rd.y, 0.);
  vec3 zen = mix(vec3(.06, .1, .26), vec3(.16, .36, .78), smoothstep(-.05, .4, sy));
  vec3 hor = mix(vec3(1., .52, .3), vec3(.66, .78, .92), smoothstep(.03, .45, sy));
  vec3 col = mix(hor, zen, pow(h, .42));
  float mu = max(dot(rd, sun), 0.);
  col += sunColorOf(sun) * (pow(mu, 5.) * .22 + pow(mu, 60.) * .45) * (1. - h * .6);
  return col * (smoothstep(-.2, .06, sy) * .85 + .15);
}
// a sheet of clouds at height H seen in perspective, lit from the sun side
vec4 cloudSheet(vec3 ro, vec3 rd, vec3 sun, float t, float cover, float H) {
  if (rd.y <= .004) return vec4(0.);
  float d = (H - ro.y) / rd.y;
  vec2 p = (ro.xz + rd.xz * d) * .0016 + vec2(t * .006, t * .002);
  float n = fbm(p);
  float dens = smoothstep(1. - cover, 1.25 - cover, n);
  float n2 = fbm(p + normalize(sun.xz + 1e-4) * .025);
  float lit = clamp(.55 + (n - n2) * 7., 0., 1.);
  vec3 sc = sunColorOf(sun);
  vec3 shade = mix(vec3(.18, .2, .28), vec3(.42, .45, .55), smoothstep(-.05, .4, sun.y));
  vec3 col = mix(shade, sc * .95, lit);
  col += sc * pow(max(dot(rd, sun), 0.), 10.) * .8 * (1. - dens * .6);   // silver lining
  return vec4(col, dens * exp(-d * .00012));
}
`;

export const SCENE_GLSL = {
  // ---------------------------------------------------------------------------------------
  // Lake in a mountain valley. Still layer alpha: 1 terrain, 0 sky, .66 water mirroring
  // terrain, .33 water mirroring sky.
  mountainlake: KIT + `
vec3 mlSun() { return normalize(vec3(-.75, mix(.03, .5, uP1), .62)); }
float mlH(vec2 x, int oct) {
  float m = erodedFbm(x * .009 + vec2(2.3, 7.1), oct);
  float side = smoothstep(40., 150., abs(x.x - 25. * sin(x.y * .008)));
  float far = smoothstep(180., 420., x.y);
  float peak = exp(-(pow(x.x + 80., 2.) + pow(x.y - 650., 2.)) / 30000.);
  return m * 95. * max(side, far) + peak * 210. * (.55 + .5 * m) - 9.;
}
void mlRay(vec2 uv, out vec3 ro, out vec3 rd) {
  vec2 q = (uv - .5) * vec2(uRes.x / uRes.y, 1.);
  ro = vec3(0., 2.4, 0.);
  rd = normalize(vec3(q.x, q.y + .07, 1.25));
}
float mlMarch(vec3 ro, vec3 rd, float tmax) {
  float t = .5;
  for (int i = 0; i < 180; i++) {
    vec3 p = ro + rd * t;
    float h = p.y - mlH(p.xz, 6);
    if (h < .0015 * t) return t;
    t += max(.45 * h, .01 + t * .001);
    if (t > tmax) break;
  }
  return -1.;
}
vec3 mlNormal(vec3 p, float t) {
  float e = .02 + .0015 * t;
  return normalize(vec3(mlH(p.xz - vec2(e, 0.), 9) - mlH(p.xz + vec2(e, 0.), 9), 2. * e,
                        mlH(p.xz - vec2(0., e), 9) - mlH(p.xz + vec2(0., e), 9)));
}
float mlShadow(vec3 p, vec3 l) {
  float res = 1., t = 1.;
  for (int i = 0; i < 48; i++) {
    vec3 q = p + l * t;
    float h = q.y - mlH(q.xz, 5);
    res = min(res, 10. * h / t);
    if (res < .01 || t > 600.) break;
    t += clamp(h, 1., 25.);
  }
  return clamp(res, 0., 1.);
}
vec3 mlShade(vec3 p, vec3 n, vec3 rd, float t, vec3 sun) {
  float snowLine = 34. + 14. * (noise(p.xz * .04) - .5);
  float snow = smoothstep(snowLine - 5., snowLine + 6., p.y + n.y * 8.) * smoothstep(.5, .75, n.y);
  float forest = (1. - smoothstep(10., 22., p.y + (noise(p.xz * .08) - .5) * 10.)) * smoothstep(.62, .8, n.y) * step(-8.5, p.y);
  vec3 rock = mix(vec3(.15, .14, .13), vec3(.32, .29, .26), noise(p.xz * .06 + p.y * .05) * .7 + noise(p.xz * .5) * .3);
  vec3 alb = mix(rock, vec3(.03, .065, .04) * (.55 + .7 * noise(p.xz * 1.7)), forest);
  alb = mix(alb, vec3(.88, .91, .96), snow);
  alb = mix(alb, vec3(.2, .19, .16), (1. - smoothstep(-9., -7.5, p.y)) * (1. - snow)); // wet shore
  float dif = max(dot(n, sun), 0.);
  if (dif > 0.) dif *= mlShadow(p + n * .4, sun);
  vec3 sc = sunColorOf(sun);
  vec3 lin = dif * sc * 1.5 + (.3 + .3 * n.y) * vec3(.3, .42, .65) * .7
           + max(dot(n, normalize(vec3(-sun.x, 0., -sun.z))), 0.) * .1 * sc;
  vec3 col = alb * lin;
  col += snow * sc * pow(max(dot(reflect(rd, n), sun), 0.), 24.) * .25 * dif;
  float fog = 1. - exp(-t * .0011);
  vec3 fogC = skyColor(normalize(vec3(rd.x, max(rd.y, .03), rd.z)), sun) * .9;
  return mix(col, fogC, fog);
}
vec4 sceneStatic(vec2 uv, vec2 p) {
  vec3 ro, rd;
  mlRay(uv, ro, rd);
  vec3 sun = mlSun();
  float tw = rd.y < 0. ? -ro.y / rd.y : 1e9;
  float tt = mlMarch(ro, rd, min(tw, 1800.));
  if (tt > 0.) { vec3 q = ro + rd * tt; return vec4(aces(mlShade(q, mlNormal(q, tt), rd, tt, sun)), 1.); }
  if (rd.y >= 0.) return vec4(aces(skyColor(rd, sun)), 0.);
  vec3 wp = ro + rd * tw;
  vec3 rr = reflect(rd, vec3(0., 1., 0.));
  float tr = mlMarch(wp + rr * .2, rr, 1800.);
  if (tr > 0.) { vec3 q = wp + rr * tr; return vec4(aces(mlShade(q, mlNormal(q, tr + tw), rr, tr + tw, sun)), .66); }
  return vec4(aces(skyColor(rr, sun)), .33);
}
vec3 effect(vec2 uv, vec2 p, float t) {
  vec4 st = staticLayer(uv);
  vec3 ro, rd;
  mlRay(uv, ro, rd);
  vec3 sun = mlSun();
  float cover = .2 + .6 * uP2;
  if (st.a > .9) return st.rgb;
  if (st.a < .1) {
    vec4 c = cloudSheet(ro, rd, sun, t, cover, 1400.);
    return mix(st.rgb, aces(c.rgb), c.a);
  }
  // the lake: wind ripples bend the mirrored picture; Fresnel decides mirror vs dark water
  float tw = -ro.y / rd.y;
  vec3 wp = ro + rd * tw;
  float fade = exp(-tw * .025);
  vec2 q = wp.xz * .45;
  vec2 g = noiseD(q + vec2(t * .18, t * .07)).yz + .5 * noiseD(q * 2.3 - vec2(t * .22, -t * .1)).yz
         + .25 * noiseD(q * 5.3 + t * .35).yz;
  vec3 n = normalize(vec3(-g.x * .05 * fade, 1., -g.y * .05 * fade));
  vec2 off = vec2(n.x, n.z) * vec2(.05, .2) * (1. + .5 * fade);
  vec4 r = staticLayer(uv + off);
  if (r.a > .9 || r.a < .1) r = st;
  vec3 rr = reflect(rd, n);
  vec3 refl = r.rgb;
  if (r.a < .5) { vec4 c = cloudSheet(wp, vec3(rr.x, abs(rr.y), rr.z), sun, t, cover, 1400.); refl = mix(refl, aces(c.rgb), c.a); }
  float fres = .02 + .98 * pow(1. - max(dot(n, -rd), 0.), 5.);
  vec3 deep = vec3(.012, .035, .04);
  vec3 col = mix(deep, refl * .92, clamp(fres + .25, 0., 1.));
  col += aces(sunColorOf(sun) * pow(max(dot(rr, sun), 0.), 700.) * 25.) * .8;
  return col;
}`,

  // ---------------------------------------------------------------------------------------
  // Above a sea of clouds at dawn. Still layer alpha: 0 sky, else .05 + .9 * (height / 320).
  cloudsea: KIT + `
vec3 csSun() { return normalize(vec3(.62, mix(.0, .2, uP1) + .02, .78)); }
float csH(vec2 x, int oct) {
  float m = erodedFbm(x * .0035 + vec2(5.2, 1.3), oct);
  float peak = exp(-(pow(x.x + 150., 2.) + pow(x.y - 620., 2.)) / 30000.);
  float range = smoothstep(500., 1100., x.y);
  return 15. + m * 140. * (range * .85 + .15) + peak * 230. * (.75 + .4 * m);
}
void csRay(vec2 uv, out vec3 ro, out vec3 rd) {
  vec2 q = (uv - .5) * vec2(uRes.x / uRes.y, 1.);
  ro = vec3(0., 100., 0.);
  rd = normalize(vec3(q.x, q.y + .03, 1.3));
}
float csMarch(vec3 ro, vec3 rd) {
  float t = 1.;
  for (int i = 0; i < 170; i++) {
    vec3 p = ro + rd * t;
    float h = p.y - csH(p.xz, 6);
    if (h < .0015 * t) return t;
    t += max(.45 * h, .02 + t * .001);
    if (t > 4000. || p.y > 420.) break;
  }
  return -1.;
}
vec3 csNormal(vec3 p, float t) {
  float e = .05 + .0015 * t;
  return normalize(vec3(csH(p.xz - vec2(e, 0.), 9) - csH(p.xz + vec2(e, 0.), 9), 2. * e,
                        csH(p.xz - vec2(0., e), 9) - csH(p.xz + vec2(0., e), 9)));
}
float csShadow(vec3 p, vec3 l) {
  float res = 1., t = 2.;
  for (int i = 0; i < 40; i++) {
    vec3 q = p + l * t;
    float h = q.y - csH(q.xz, 5);
    res = min(res, 10. * h / t);
    if (res < .01 || t > 600.) break;
    t += clamp(h, 2., 40.);
  }
  return clamp(res, 0., 1.);
}
vec4 sceneStatic(vec2 uv, vec2 p) {
  vec3 ro, rd;
  csRay(uv, ro, rd);
  vec3 sun = csSun();
  float t = csMarch(ro, rd);
  if (t < 0.) return vec4(aces(skyColor(rd, sun)), 0.);
  vec3 q = ro + rd * t, n = csNormal(q, t);
  float snow = smoothstep(.45, .7, n.y + (noise(q.xz * .05) - .5) * .4) * smoothstep(60., 110., q.y);
  vec3 alb = mix(mix(vec3(.13, .12, .12), vec3(.27, .24, .22), noise(vec2(q.y * .5, q.x * .02))), vec3(.9, .92, .97), snow);
  float dif = max(dot(n, sun), 0.);
  if (dif > 0.) dif *= csShadow(q + n * .5, sun);
  vec3 sc = sunColorOf(sun);
  vec3 col = alb * (dif * sc * 1.7 + (.35 + .3 * n.y) * vec3(.32, .38, .62) * .7);
  col += snow * sc * pow(max(dot(reflect(rd, n), sun), 0.), 20.) * .3 * dif;
  col = mix(col, skyColor(normalize(vec3(rd.x, max(rd.y, .02), rd.z)), sun) * .9, 1. - exp(-t * .0007));
  return vec4(aces(col), .05 + .9 * clamp(q.y / 320., 0., 1.));
}
vec3 effect(vec2 uv, vec2 p, float t) {
  vec4 st = staticLayer(uv);
  vec3 ro, rd;
  csRay(uv, ro, rd);
  vec3 sun = csSun();
  vec3 sc = sunColorOf(sun);
  vec3 col = st.rgb;
  if (rd.y < 0.) {
    // the cloud sea: a rolling surface at ~70 m, lit low from the sun, glowing toward it
    float top = 70.;
    float d = (top - ro.y) / rd.y;
    vec3 cp = ro + rd * d;
    vec2 cq = cp.xz * .006 + vec2(t * .01, t * .004);
    float b = fbm(cq);
    float bx = fbm(cq + vec2(.04, 0.)), bz = fbm(cq + vec2(0., .04));
    vec3 n = normalize(vec3((b - bx) * 9., 1., (b - bz) * 9.));
    float lit = clamp(dot(n, normalize(sun + vec3(0., .25, 0.))), 0., 1.);
    vec3 cloud = mix(vec3(.28, .3, .45), sc * 1.05, pow(lit, 1.5)) * (.8 + .4 * b);
    cloud += sc * pow(max(dot(rd, sun), 0.), 6.) * .7;                   // light through the haze
    cloud = mix(cloud, skyColor(vec3(rd.x, .02, rd.z), sun), 1. - exp(-d * .0011));
    float cover = 1.;
    if (st.a > .02) {
      float hy = (st.a - .05) / .9 * 320.;
      cover = smoothstep(top + 14. * b - 6., top + 14. * b - 22., hy);   // peaks rise out of it
    }
    col = mix(col, aces(cloud), cover);
  }
  // crepuscular rays: march toward the sun's position on screen over the sky mask
  vec2 sq = sun.xy / sun.z * 1.3 - vec2(0., .03);
  vec2 sunUv = vec2(sq.x / (uRes.x / uRes.y) + .5, sq.y + .5);
  vec2 dir = (sunUv - uv) / 14.;
  float acc = 0., w = 1.;
  vec2 s = uv;
  for (int i = 0; i < 14; i++) {
    s += dir;
    acc += (staticLayer(s).a < .02 ? 1. : 0.) * w;
    w *= .9;
  }
  acc *= 1.4;
  float flick = .8 + .2 * noise(vec2(atan(uv.y - sunUv.y, uv.x - sunUv.x) * 20., t * .2));
  col += aces(sc * .35) * acc / 12. * uP2 * flick * smoothstep(1.2, .0, length((uv - sunUv) * vec2(uRes.x / uRes.y, 1.)));
  return col;
}`,

  // ---------------------------------------------------------------------------------------
  // Open sea at sunset. Everything moves, so there is no still layer.
  sunsetocean: KIT + `
vec3 soSun() { return normalize(vec3(0., mix(-.005, .2, uP1) + .015, 1.)); }
vec2 soWaves(vec2 p, float t, float fade) {
  vec2 g = vec2(0.);
  float amp = .22 * (.4 + uP2), k = .16;
  vec2 dir = normalize(vec2(.25, 1.));
  for (int i = 0; i < 7; i++) {
    float ph = dot(dir, p) * k + t * sqrt(9.8 * k) + float(i) * 1.9;   // deep-water dispersion
    g += dir * k * amp * cos(ph) * (i > 2 ? fade : 1.);
    dir = lpRot(1.3 + float(i) * .7) * dir;
    amp *= .6;
    k *= 1.75;
  }
  return g + noiseD(p * 1.7 + vec2(t * .5, t * .2)).yz * .05 * fade;
}
vec3 effect(vec2 uv, vec2 p, float t) {
  vec2 q = (uv - .5) * vec2(uRes.x / uRes.y, 1.);
  vec3 ro = vec3(0., 3.5, 0.);
  vec3 rd = normalize(vec3(q.x, q.y + .03, 1.4));
  vec3 sun = soSun();
  vec3 sc = sunColorOf(sun);
  vec3 col;
  if (rd.y > 0.) {
    col = skyColor(rd, sun);
    col += sc * 6. * smoothstep(.99988, .99994, dot(rd, sun));             // the sun's disc
    vec4 c = cloudSheet(ro, rd, sun, t, .5, 1100.);
    col = mix(col, c.rgb, c.a);
    col = mix(col, skyColor(vec3(rd.x, .0, rd.z), sun), exp(-rd.y * 60.) * .6); // horizon haze
  } else {
    float tw = -ro.y / rd.y;
    vec3 wp = ro + rd * tw;
    float fade = exp(-tw * .012);
    vec2 g = soWaves(wp.xz, t, fade);
    vec3 n = normalize(vec3(-g.x, 1., -g.y));
    n = normalize(mix(vec3(0., 1., 0.), n, .35 + .65 * fade));
    vec3 rr = reflect(rd, n);
    rr.y = abs(rr.y);
    float fres = .02 + .98 * pow(1. - max(dot(n, -rd), 0.), 5.);
    vec3 refl = skyColor(rr, sun);
    vec4 c = cloudSheet(wp, rr, sun, t, .5, 1100.);
    refl = mix(refl, c.rgb, c.a * .8);
    vec3 water = vec3(.006, .03, .045) + vec3(.02, .07, .06) * pow(max(dot(rd, sun), 0.), 3.) * max(g.y * 4., 0.);
    col = mix(water, refl, fres);
    col += sc * pow(max(dot(rr, sun), 0.), 900.) * 120. * fade + sc * pow(max(dot(rr, sun), 0.), 90.) * .9;
    col = mix(col, skyColor(vec3(rd.x, .0, rd.z), sun), exp(-tw * .0012) < .02 ? 1. : 1. - exp(-tw * .0012));
  }
  // a few gulls far away
  for (int i = 0; i < 3; i++) {
    float fi = float(i);
    vec2 bp = vec2(fract(t * .012 + fi * .37) * 2.8 - 1.4, .12 + .05 * fi + .01 * sin(t * .4 + fi));
    vec2 b = (q - bp) / (.012 - fi * .002);
    float wing = abs(b.x) * (.35 + sin(t * 5. + fi * 2.) * .3) - b.x * b.x * .25;
    if (abs(b.x) < 1. && abs(b.y - wing) < .1) col *= .25;
  }
  return aces(col);
}`,

  // ---------------------------------------------------------------------------------------
  // A campfire at night in a clearing. Still layer alpha: 0 sky, else how much of the pixel's
  // light comes from the fire (so it flickers with it).
  campfire: KIT + `
const vec2 CF_FIRE = vec2(0., .2);
vec3 cfFireLight(vec2 s) {
  float d = length((s - CF_FIRE) * vec2(1., 2.2));
  return vec3(1., .5, .2) * 1.6 / (1. + d * d * 28.);
}
float cfTree(vec2 s, float k, float base, float hmax, float seed) {
  float id = floor(s.x * k), fx = fract(s.x * k) - .5;
  float top = base + hmax * (.45 + .55 * hash11(id + seed));
  float y = (s.y - base) / (top - base);
  float tiers = fbm(vec2(s.y * 55. / hmax, id * 3.1 + seed));
  float w = .5 * (1. - y) * (.55 + .6 * tiers);
  return step(0., y) * step(y, 1.) * step(abs(fx + (tiers - .5) * .08), w) + step(abs(fx), .035) * step(y, .15) * step(0., y);
}
vec4 sceneStatic(vec2 uv, vec2 p) {
  float aspect = uRes.x / uRes.y;
  vec2 s = vec2((uv.x - .5) * aspect, uv.y);
  // night sky: gradient, airglow, stars of different colours and the Milky Way with dust lanes
  vec3 col = mix(vec3(.012, .02, .045), vec3(.003, .006, .018), smoothstep(.3, 1., uv.y));
  col += vec3(.04, .05, .03) * exp(-(uv.y - .33) * 9.);
  vec2 mw = lpRot(.5) * (s - vec2(.2, .7));
  float band = exp(-mw.y * mw.y * 18.);
  float dust = fbm(mw * vec2(5., 12.)) ;
  col += vec3(.16, .15, .19) * band * smoothstep(.3, .8, fbm(mw * vec2(3., 6.) + 4.)) * (1. - .8 * smoothstep(.45, .7, dust));
  for (int i = 0; i < 2; i++) {
    float sc = i == 0 ? 120. : 260.;
    vec2 cell = floor(s * sc), f = fract(s * sc) - .5;
    float h = hash21(cell + float(i) * 17.);
    float th = i == 0 ? .985 : .96 - band * .08;
    vec3 tint = mix(vec3(1., .8, .6), vec3(.7, .8, 1.), hash21(cell + 3.));
    col += tint * step(th, h) * smoothstep(.22, 0., length(f - (hash22(cell) - .5) * .5)) * (i == 0 ? 1.1 : .45);
  }
  float a = 0.;
  // forest edge: two depths of conifers, the near trunks catching firelight
  float hill = .33 + .04 * noise(vec2(s.x * 1.2, 4.));
  if (cfTree(s + vec2(.13, 0.), 22., hill - .01, .14, 0.) > 0. || s.y < hill) { col = vec3(.004, .007, .01); a = .0; }
  if (cfTree(s + vec2(.41, 0.), 9., hill - .06, .3, 7.) > 0.) {
    col = vec3(.012, .01, .008) + vec3(.06, .03, .015) * cfFireLight(s) * 3.;
    a = .6;
  }
  // ground: dirt, pebbles and dry grass, lit by the fire with a bumpy normal
  float ground = .27 + .012 * sin(s.x * 2.3);
  if (s.y < ground) {
    vec2 g = s * vec2(1., 3.2);
    float peb = smoothstep(.2, .14, length(fract(g * 22.) - .5 - (hash22(floor(g * 22.)) - .5) * .5)) * step(.8, hash21(floor(g * 22.)));
    vec3 alb = mix(vec3(.11, .085, .06), vec3(.2, .17, .13), fbm(g * 30.));
    alb = mix(alb, vec3(.26, .24, .22), peb);
    alb = mix(alb, vec3(.16, .14, .07), smoothstep(.55, .75, fbm(g * 9. + 3.)) * smoothstep(.15, .26, s.y));
    vec3 n = normalize(vec3((fbm(g * 40. + vec2(.01, 0.)) - fbm(g * 40.)) * 30., 1., 0.));
    vec3 l = normalize(vec3(CF_FIRE - s, .3).xzy);
    col = alb * (cfFireLight(s) * (.4 + .6 * max(dot(n, l), 0.)) + vec3(.01, .012, .02));
    a = 1.;
  }
  // stones ringing the fire
  for (int i = 0; i < 9; i++) {
    float fi = float(i), an = fi / 9. * TAU;
    vec2 c = CF_FIRE + vec2(cos(an) * .21, sin(an) * .04 - .012);
    vec2 d = (s - c) * vec2(1., 1.7);
    float r = .03 + .01 * hash11(fi);
    if (length(d) < r && sin(an) < .4) {
      float lit = clamp(dot(normalize(vec3(d / r, .5)), normalize(vec3(CF_FIRE - c, .3))), 0., 1.);
      col = mix(vec3(.12, .11, .1), vec3(.2, .19, .18), fbm(d * 60.)) * (cfFireLight(s) * (.3 + 1.2 * lit) + .01);
      a = 1.;
    }
  }
  return vec4(clamp(col, 0., 1.), a);
}
vec3 cfBlackbody(float h) {
  return vec3(1.6, .55, .1) * h + vec3(.0, .9, .45) * h * h + vec3(.0, .0, 1.4) * pow(h, 5.);
}
vec3 effect(vec2 uv, vec2 p, float t) {
  float aspect = uRes.x / uRes.y;
  vec2 s = vec2((uv.x - .5) * aspect, uv.y);
  float flick = .82 + .12 * noise(vec2(t * 6., 1.)) + .08 * noise(vec2(t * 15., 3.)) + .2 * bass();
  float size = .7 + .6 * uP1;
  // heat shimmer above the flames bends the background
  vec2 hq = (s - CF_FIRE) / size;
  vec2 wuv = uv;
  if (abs(hq.x) < .3 && hq.y > .2 && hq.y < 1.) wuv.x += (noise(vec2(s.x * 40., s.y * 30. - t * 6.)) - .5) * .004 * smoothstep(1., .3, hq.y);
  vec4 st = staticLayer(wuv);
  vec3 col = st.rgb * mix(1., flick, st.a);
  // logs: charred bark with embers glowing in the cracks
  for (int i = 0; i < 3; i++) {
    float ang = i == 0 ? .3 : i == 1 ? -.3 : 1.45;
    vec2 q = lpRot(ang) * (s - CF_FIRE - vec2(0., i == 2 ? .02 : .006));
    float len = i == 2 ? .05 : .14;
    float d = length(max(abs(q) - vec2(len, .012), 0.)) - .012;
    if (d < 0.) {
      float bark = fbm(vec2(q.x * 90., q.y * 300.));
      float crack = smoothstep(.62, .7, fbm(vec2(q.x * 40. + 3., q.y * 120.))) * smoothstep(.06, .0, abs(q.x) - len * .4);
      float pulse = .6 + .4 * noise(vec2(q.x * 30., t * 2.));
      col = vec3(.05, .035, .025) * (.5 + bark) * (1. + cfFireLight(s) * 2. * smoothstep(-.012, .012, q.y));
      col += aces(vec3(2.2, .55, .08) * crack * pulse * flick);
    }
  }
  // the flames: domain-warped turbulence rising, coloured by temperature
  if (abs(hq.x) < .3 && hq.y > -.06 && hq.y < .9) {
    float height = .42 * (.9 + .25 * bass());
    float y = hq.y / height;
    float n1 = fbm(vec2(hq.x * 9., hq.y * 3.5 - t * 2.6));
    float n2 = noise(vec2(hq.x * 22. + n1 * 3., hq.y * 9. - t * 5.5));
    float x = hq.x + (n1 - .5) * .1 * y;                                 // the flame sways
    float shape = 1. - length(vec2(x * (7.5 + 9. * y), (y - .15) * 1.05));
    float body = shape - (n1 * .75 + n2 * .35 - .45) * (.25 + 1.1 * y);
    float heat = clamp(body * 2.4, 0., 1.) * smoothstep(-.1, .02, hq.y);
    vec3 fire = cfBlackbody(pow(heat, 1.5)) * 1.5 * flick;
    col = 1. - (1. - col) * (1. - aces(fire));
    // smoke drifting above, faintly lit from below
    float sm = fbm(vec2(hq.x * 3. - t * .1, hq.y * 2. - t * .6)) * smoothstep(.45, .8, y) * smoothstep(1.6, .9, y) * smoothstep(.3, .05, abs(hq.x));
    col = mix(col, vec3(.08, .07, .065) + vec3(.1, .04, .01) * (1. - y * .5), sm * .25);
  }
  // glow and sparks: short streaks rising on the heat, cooling as they go
  col += aces(vec3(1., .45, .15) * .35 * flick * exp(-length((s - CF_FIRE - vec2(0., .1)) * vec2(1., 1.4)) * 4.));
  if (abs(s.x) < .4 && s.y > CF_FIRE.y && s.y < .95) {
    float sparks = 8. + 30. * uP2;
    for (int i = 0; i < 38; i++) {
      float fi = float(i);
      if (fi >= sparks) break;
      float h = hash11(fi * 3.7);
      float life = fract(t * (.25 + .3 * h) + h * 9.);
      vec2 pos = CF_FIRE + vec2((h - .5) * .1 + sin(t * 1.7 + fi) * .06 * life, .05 + life * (.4 + .35 * hash11(fi)));
      vec2 vel = vec2(cos(t * 1.7 + fi) * .1 * life, .35);
      vec2 a = s - pos, b = -vel * .025;
      float u = clamp(dot(a, b) / dot(b, b), 0., 1.);
      float d = length(a - b * u);
      float heat = (1. - life);
      col += aces(cfBlackbody(heat) * 3.) * smoothstep(.0028, .0, d) * heat;
    }
  }
  return col;
}`,

  // ---------------------------------------------------------------------------------------
  // A pointed window in a candle-lit stone hall, looking out on snowy hills under the moon.
  // Still layer alpha: 0 night sky outside, .3 snowy land outside, .6-1 interior (the share of
  // its light that comes from the candle).
  palacewindow: KIT + `
float pwWin(vec2 q, float hw, float bottom, float spring) {
  float d = min(hw - abs(q.x), q.y - bottom);
  if (q.y > spring) d = min(q.y - bottom, min(2. * hw - length(q - vec2(hw, spring)), 2. * hw - length(q - vec2(-hw, spring))));
  return d;
}
float pwHills(vec2 x, int oct) { return erodedFbm(x * .0035 + vec2(1.7, 4.2), oct) * 70. - 30. + x.y * .03; }
vec4 pwOutside(vec2 s) {
  vec3 moon = normalize(vec3(.07, .2, 1.));
  vec3 rd = normalize(vec3(s.x, s.y + .08, 1.5));
  vec3 ro = vec3(0., 30., 0.);
  float t = 2.;
  bool hit = false;
  for (int i = 0; i < 120; i++) {
    vec3 q = ro + rd * t;
    float h = q.y - pwHills(q.xz, 4);
    if (h < .002 * t) { hit = true; break; }
    t += max(.5 * h, .02 + t * .002);
    if (t > 1500.) break;
  }
  if (!hit) {
    vec3 col = mix(vec3(.03, .05, .11), vec3(.006, .01, .03), smoothstep(-.05, .5, rd.y));
    float md = dot(rd, moon);
    col += vec3(.5, .6, .8) * (pow(max(md, 0.), 40.) * .35 + pow(max(md, 0.), 4.) * .06) + vec3(1.2, 1.15, 1.05) * smoothstep(.99988, .99994, md) * (.85 + .15 * fbm(rd.xy * 300.));
    vec2 c = floor(rd.xy / rd.z * 160.);
    col += step(.987, hash21(c)) * .6 * smoothstep(0., .2, rd.y);
    return vec4(col, 0.);
  }
  vec3 q = ro + rd * t;
  float e = .03 + .002 * t;
  vec3 n = normalize(vec3(pwHills(q.xz - vec2(e, 0.), 6) - pwHills(q.xz + vec2(e, 0.), 6), 2. * e,
                          pwHills(q.xz - vec2(0., e), 6) - pwHills(q.xz + vec2(0., e), 6)));
  float pine = smoothstep(.55, .75, fbm(q.xz * .12)) * smoothstep(.75, .9, n.y) * step(q.y, 5.);
  vec3 alb = mix(vec3(.85, .88, .95), vec3(.02, .04, .05), pine);
  vec3 col = alb * (max(dot(n, moon), 0.) * vec3(.42, .5, .7) * 1.8 + (.5 + .5 * n.y) * vec3(.09, .12, .22));
  // a few cottage windows far away
  vec2 cell = floor(q.xz * .08);
  if (hash21(cell) > .965 && q.y < 6.) col += vec3(1., .6, .25) * smoothstep(.6, .0, length(fract(q.xz * .08) - .5) * 8.);
  col = mix(col, vec3(.05, .07, .14), 1. - exp(-t * .0018));
  return vec4(col, .3);
}
vec4 sceneStatic(vec2 uv, vec2 p) {
  float aspect = uRes.x / uRes.y;
  vec2 s = vec2((uv.x - .5) * aspect, uv.y - .5);
  float hw = .2, bottom = -.33, spring = .02;
  vec3 candle = vec3(-.85, -.42, .5);
  float dIn = pwWin(s, hw, bottom, spring);
  float dOut = pwWin(s, hw + .07, bottom - .03, spring);
  vec3 col;
  float a = 1.;
  if (dIn > 0.) {
    // leaded glass: each diamond pane bends the view a little
    vec2 g = s * 22.;
    vec2 pane = floor(vec2(g.x + g.y, g.x - g.y));
    vec4 o = pwOutside(s + (hash22(pane) - .5) * .004);
    col = o.rgb;
    a = o.a;
    float lat = min(abs(fract(g.x + g.y) - .5), abs(fract(g.x - g.y) - .5));
    col *= .75 + .25 * smoothstep(.0, .07, lat);
    col += vec3(.2, .22, .26) * smoothstep(.06, .0, dIn) * (.3 + .6 * fbm(s * 50.));   // frost
    float bar = min(abs(s.x), abs(s.y - spring));
    if (s.y > spring + .1) bar = abs(length(s - vec2(0., spring + .19)) - .07);
    if (bar < .007) { col = vec3(.09, .08, .07) * (1. - bar / .007 * .5); a = .8; }
  } else {
    // the wall: ashlar blocks with bevelled edges, lit by a candle and a little moonlight
    vec2 b = s * vec2(7., 14.);
    b.x += mod(floor(b.y), 2.) * .5;
    vec2 f = fract(b) - .5;
    vec2 bev = smoothstep(.42, .5, abs(f)) * sign(f);
    vec3 n = normalize(vec3(-bev.x * .8 + (fbm(s * 60.) - .5) * .5, -bev.y * .8 + (fbm(s * 60. + 7.) - .5) * .5, 1.));
    vec3 alb = vec3(.42, .36, .3) * (.7 + .35 * hash21(floor(b)) + .25 * fbm(s * 25.));
    alb *= .45 + .55 * (1. - smoothstep(.44, .5, max(abs(f.x), abs(f.y))));
    vec3 pos = vec3(s, 0.);
    float inWall = 1.;
    if (dOut > 0.) {
      // the deep stone reveal around the glass, splayed toward us
      float k = clamp(-dIn / .07, 0., 1.);
      n = normalize(vec3(-sign(s.x) * (1. - k) * step(s.y, spring + .2), s.y < bottom + .01 ? 1. : 0., .6));
      alb = vec3(.45, .41, .37) * (.8 + .3 * fbm(s * 40.));
      inWall = 0.;
    }
    vec3 l = candle - pos;
    float dist = length(l);
    vec3 cl = vec3(1., .58, .28) * 1.5 / (1. + dist * dist * 3.) * max(dot(n, l / dist), 0.);
    vec3 ml = vec3(.25, .33, .5) * .5 * exp(-max(-dIn, 0.) * 7.) * (inWall > 0. ? max(dot(n, vec3(0., 0., 1.)), 0.) : 1.);
    col = alb * (cl + ml + vec3(.015, .015, .02));
    a = .6 + .4 * clamp(dot(cl, vec3(1.)) / (dot(cl + ml, vec3(1.)) + .001), 0., 1.);
    // windowsill
    if (abs(s.x) < hw + .1 && s.y < bottom - .03 && s.y > bottom - .065) {
      col = vec3(.5, .46, .42) * (.6 + .4 * smoothstep(bottom - .065, bottom - .03, s.y)) * (cl * 1.2 + vec3(.2, .26, .4) * .6);
    }
  }
  // velvet curtains: soft folds with the bright rim velvet gets at grazing angles
  float open = hw + .09 + uP2 * .26;
  float edge = open + .03 * sin(s.y * 5.) + .05 * smoothstep(-.1, -.4, s.y);
  if (abs(s.x) > edge && s.y < .46) {
    float ph = abs(s.x) * 55. + sin(s.y * 4.) * 2.;
    vec3 n = normalize(vec3(cos(ph) * .8 * sign(s.x), 0., 1.));
    float facing = max(n.z, 0.);
    float sheen = pow(1. - facing, 2.5);
    vec3 l = normalize(candle - vec3(s, .1));
    float dif = max(dot(n, l), 0.);
    float dist = length(candle.xy - s);
    vec3 light = vec3(1., .6, .3) * 1.3 / (1. + dist * dist * 2.5);
    col = vec3(.3, .02, .04) * (dif * light + .05) + vec3(.8, .25, .25) * sheen * light * .5;
    col *= .55 + .45 * smoothstep(edge, edge + .05, abs(s.x));
    a = .95;
  }
  if (s.y > .46 && s.y < .485) { col = vec3(.5, .38, .18) * (.4 + .8 * smoothstep(.46, .475, s.y)) * .6; a = .9; }
  col *= 1. - .55 * pow(length(uv - .5) * 1.3, 2.4);
  return vec4(clamp(col, 0., 1.), a);
}
vec3 effect(vec2 uv, vec2 p, float t) {
  vec4 st = staticLayer(uv);
  float flick = .85 + .1 * noise(vec2(t * 5., 2.)) + .06 * noise(vec2(t * 13., 5.));
  vec3 col = st.rgb;
  if (st.a >= .6) col *= mix(1., flick, (st.a - .6) / .4);
  else {
    // snow falling outside, near flakes big and soft, far ones fine
    float aspect = uRes.x / uRes.y;
    vec2 s = vec2((uv.x - .5) * aspect, uv.y - .5);
    float amount = .2 + .8 * uP1;
    for (int i = 0; i < 4; i++) {
      float fi = float(i);
      float sc = 9. + fi * 9.;
      vec2 q = s * sc + vec2(sin(t * .3 + fi) * 1.2 + t * .2, t * (1.1 - fi * .18));
      vec2 c = floor(q), f = fract(q) - .5;
      vec2 o = (hash22(c + fi * 5.) - .5) * .7 + vec2(sin(t * 1.3 + hash21(c) * 6.) * .08, 0.);
      float r = .09 - fi * .017;
      float soft = i == 0 ? .2 : .55;
      col += vec3(.75, .8, .9) * smoothstep(r, r * soft, length(f - o)) * step(hash21(c + fi), amount) * (i == 0 ? .5 : .8 - fi * .12);
    }
  }
  return col;
}`,

  // ---------------------------------------------------------------------------------------
  // A conifer forest in morning fog. Still layer alpha: 0 sky / open light, else nearness of
  // the trees (.1 far .. 1 near), so drifting fog and light shafts sit between the rows.
  foggyforest: KIT + `
vec2 ffSun() { return vec2(-.42, .9); }
float ffFir(vec2 s, float k, float base, float hmax, float seed) {
  float id = floor(s.x * k), fx = fract(s.x * k) - .5;
  fx += (hash11(id + seed * 3.) - .5) * .35;
  float top = base + hmax * (.5 + .5 * hash11(id + seed));
  float y = (s.y - base) / (top - base);
  float br = fbm(vec2(s.y * 70. / hmax + id, id * 2.3 + seed));          // ragged branch tiers
  float droop = fract(y * (9. + 4. * hash11(id)));
  float w = .48 * pow(1. - y, .95) * (.55 + .55 * br) * (.75 + .25 * droop);
  float tree = step(0., y) * step(y, 1.) * step(abs(fx), w);
  float trunk = step(abs(fx), .03 + .02 * (1. - y)) * step(y, .3) * step(-1., y);
  return max(tree, trunk);
}
vec4 sceneStatic(vec2 uv, vec2 p) {
  float aspect = uRes.x / uRes.y;
  vec2 s = vec2((uv.x - .5) * aspect, uv.y);
  vec2 sun = ffSun() * vec2(aspect, 1.) * .5 + vec2(0., .45);
  vec3 sky = mix(vec3(.82, .8, .7), vec3(.55, .63, .68), smoothstep(.3, 1., s.y));
  sky += vec3(1., .9, .7) * (exp(-length(s - sun) * 5.) * .45 + smoothstep(.035, .03, length(s - sun)) * .3);
  vec3 col = sky;
  float a = 0.;
  vec3 fogC = vec3(.72, .74, .7);
  for (int i = 0; i < 6; i++) {
    float fi = float(i), k = fi / 5.;
    float base = .45 - fi * .075;
    float tree = ffFir(s + vec2(fi * 3.7, 0.), 11. - fi * 1.5, base - .02, .2 + fi * .085, fi);
    if (s.y < base) tree = 1.;
    if (tree > 0.) {
      vec3 tc = mix(vec3(.05, .08, .06), vec3(.015, .025, .02), k) * (.8 + .4 * fbm(s * 40. + fi));
      // backlit edges catch the light, the fog swallows the far rows
      tc += vec3(.25, .22, .15) * smoothstep(.5, .9, fbm(s * 120. + fi)) * (1. - k) * .25;
      col = mix(tc, fogC, mix(.85, .08, pow(k, .7)) * (.4 + .6 * uP1) + .05);
      a = .1 + .9 * k;
    }
  }
  return vec4(clamp(col, 0., 1.), a);
}
vec3 effect(vec2 uv, vec2 p, float t) {
  vec4 st = staticLayer(uv);
  vec3 col = st.rgb;
  float aspect = uRes.x / uRes.y;
  vec2 s = vec2((uv.x - .5) * aspect, uv.y);
  // drifting fog: thicker deep in the forest
  float far = st.a < .05 ? .2 : 1. - st.a;
  float fog = fbm(vec2(s.x * 1.4 + t * .025, s.y * 4.5 - t * .01)) * fbm(vec2(s.x * .6 - t * .015, s.y * 2.));
  col = mix(col, vec3(.78, .78, .72), smoothstep(.12, .45, fog) * (.15 + .5 * far) * uP1);
  // god rays: walk toward the sun over the open-sky mask, through the trees
  vec2 sunUv = ffSun() * .5 + vec2(.5, .45);
  vec2 dir = (sunUv - uv) / 16.;
  float acc = 0., w = 1.;
  vec2 q = uv;
  for (int i = 0; i < 16; i++) {
    q += dir + (hash21(uv * uRes + float(i)) - .5) * dir * .8;     // jitter hides the banding
    acc += (staticLayer(q).a < .05 ? 1. : 0.) * w;
    w *= .9;
  }
  acc *= 1.5;
  float shimmer = .75 + .25 * noise(vec2(atan(uv.y - sunUv.y, uv.x - sunUv.x) * 30., t * .15));
  vec3 rays = vec3(1., .92, .75) * acc / 14. * uP2 * shimmer * (.4 + .6 * far);
  col += rays * .3;
  // dust motes floating in the light
  vec2 g = s * 40. + vec2(t * .15, -t * .07);
  vec2 c = floor(g), f = fract(g) - .5;
  col += vec3(1., .95, .8) * smoothstep(.07, .0, length(f - (hash22(c) - .5) * .7)) * step(.94, hash21(c)) * acc / 14. * uP2 * .8;
  return col;
}`,
};
