import express from 'express';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import QRCode from 'qrcode';
import selfsigned from 'selfsigned';
import { Store, isValidId, isAllowedMedia, safeMediaName, mediaKind } from './store.js';
import { Hub } from './hub.js';
import { AccessVerifier, readCookie } from './access.js';
import { DisplayKeys } from './displaykeys.js';
import { PRESET_SCENES, sanitizeCustomEffect } from '../public/js/core/catalog.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const cfg = {
  name: process.env.SERVER_NAME || 'Life Projector',
  version: pkg.version,
  port: Number(process.env.PORT || 8080),
  httpsPort: Number(process.env.HTTPS_PORT ?? 8443),
  dataDir: path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data')),
  token: process.env.ACCESS_TOKEN || '',
  maxUploadBytes: Number(process.env.MAX_UPLOAD_MB || 1024) * 1024 * 1024,
  mdns: (process.env.MDNS || 'true').toLowerCase() !== 'false',
  // Cloudflare Access (see docs/cloudflare-tunnel.md). When both are set, every request must
  // carry a valid Access token, except screens using a display key under /screen.
  accessTeam: process.env.CF_ACCESS_TEAM_DOMAIN || '',
  accessAud: process.env.CF_ACCESS_AUD || '',
};

// Half-configured Access would leave /screen reachable with no protection: refuse to start.
if (!!cfg.accessTeam !== !!cfg.accessAud) {
  console.error('[access] Set BOTH CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD, or neither. Refusing to start.');
  process.exit(1);
}

const store = new Store(cfg.dataDir);
const hub = new Hub(store, cfg);
const access = cfg.accessTeam && cfg.accessAud ? new AccessVerifier({ teamDomain: cfg.accessTeam, aud: cfg.accessAud }) : null;
const displayKeys = new DisplayKeys({ dataDir: cfg.dataDir });
const DISPLAY_COOKIE = 'lp_display';
const app = express();
app.disable('x-powered-by');

/**
 * Who is calling?
 *  - 'user':    a person signed in through Cloudflare Access (or anyone, when Access isn't enforced: LAN mode)
 *  - 'display': a screen holding a display key (cookie set by /api/display-session)
 *  - 'none':    nobody we know; may only load the public app code and exchange a display key
 */
async function identify(req) {
  if (!access) return { role: 'user', email: null };
  const claims = await access.verify(AccessVerifier.tokenFrom(req));
  if (claims) return { role: 'user', email: claims.email || null };
  if (displayKeys.verify(readCookie(req.headers.cookie, DISPLAY_COOKIE))) return { role: 'display', email: null };
  return { role: 'none', email: null };
}

// Screens enter through /screen/… — the one path Cloudflare Access is told to let through —
// and the app serves it exactly like the root. What a caller may do is decided by identify(),
// never by the path.
// /screen exists ONLY while Access is enforced: if the Bypass rule for screen/* exists in
// Cloudflare but enforcement is off (variables unset), /screen must not become a public copy of
// the whole app, so it answers 404.
const SCREEN_PREFIX = '/screen';
const isScreenPath = (url) => url === SCREEN_PREFIX || url.startsWith(`${SCREEN_PREFIX}/`) || url.startsWith(`${SCREEN_PREFIX}?`);
function stripScreenPrefix(url) {
  if (!isScreenPath(url)) return url;
  const rest = url.slice(SCREEN_PREFIX.length);
  return rest.startsWith('/') ? rest : `/${rest}`;
}

// Logins are cookies now, so another website must not be able to use them: requests that change
// something, and WebSocket upgrades, must come from our own origin (a missing Origin = not a browser).
const publicHost = (() => { try { return process.env.PUBLIC_URL ? new URL(process.env.PUBLIC_URL).host : null; } catch { return null; } })();
function originAllowed(req) {
  if (!access) return true;
  const origin = req.headers.origin;
  if (!origin) return true;
  let host;
  try { host = new URL(origin).host; } catch { return false; }
  if ([req.headers.host, req.headers['x-forwarded-host'], publicHost].includes(host)) return true;
  console.warn(`[access] refused a request from Origin ${origin} (Host ${req.headers.host}). If that is your own hostname, set PUBLIC_URL=${origin}`);
  return false;
}

// ---------- helpers ----------
function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

function requireToken(req, res, next) {
  if (!cfg.token) return next();
  const t = req.get('x-access-token') || req.query.token;
  if (t === cfg.token) return next();
  res.status(401).json({ error: 'unauthorized' });
}

const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------- identity & static ----------
app.use((req, res, next) => {
  if (isScreenPath(req.url)) {
    if (!access) return res.status(404).json({ error: 'not found' });
    req.url = stripScreenPrefix(req.url);
  }
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'no-referrer');
  next();
});
app.use(asyncRoute(async (req, res, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !originAllowed(req)) return res.status(403).json({ error: 'origin not allowed' });
  req.who = await identify(req);
  next();
}));
const allow = (...roles) => (req, res, next) => (roles.includes(req.who.role) ? next() : res.status(401).json({ error: 'unauthorized' }));
app.use(express.static(path.join(ROOT, 'public'), {
  extensions: ['html'],
  setHeaders(res, file) {
    if (file.endsWith('.html') || file.endsWith('.js') || file.endsWith('.css')) res.set('Cache-Control', 'no-cache');
  },
}));
// Photos are private: only signed-in users and paired screens, and never cached by a CDN edge.
app.use('/media', allow('user', 'display'), express.static(store.paths.media, {
  acceptRanges: true,
  setHeaders(res) { res.set('Cache-Control', 'private, max-age=3600'); },
}));

// ---------- API ----------
app.get('/api/health', (req, res) => res.json({ ok: true }));

app.get('/api/info', (req, res) => {
  const base = { name: cfg.name, version: cfg.version, access: { enabled: !!access, role: req.who.role } };
  if (req.who.role !== 'user') return res.json(base);
  res.json({
    ...base,
    access: { ...base.access, email: req.who.email },
    needsToken: !!cfg.token, maxUploadMB: Math.floor(cfg.maxUploadBytes / 1048576),
    httpPort: cfg.port, httpsPort: cfg.httpsPort || null, addresses: lanAddresses(),
    publicUrl: process.env.PUBLIC_URL || null,
  });
});

// A screen trades its display key for a cookie, so <img>/<video>/WebSocket requests carry it.
app.post('/api/display-session', express.json({ limit: '4kb' }), (req, res) => {
  const key = String(req.body?.key || '');
  const payload = displayKeys.verify(key);
  if (!payload) return res.status(401).json({ error: 'invalid display key' });
  const secure = req.secure || req.get('x-forwarded-proto') === 'https';
  const maxAge = Math.max(0, Math.floor((payload.exp - Date.now()) / 1000));
  res.set('Set-Cookie', `${DISPLAY_COOKIE}=${encodeURIComponent(key)}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
  res.json({ ok: true, expires: payload.exp });
});

app.get('/api/qr', allow('user', 'display'), asyncRoute(async (req, res) => {
  const text = String(req.query.text || '').slice(0, 500);
  if (!text) return res.status(400).end();
  const svg = await QRCode.toString(text, { type: 'svg', margin: 1, color: { dark: '#ffffff', light: '#00000000' } });
  res.type('image/svg+xml').set('Cache-Control', 'public, max-age=3600').send(svg);
}));

app.use('/api', allow('user'), requireToken);

// Display keys (Cloudflare Access mode): minted by a signed-in user for a TV / Chromecast / projector.
app.post('/api/display-keys', (req, res) => res.json({ key: displayKeys.issue() }));
app.post('/api/display-keys/revoke', (req, res) => {
  if (!displayKeys.revokeAll()) return res.status(409).json({ error: 'LP_DISPLAY_SECRET is set; change it to revoke keys' });
  hub.disconnectDisplays();
  res.json({ ok: true });
});

app.get('/api/displays', (req, res) => res.json(hub.displayList()));
app.get('/api/displays/:id/state', (req, res) => {
  if (!isValidId(req.params.id)) return res.status(400).end();
  res.json(store.getDisplayState(req.params.id));
});

app.get('/api/scenes', asyncRoute(async (req, res) => {
  res.json({
    presets: PRESET_SCENES.map((s) => ({ id: s.id, name: s.name, builtIn: true, effect: s.surfaces[0]?.effect, particles: s.surfaces[0]?.particles?.mode })),
    user: await store.listScenes(),
  });
}));
app.get('/api/scenes/:id', (req, res) => {
  const preset = PRESET_SCENES.find((s) => s.id === req.params.id);
  const scene = preset || store.getScene(req.params.id);
  if (!scene) return res.status(404).json({ error: 'not found' });
  res.json(scene);
});
app.put('/api/scenes/:id', express.json({ limit: '4mb' }), (req, res) => {
  const { id } = req.params;
  if (!isValidId(id) || id.startsWith('preset-')) return res.status(400).json({ error: 'bad id' });
  const body = req.body || {};
  if (!Array.isArray(body.surfaces)) return res.status(400).json({ error: 'surfaces required' });
  const saved = store.saveScene(id, {
    name: String(body.name || 'Escena').slice(0, 80),
    surfaces: body.surfaces, masks: Array.isArray(body.masks) ? body.masks : [], audio: body.audio,
  });
  res.json(saved);
});
app.delete('/api/scenes/:id', asyncRoute(async (req, res) => {
  if (!isValidId(req.params.id)) return res.status(400).end();
  await store.deleteScene(req.params.id);
  res.json({ ok: true });
}));

// Custom effects library (user-written GLSL). The shader itself is also embedded in each
// surface that uses it, so displays never need to fetch this.
app.get('/api/effects', asyncRoute(async (req, res) => res.json(await store.listEffects())));
app.put('/api/effects/:id', express.json({ limit: '256kb' }), (req, res) => {
  const { id } = req.params;
  if (!isValidId(id)) return res.status(400).json({ error: 'bad id' });
  const fx = sanitizeCustomEffect({ ...(req.body || {}), id });
  if (!fx) return res.status(400).json({ error: 'invalid effect' });
  const thumb = typeof req.body?.thumb === 'string' && /^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(req.body.thumb) && req.body.thumb.length < 150000
    ? req.body.thumb : null;
  res.json(store.saveEffect(id, { ...fx, thumb }));
});
app.delete('/api/effects/:id', asyncRoute(async (req, res) => {
  if (!isValidId(req.params.id)) return res.status(400).end();
  await store.deleteEffect(req.params.id);
  res.json({ ok: true });
}));

app.get('/api/media', asyncRoute(async (req, res) => res.json(await store.listMedia())));
// Raw upload: body is the file, original name in X-Filename (avoids a multipart dependency).
app.post('/api/media', asyncRoute(async (req, res) => {
  const original = decodeURIComponent(req.get('x-filename') || '');
  if (!original || !isAllowedMedia(original)) return res.status(400).json({ error: 'unsupported file type' });
  const len = Number(req.get('content-length') || 0);
  if (len > cfg.maxUploadBytes) return res.status(413).json({ error: 'file too large' });
  const name = safeMediaName(original);
  const dest = store.mediaPath(name);
  let received = 0;
  req.on('data', (c) => {
    received += c.length;
    if (received > cfg.maxUploadBytes) req.destroy(new Error('too large'));
  });
  try {
    await pipeline(req, fs.createWriteStream(dest));
  } catch (e) {
    fs.rmSync(dest, { force: true });
    return res.status(413).json({ error: 'upload failed' });
  }
  res.json({ name, url: `/media/${encodeURIComponent(name)}`, type: mediaKind(name) });
}));
app.delete('/api/media/:name', asyncRoute(async (req, res) => {
  const p = store.mediaPath(req.params.name);
  if (!p) return res.status(400).end();
  fs.rmSync(p, { force: true });
  res.json({ ok: true });
}));

app.use((err, req, res, next) => {
  console.error('[http]', err);
  res.status(500).json({ error: 'internal error' });
});

// ---------- servers ----------
const wssHttp = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
hub.attach(wssHttp);

function bindUpgrade(server) {
  server.on('upgrade', (req, socket, head) => {
    if (isScreenPath(req.url) && !access) return socket.destroy();
    const url = stripScreenPrefix(req.url);
    if (!url.startsWith('/ws')) return socket.destroy();
    if (!originAllowed(req)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    // WebSocket upgrades bypass Express, so the same identity check runs here.
    identify(req).then((who) => {
      if (who.role === 'none') {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      wssHttp.handleUpgrade(req, socket, head, (ws) => {
        ws.authRole = who.role; // 'display' may only connect as a display
        wssHttp.emit('connection', ws, req);
      });
    }).catch(() => socket.destroy());
  });
}

async function loadCert() {
  const dir = path.join(cfg.dataDir, 'certs');
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  if (process.env.TLS_KEY && process.env.TLS_CERT) {
    return { key: fs.readFileSync(process.env.TLS_KEY), cert: fs.readFileSync(process.env.TLS_CERT) };
  }
  if (fs.existsSync(keyFile) && fs.existsSync(certFile)) {
    return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
  }
  fs.mkdirSync(dir, { recursive: true });
  const altNames = [{ type: 2, value: 'localhost' }, { type: 2, value: 'life-projector.local' }, { type: 7, ip: '127.0.0.1' }]
    .concat(lanAddresses().map((ip) => ({ type: 7, ip })));
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'life-projector.local' }], {
    keySize: 2048, algorithm: 'sha256',
    notAfterDate: new Date(Date.now() + 1000 * 60 * 60 * 24 * 3650),
    extensions: [{ name: 'subjectAltName', altNames }],
  });
  fs.writeFileSync(keyFile, pems.private, { mode: 0o600 });
  fs.writeFileSync(certFile, pems.cert);
  console.log('[https] generated self-signed certificate in', dir);
  return { key: pems.private, cert: pems.cert };
}

const httpServer = http.createServer(app);
bindUpgrade(httpServer);
httpServer.listen(cfg.port, () => {
  console.log(`\n  ✨ ${cfg.name} v${cfg.version}`);
  console.log(`  Controller: http://localhost:${cfg.port}/`);
  console.log(`  Display:    http://localhost:${cfg.port}/display`);
  for (const ip of lanAddresses()) console.log(`  LAN:        http://${ip}:${cfg.port}/`);
  if (cfg.token) console.log('  Access token required (ACCESS_TOKEN is set)');
  if (access) console.log(`  Cloudflare Access enforced (team ${cfg.accessTeam}); screens pair under ${SCREEN_PREFIX}/display`);
  console.log(`  Data dir:   ${cfg.dataDir}\n`);
});

if (cfg.httpsPort) {
  loadCert().then((tls) => {
    const httpsServer = https.createServer(tls, app);
    bindUpgrade(httpsServer);
    httpsServer.listen(cfg.httpsPort, () => console.log(`  HTTPS (mic, wake-lock, second screen): https://localhost:${cfg.httpsPort}/`));
  }).catch((e) => console.error('[https] disabled:', e.message));
}

let bonjour = null;
if (cfg.mdns) {
  import('bonjour-service').then(({ Bonjour }) => {
    bonjour = new Bonjour();
    bonjour.publish({ name: `${cfg.name} ${os.hostname()}`.slice(0, 60), type: 'lifeprojector', port: cfg.port, txt: { path: '/display', v: cfg.version } });
    bonjour.publish({ name: `${cfg.name} web ${os.hostname()}`.slice(0, 60), type: 'http', port: cfg.port, txt: { path: '/' } });
    console.log('  mDNS: advertising _lifeprojector._tcp');
  }).catch((e) => console.warn('[mdns] disabled:', e.message));
}

function shutdown() {
  console.log('\nShutting down…');
  store.flush();
  try { bonjour?.unpublishAll(() => bonjour.destroy()); } catch {}
  httpServer.close();
  setTimeout(() => process.exit(0), 300).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
