// Display keys: let a screen (TV, Chromecast, projector) in without a Cloudflare Access login.
//
// Screens can't sign in: Google blocks its login inside WebViews (the Android TV app), and Chrome
// renders a cast page in an isolated profile that has no Access session. So a logged-in user
// mints a key on their phone; the screen opens /screen/display?key=… (a path Access lets
// through) and exchanges the key for a cookie. A key only grants the "display" role: receive
// state and media, never control anything. Rotating the secret revokes every key at once.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DAY = 86400_000;

export class DisplayKeys {
  constructor({ dataDir, secret = process.env.LP_DISPLAY_SECRET, ttlDays = Number(process.env.LP_DISPLAY_KEY_DAYS || 365), now = () => Date.now() }) {
    this.file = dataDir ? path.join(dataDir, 'display-secret') : null;
    this.fixedSecret = secret || null;
    this.ttl = Math.max(1, ttlDays) * DAY;
    this.now = now;
    this.secret = this.fixedSecret || this.#load() || this.#rotate();
  }

  #load() {
    try { return this.file ? fs.readFileSync(this.file, 'utf8').trim() || null : null; } catch { return null; }
  }

  #rotate() {
    const s = crypto.randomBytes(32).toString('base64url');
    if (this.file) fs.writeFileSync(this.file, s, { mode: 0o600 });
    return s;
  }

  /** Invalidate every key issued so far. Not possible when the secret comes from LP_DISPLAY_SECRET. */
  revokeAll() {
    if (this.fixedSecret) return false;
    this.secret = this.#rotate();
    return true;
  }

  #sign(body) {
    return crypto.createHmac('sha256', this.secret).update(body).digest('base64url');
  }

  // No user data in the key: it ends up in links people pass around, and shorter is easier to type on a TV.
  // `space` says which space the screen belongs to; keys minted before spaces have none (= main).
  issue(space) {
    const body = Buffer.from(JSON.stringify(space ? { v: 1, s: space, exp: this.now() + this.ttl } : { v: 1, exp: this.now() + this.ttl })).toString('base64url');
    return `${body}.${this.#sign(body)}`;
  }

  /** Returns the payload if the key is genuine and not expired, else null. */
  verify(key) {
    if (typeof key !== 'string' || key.length > 1000) return null;
    const [body, sig] = key.split('.');
    if (!body || !sig) return null;
    const expected = Buffer.from(this.#sign(body));
    const given = Buffer.from(sig);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
    let payload;
    try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
    if (payload.v !== 1 || typeof payload.exp !== 'number' || payload.exp < this.now()) return null;
    return payload;
  }
}
