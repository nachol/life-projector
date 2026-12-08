// Spaces: each user's own Life Projector (displays, scenes, photos, effects, display keys),
// optionally shared with members. Active only in Cloudflare Access mode; on a plain LAN there
// is a single space ("main") that everyone uses, exactly as before.
//
// Layout:
//   data/                 the "main" space: everything that existed before spaces (never moved)
//   data/spaces.json      registry: owner and members of every space
//   data/spaces/<id>/     every other space, same layout as main
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Store } from './store.js';
import { Hub } from './hub.js';
import { DisplayKeys } from './displaykeys.js';

export const MAIN = 'main';
const SPACE_ID_RE = /^(main|u-[a-f0-9]{12})$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{2,63}$/;

export const isSpaceId = (s) => typeof s === 'string' && SPACE_ID_RE.test(s);
export const normEmail = (e) => String(e || '').trim().toLowerCase();
export const isEmail = (e) => EMAIL_RE.test(normEmail(e));
// Derived from the email, so several simultaneous first requests create the same space once.
const ownSpaceId = (email) => `u-${crypto.createHash('sha256').update(normEmail(email)).digest('hex').slice(0, 12)}`;

function dirSize(dir, skip = new Set()) {
  let total = 0;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    if (skip.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += dirSize(p);
    else if (e.isFile()) { try { total += fs.statSync(p).size; } catch {} }
  }
  return total;
}

export class Spaces {
  /**
   * @param {object} o
   * @param {string}   o.dataDir
   * @param {object}   o.cfg            server config (passed to every hub)
   * @param {boolean}  o.enabled        true in Cloudflare Access mode
   * @param {string}   [o.legacyOwner]  owner of the data that existed before spaces
   * @param {string[]} [o.legacyMembers]
   * @param {string[]} [o.admins]       may list and delete spaces, never see their content
   */
  constructor({ dataDir, cfg, enabled, legacyOwner = '', legacyMembers = [], admins = [] }) {
    this.dataDir = dataDir;
    this.cfg = cfg;
    this.enabled = !!enabled;
    this.file = path.join(dataDir, 'spaces.json');
    this.root = path.join(dataDir, 'spaces');
    this.admins = new Set(admins.map(normEmail).filter(isEmail));
    this.runtimes = new Map();
    this.reg = { spaces: {} };
    if (!this.enabled) {
      this.reg.spaces[MAIN] = { id: MAIN, name: cfg.name || 'Life Projector', owner: null, members: [] };
      return;
    }
    try { this.reg = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch {}
    this.reg.spaces ||= {};
    const owner = isEmail(legacyOwner) ? normEmail(legacyOwner) : null;
    const main = this.reg.spaces[MAIN];
    if (!main) {
      this.reg.spaces[MAIN] = {
        id: MAIN, name: cfg.name || 'Life Projector', owner,
        members: [...new Set(legacyMembers.map(normEmail).filter((e) => isEmail(e) && e !== owner))],
        createdAt: Date.now(),
      };
      this.#save();
    } else if (!main.owner && owner) {
      main.owner = owner;
      this.#save();
    }
    if (!this.reg.spaces[MAIN].owner) {
      console.error('[spaces] ⚠️  LP_LEGACY_OWNER is not set: the existing data (space "main") is not accessible to anyone until it is.');
    }
  }

  #save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.reg, null, 1));
    fs.renameSync(tmp, this.file);
  }

  /** Folder of a space. Throws on anything that isn't a well-formed id (ids come from requests). */
  dirOf(sid) {
    if (sid === MAIN) return this.dataDir;
    if (!isSpaceId(sid)) throw new Error('bad space id');
    const dir = path.resolve(this.root, sid);
    if (!dir.startsWith(path.resolve(this.root) + path.sep)) throw new Error('bad space path');
    return dir;
  }

  get(sid) { return isSpaceId(sid) ? this.reg.spaces[sid] || null : null; }

  /** Store, hub and display keys of a space (created on first use). */
  runtime(sid) {
    const space = this.get(sid);
    if (!space) throw new Error('no such space');
    let rt = this.runtimes.get(sid);
    if (!rt) {
      const dir = this.dirOf(sid);
      const store = new Store(dir, { mediaUrl: sid === MAIN ? '/media' : `/s/${sid}/media` });
      const hub = new Hub(store, this.cfg, sid);
      hub.start();
      rt = { id: sid, store, hub, keys: new DisplayKeys({ dataDir: dir }) };
      this.runtimes.set(sid, rt);
    }
    return rt;
  }

  /** 'owner' | 'member' | null. On a LAN (spaces off) everyone owns the single space. */
  roleOf(sid, email) {
    if (!this.enabled) return sid === MAIN ? 'owner' : null;
    const s = this.get(sid);
    const e = normEmail(email);
    if (!s || !isEmail(e)) return null;
    if (s.owner === e) return 'owner';
    if (s.members.includes(e)) return 'member';
    return null;
  }

  isAdmin(email) { return this.enabled && this.admins.has(normEmail(email)); }

  /** First visit: a user who owns no space gets one. Idempotent. */
  ensureOwnSpace(email) {
    if (!this.enabled) return;
    const e = normEmail(email);
    if (!isEmail(e)) return;
    if (Object.values(this.reg.spaces).some((s) => s.owner === e)) return;
    const id = ownSpaceId(e);
    if (this.reg.spaces[id]) return;
    this.reg.spaces[id] = { id, name: e.split('@')[0], owner: e, members: [], createdAt: Date.now() };
    this.#save();
    console.log(`[spaces] created space ${id} for ${e}`);
  }

  /** Displays known to a space (every display that ever connected, whether or not it saved a state). */
  #displayCount(sid) {
    const live = this.runtimes.get(sid);
    if (live) return Object.keys(live.store.registry.displays || {}).length;
    try { return Object.keys(JSON.parse(fs.readFileSync(path.join(this.dirOf(sid), 'registry.json'), 'utf8')).displays || {}).length; } catch { return 0; }
  }

  /** Spaces a user can open, the one to land in first listed first. */
  listFor(email) {
    const e = normEmail(email);
    const mine = Object.values(this.reg.spaces)
      .map((s) => ({ s, role: this.roleOf(s.id, e) }))
      .filter((x) => x.role)
      .map(({ s, role }) => ({ id: s.id, name: s.name, role, owner: s.owner, members: role === 'owner' ? s.members : undefined, displays: this.#displayCount(s.id) }));
    // Land in a space that already has something: your own if it does, else one you were invited to.
    const score = (x) => (x.displays > 0 ? 2 : 0) + (x.role === 'owner' ? 1 : 0);
    return mine.sort((a, b) => score(b) - score(a));
  }

  rename(sid, name) {
    const s = this.get(sid);
    s.name = String(name).trim().slice(0, 60) || s.name;
    this.#save();
    return s;
  }

  addMember(sid, email) {
    const s = this.get(sid);
    const e = normEmail(email);
    if (!isEmail(e) || e === s.owner || s.members.includes(e)) return s;
    s.members.push(e);
    this.#save();
    return s;
  }

  removeMember(sid, email) {
    const s = this.get(sid);
    const e = normEmail(email);
    s.members = s.members.filter((m) => m !== e);
    this.#save();
    this.runtimes.get(sid)?.hub.disconnectEmail(e); // takes effect on open connections too
    return s;
  }

  /** Delete a space and its files. The main space (the original data folder) can never be deleted. */
  delete(sid) {
    if (sid === MAIN || !this.get(sid)) return false;
    const dir = this.dirOf(sid); // validated: inside data/spaces/
    const rt = this.runtimes.get(sid);
    if (rt) { rt.hub.stop(); this.runtimes.delete(sid); }
    delete this.reg.spaces[sid];
    this.#save();
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }

  /** Metadata for the admin view: never content. */
  adminList() {
    return Object.values(this.reg.spaces).map((s) => ({
      id: s.id, name: s.name, owner: s.owner, members: s.members, createdAt: s.createdAt,
      displays: this.#displayCount(s.id),
      // the main space's folder also holds the other spaces, the registry and the TLS cert
      bytes: s.id === MAIN ? dirSize(this.dataDir, new Set(['spaces', 'certs', 'spaces.json'])) : dirSize(this.dirOf(s.id)),
    }));
  }

  /** Space and payload of a display key. Keys minted before spaces carry no space: they belong to main. */
  verifyDisplayKey(key) {
    if (typeof key !== 'string') return null;
    let sid = MAIN;
    try { sid = JSON.parse(Buffer.from(key.split('.')[0], 'base64url').toString('utf8')).s || MAIN; } catch { return null; }
    if (!this.get(sid)) return null;
    const payload = this.runtime(sid).keys.verify(key);
    return payload ? { space: sid, payload } : null;
  }

  flushAll() { for (const rt of this.runtimes.values()) rt.store.flush(); }
}
