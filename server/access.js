// Optional validation of Cloudflare Access tokens at the origin.
//
// Cloudflare Access sits in front of the tunnel and signs every request it lets through with a
// JWT (header `Cf-Access-Jwt-Assertion`, cookie `CF_Authorization`). Checking it here means a
// hostname published without an Access application fails closed instead of being public.
// Enabled only when CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD are set.
import crypto from 'node:crypto';

const b64urlJson = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

export function readCookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

export class AccessVerifier {
  /**
   * @param {object} o
   * @param {string} o.teamDomain e.g. "myteam.cloudflareaccess.com" (an http(s):// origin is accepted, for tests)
   * @param {string} o.aud        the Access application's AUD tag
   * @param {Function} [o.fetch]  injectable fetch (tests)
   */
  constructor({ teamDomain, aud, fetch: fetchImpl = globalThis.fetch, now = () => Date.now() }) {
    this.issuer = /^https?:\/\//.test(teamDomain) ? teamDomain.replace(/\/+$/, '') : `https://${teamDomain.replace(/\/+$/, '')}`;
    this.certsUrl = `${this.issuer}/cdn-cgi/access/certs`;
    this.aud = aud;
    this.fetch = fetchImpl;
    this.now = now;
    this.keys = new Map(); // kid -> KeyObject
    this.fetchedAt = 0;
    this.inflight = null;
  }

  async #refresh() {
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      const res = await this.fetch(this.certsUrl);
      if (!res.ok) throw new Error(`certs HTTP ${res.status}`);
      const { keys = [] } = await res.json();
      const next = new Map();
      for (const jwk of keys) {
        if (jwk.kty === 'RSA' && jwk.kid) next.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
      }
      this.keys = next;
      this.fetchedAt = this.now();
    })().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  async #key(kid) {
    // Cloudflare rotates signing keys; refetch on an unknown kid (at most every 30 s) or hourly.
    const stale = this.now() - this.fetchedAt > 3600_000;
    if (!this.keys.has(kid) && (stale || this.now() - this.fetchedAt > 30_000)) await this.#refresh();
    else if (stale) this.#refresh().catch(() => {});
    return this.keys.get(kid) || null;
  }

  /** Returns the token's claims ({ email, ... }) or null if it is missing or invalid. */
  async verify(token) {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    let header, payload;
    try { header = b64urlJson(parts[0]); payload = b64urlJson(parts[1]); } catch { return null; }
    if (header.alg !== 'RS256' || !header.kid) return null;
    let key;
    try { key = await this.#key(header.kid); } catch { return null; }
    if (!key) return null;
    const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'));
    if (!ok) return null;
    const nowSec = this.now() / 1000;
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(this.aud)) return null;
    if (payload.iss !== this.issuer) return null;
    if (typeof payload.exp !== 'number' || payload.exp < nowSec - 30) return null;
    if (typeof payload.nbf === 'number' && payload.nbf > nowSec + 30) return null;
    return payload;
  }

  /** Token from an incoming request (header set by Access, or its cookie). */
  static tokenFrom(req) {
    return req.headers['cf-access-jwt-assertion'] || readCookie(req.headers.cookie, 'CF_Authorization');
  }
}
