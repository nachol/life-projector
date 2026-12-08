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
import { isValidId, isAllowedMedia, safeMediaName, mediaKind } from './store.js';
import { AccessVerifier, readCookie } from './access.js';
import { Spaces, MAIN, isSpaceId, isEmail, normEmail } from './spaces.js';
import { PRESET_SCENES, sanitizeCustomEffect } from '../public/js/core/catalog.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const list = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean);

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

fs.mkdirSync(cfg.dataDir, { recursive: true });
const access = cfg.accessTeam && cfg.accessAud ? new AccessVerifier({ teamDomain: cfg.accessTeam, aud: cfg.accessAud }) : null;
// Spaces (per-user data) exist only behind Cloudflare Access; on a LAN there is one space for everyone.
// Every data access goes through spaces.runtime(id) after a membership check: there is no global store.
const spaces = new Spaces({
  dataDir: cfg.dataDir, cfg, enabled: !!access,
  legacyOwner: process.env.LP_LEGACY_OWNER, legacyMembers: list(process.env.LP_LEGACY_MEMBERS), admins: list(process.env.LP_ADMIN_EMAILS),
});
const DISPLAY_COOKIE = 'lp_display';
const app = express();
app.disable('x-powered-by');

/**
 * Who is calling?
 *  - user:    signed in through Cloudflare Access with an email (on a LAN: always true)
 *  - email:   that email, lowercased (null on a LAN or for service tokens)
 *  - display: the space of a valid display key cookie, or null. A screen's space always comes from
 *             its key, never from a login that happens to be present in the same browser.
 */
async function identify(req) {
  const key = spaces.verifyDisplayKey(readCookie(req.headers.cookie, DISPLAY_COOKIE));
  if (!access) return { user: true, email: null, display: key?.space || null };
  const claims = await access.verify(AccessVerifier.tokenFrom(req));
  const email = claims && isEmail(claims.email) ? normEmail(claims.email) : null;
  return { user: !!email, email, display: key?.space || null };
}
const roleIn = (who, sid) => (who.user ? spaces.roleOf(sid, who.email) : null);

/** The space a signed-in user is working in: the one they ask for (x-lp-space), else their first. */
function pickSpace(who, requested) {
  if (!spaces.enabled) return MAIN;
  spaces.ensureOwnSpace(who.email);
  if (requested) return isSpaceId(requested) && roleIn(who, requested) ? requested : null;
  return spaces.listFor(who.email)[0]?.id || null;
}

// Screens enter through /screen/… — the one path Cloudflare Access is told to let through —
// and the app serves it exactly like the root. What a caller may do is decided by identify(),
// never by the path. /screen exists ONLY while Access is enforced (otherwise 404), so a Bypass
// rule in Cloudflare can never turn it into a public copy of the app.
const SCREEN_PREFIX = '/screen';
const isScreenPath = (url) => url === SCREEN_PREFIX || url.startsWith(`${SCREEN_PREFIX}/`) || url.startsWith(`${SCREEN_PREFIX}?`);
function stripScreenPrefix(url) {
  if (!isScreenPath(url)) return url;
  const rest = url.slice(SCREEN_PREFIX.length);
  return rest.startsWith('/') ? rest : `/${rest}`;
}

// Logins are cookies, so another website must not be able to use them: requests that change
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
  for (const l of Object.values(os.networkInterfaces())) {
    for (const a of l || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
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
const signedIn = (req, res, next) => (req.who.user ? next() : res.status(401).json({ error: 'unauthorized' }));
const spacesOnly = (req, res, next) => (spaces.enabled ? next() : res.status(404).json({ error: 'not found' }));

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
app.use(express.static(path.join(ROOT, 'public'), {
  extensions: ['html'],
  setHeaders(res, file) {
    if (file.endsWith('.html') || file.endsWith('.js') || file.endsWith('.css')) res.set('Cache-Control', 'no-cache');
  },
}));

// Photos are private: members of the space, or a screen paired to that same space.
// /media/<name> is the main space (URLs saved before spaces existed); /s/<space>/media/<name> the rest.
const mediaStatic = new Map();
function serveMedia(sid, req, res, next) {
  if (!spaces.get(sid)) return res.status(404).end();
  if (!roleIn(req.who, sid) && req.who.display !== sid) return res.status(401).json({ error: 'unauthorized' });
  let handler = mediaStatic.get(sid);
  if (!handler) {
    handler = express.static(spaces.runtime(sid).store.paths.media, { acceptRanges: true, setHeaders(r) { r.set('Cache-Control', 'private, max-age=3600'); } });
    mediaStatic.set(sid, handler);
  }
  handler(req, res, next);
}
app.use('/media', (req, res, next) => serveMedia(MAIN, req, res, next));
app.use('/s/:sid/media', spacesOnly, (req, res, next) => (isSpaceId(req.params.sid) ? serveMedia(req.params.sid, req, res, next) : res.status(404).end()));

// ---------- API: public / identity ----------
app.get('/api/health', (req, res) => res.json({ ok: true }));

app.get('/api/info', (req, res) => {
  const role = req.who.user ? 'user' : req.who.display ? 'display' : 'none';
  const base = { name: cfg.name, version: cfg.version, access: { enabled: !!access, role, display: !!req.who.display }, spaces: spaces.enabled };
  if (!req.who.user) return res.json(base);
  res.json({
    ...base,
    access: { ...base.access, email: req.who.email },
    admin: spaces.isAdmin(req.who.email),
    needsToken: !!cfg.token, maxUploadMB: Math.floor(cfg.maxUploadBytes / 1048576),
    httpPort: cfg.port, httpsPort: cfg.httpsPort || null, addresses: lanAddresses(),
    publicUrl: process.env.PUBLIC_URL || null,
  });
});

// A screen trades its display key for a cookie, so <img>/<video>/WebSocket requests carry it.
app.post('/api/display-session', express.json({ limit: '4kb' }), (req, res) => {
  const key = String(req.body?.key || '');
  const info = spaces.verifyDisplayKey(key);
  if (!info) return res.status(401).json({ error: 'invalid display key' });
  const secure = req.secure || req.get('x-forwarded-proto') === 'https';
  const maxAge = Math.max(0, Math.floor((info.payload.exp - Date.now()) / 1000));
  res.set('Set-Cookie', `${DISPLAY_COOKIE}=${encodeURIComponent(key)}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
  res.json({ ok: true, expires: info.payload.exp });
});

app.get('/api/qr', (req, res, next) => (req.who.user || req.who.display ? next() : res.status(401).end()), asyncRoute(async (req, res) => {
  const text = String(req.query.text || '').slice(0, 500);
  if (!text) return res.status(400).end();
  const svg = await QRCode.toString(text, { type: 'svg', margin: 1, color: { dark: '#ffffff', light: '#00000000' } });
  res.type('image/svg+xml').set('Cache-Control', 'public, max-age=3600').send(svg);
}));

// ---------- API: spaces (Cloudflare Access mode only) ----------
app.get('/api/spaces', spacesOnly, signedIn, (req, res) => {
  spaces.ensureOwnSpace(req.who.email);
  res.json({ me: req.who.email, admin: spaces.isAdmin(req.who.email), spaces: spaces.listFor(req.who.email) });
});
const ownerOf = (req, res, next) => {
  const { sid } = req.params;
  if (!isSpaceId(sid) || roleIn(req.who, sid) !== 'owner') return res.status(403).json({ error: 'only the owner can do this' });
  next();
};
app.patch('/api/spaces/:sid', spacesOnly, signedIn, ownerOf, express.json({ limit: '4kb' }), (req, res) => res.json(spaces.rename(req.params.sid, req.body?.name)));
app.post('/api/spaces/:sid/members', spacesOnly, signedIn, ownerOf, express.json({ limit: '4kb' }), (req, res) => {
  if (!isEmail(req.body?.email)) return res.status(400).json({ error: 'invalid email' });
  res.json(spaces.addMember(req.params.sid, req.body.email));
});
app.delete('/api/spaces/:sid/members/:email', spacesOnly, signedIn, ownerOf, (req, res) => res.json(spaces.removeMember(req.params.sid, req.params.email)));
// Admin: metadata only (owner, members, disk use) and deleting a space. Never the content.
const adminOnly = (req, res, next) => (spaces.isAdmin(req.who.email) ? next() : res.status(403).json({ error: 'admin only' }));
app.get('/api/admin/spaces', spacesOnly, signedIn, adminOnly, (req, res) => res.json(spaces.adminList()));
app.delete('/api/admin/spaces/:sid', spacesOnly, signedIn, adminOnly, (req, res) => {
  if (req.params.sid === MAIN) return res.status(400).json({ error: 'the main space cannot be deleted' });
  if (!spaces.delete(req.params.sid)) return res.status(404).json({ error: 'not found' });
  mediaStatic.delete(req.params.sid);
  res.json({ ok: true });
});

// ---------- API: everything below works inside one space ----------
// The space comes from the x-lp-space header (or the user's first space) and membership is checked
// here, once, for every route; handlers only ever see req.rt (that space's store, hub and keys).
app.use('/api', signedIn, requireToken, (req, res, next) => {
  const sid = pickSpace(req.who, req.get('x-lp-space'));
  if (!sid) return res.status(403).json({ error: 'not a member of this space' });
  req.rt = spaces.runtime(sid);
  req.spaceRole = roleIn(req.who, sid);
  next();
});

// Display keys: minted by any member for a TV / Chromecast / projector of this space.
app.post('/api/display-keys', (req, res) => res.json({ key: req.rt.keys.issue(req.rt.id) }));
app.post('/api/display-keys/revoke', (req, res) => {
  if (req.spaceRole !== 'owner') return res.status(403).json({ error: 'only the owner can do this' });
  if (!req.rt.keys.revokeAll()) return res.status(409).json({ error: 'LP_DISPLAY_SECRET is set; change it to revoke keys' });
  req.rt.hub.disconnectDisplays();
  res.json({ ok: true });
});

app.get('/api/displays', (req, res) => res.json(req.rt.hub.displayList()));
app.get('/api/displays/:id/state', (req, res) => {
  if (!isValidId(req.params.id)) return res.status(400).end();
  res.json(req.rt.store.getDisplayState(req.params.id));
});

app.get('/api/scenes', asyncRoute(async (req, res) => {
  res.json({
    presets: PRESET_SCENES.map((s) => ({ id: s.id, name: s.name, builtIn: true, effect: s.surfaces[0]?.effect, particles: s.surfaces[0]?.particles?.mode })),
    user: await req.rt.store.listScenes(),
  });
}));
app.get('/api/scenes/:id', (req, res) => {
  const preset = PRESET_SCENES.find((s) => s.id === req.params.id);
  const scene = preset || req.rt.store.getScene(req.params.id);
  if (!scene) return res.status(404).json({ error: 'not found' });
  res.json(scene);
});
app.put('/api/scenes/:id', express.json({ limit: '4mb' }), (req, res) => {
  const { id } = req.params;
  if (!isValidId(id) || id.startsWith('preset-')) return res.status(400).json({ error: 'bad id' });
  const body = req.body || {};
  if (!Array.isArray(body.surfaces)) return res.status(400).json({ error: 'surfaces required' });
  const saved = req.rt.store.saveScene(id, {
    name: String(body.name || 'Escena').slice(0, 80),
    surfaces: body.surfaces, masks: Array.isArray(body.masks) ? body.masks : [], audio: body.audio,
  });
  res.json(saved);
});
app.delete('/api/scenes/:id', asyncRoute(async (req, res) => {
  if (!isValidId(req.params.id)) return res.status(400).end();
  await req.rt.store.deleteScene(req.params.id);
  res.json({ ok: true });
}));

// Custom effects library (user-written GLSL). The shader itself is also embedded in each
// surface that uses it, so displays never need to fetch this.
app.get('/api/effects', asyncRoute(async (req, res) => res.json(await req.rt.store.listEffects())));
app.put('/api/effects/:id', express.json({ limit: '256kb' }), (req, res) => {
  const { id } = req.params;
  if (!isValidId(id)) return res.status(400).json({ error: 'bad id' });
  const fx = sanitizeCustomEffect({ ...(req.body || {}), id });
  if (!fx) return res.status(400).json({ error: 'invalid effect' });
  const thumb = typeof req.body?.thumb === 'string' && /^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(req.body.thumb) && req.body.thumb.length < 150000
    ? req.body.thumb : null;
  res.json(req.rt.store.saveEffect(id, { ...fx, thumb }));
});
app.delete('/api/effects/:id', asyncRoute(async (req, res) => {
  if (!isValidId(req.params.id)) return res.status(400).end();
  await req.rt.store.deleteEffect(req.params.id);
  res.json({ ok: true });
}));

app.get('/api/media', asyncRoute(async (req, res) => res.json(await req.rt.store.listMedia())));
// Raw upload: body is the file, original name in X-Filename (avoids a multipart dependency).
app.post('/api/media', asyncRoute(async (req, res) => {
  const store = req.rt.store;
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
  res.json({ name, url: `${store.mediaUrl}/${encodeURIComponent(name)}`, type: mediaKind(name) });
}));
app.delete('/api/media/:name', asyncRoute(async (req, res) => {
  const p = req.rt.store.mediaPath(req.params.name);
  if (!p) return res.status(400).end();
  fs.rmSync(p, { force: true });
  res.json({ ok: true });
}));

app.use((err, req, res, next) => {
  console.error('[http]', err);
  res.status(500).json({ error: 'internal error' });
});

// ---------- WebSocket: route each connection to its space's hub ----------
const MAX_MSG = 2 * 1024 * 1024;
const wssHttp = new WebSocketServer({ noServer: true, maxPayload: MAX_MSG });
wssHttp.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.role = null;
  ws.ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress; // real client behind Cloudflare
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (buf, isBinary) => {
    if (isBinary || buf.length > MAX_MSG) return;
    let msg;
    try { msg = JSON.parse(buf.toString()); } catch { return; }
    try {
      if (!ws.hub) {
        // First message must say who this is; the space was settled at upgrade time.
        if (msg.t !== 'hello') return;
        const sid = msg.role === 'display' ? ws.ctx.displaySpace : msg.role === 'controller' ? ws.ctx.controllerSpace : null;
        if (!sid) {
          ws.send(JSON.stringify({ t: 'error', code: 'auth', message: msg.role === 'display' ? 'This screen needs a pairing link' : 'Not a member of this space' }));
          ws.close(msg.role === 'display' ? 4001 : 4003, 'not allowed');
          return;
        }
        ws.hub = spaces.runtime(sid).hub;
        ws.authRole = msg.role === 'display' ? 'display' : 'user';
      }
      ws.hub.handle(ws, msg);
    } catch (e) { console.error('[ws] error handling', msg?.t, e); }
  });
  ws.on('close', () => ws.hub?.drop(ws));
  ws.on('error', () => {});
});
const pingTimer = setInterval(() => {
  for (const ws of wssHttp.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 15000);

function bindUpgrade(server) {
  server.on('upgrade', (req, socket, head) => {
    if (isScreenPath(req.url) && !access) return socket.destroy();
    const url = new URL(stripScreenPrefix(req.url), 'http://x');
    if (url.pathname !== '/ws') return socket.destroy();
    if (!originAllowed(req)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    // WebSocket upgrades bypass Express, so identity and space are settled here, before any message.
    identify(req).then((who) => {
      const ctx = {
        // a controller works in the space it asks for (?space=), if it is a member
        controllerSpace: who.user ? pickSpace(who, url.searchParams.get('space')) : null,
        // a screen belongs to the space of its display key (on a LAN: the single space)
        displaySpace: who.display || (access ? null : MAIN),
      };
      if (!ctx.controllerSpace && !ctx.displaySpace) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      wssHttp.handleUpgrade(req, socket, head, (ws) => {
        ws.ctx = ctx;
        ws.email = who.email;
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
  if (access) console.log(`  Cloudflare Access enforced (team ${cfg.accessTeam}); screens pair under ${SCREEN_PREFIX}/display; per-user spaces on`);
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
  clearInterval(pingTimer);
  spaces.flushAll();
  try { bonjour?.unpublishAll(() => bonjour.destroy()); } catch {}
  httpServer.close();
  setTimeout(() => process.exit(0), 300).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
