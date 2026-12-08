import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccessVerifier, readCookie } from '../server/access.js';
import { DisplayKeys } from '../server/displaykeys.js';

const TEAM = 'https://myteam.cloudflareaccess.com';
const AUD = 'aud-123';

function keypair(kid) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } };
}
function sign(kp, claims, header = {}) {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: kp.kid, typ: 'JWT', ...header })).toString('base64url');
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const s = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), kp.privateKey).toString('base64url');
  return `${h}.${p}.${s}`;
}
const claims = (over = {}) => ({ aud: [AUD], iss: TEAM, email: 'me@example.com', exp: Math.floor(Date.now() / 1000) + 600, iat: Math.floor(Date.now() / 1000), ...over });
function fakeFetch(getKeys) {
  const calls = { n: 0 };
  const f = async (url) => {
    calls.n++;
    assert.equal(url, `${TEAM}/cdn-cgi/access/certs`);
    return { ok: true, json: async () => ({ keys: getKeys() }) };
  };
  return { f, calls };
}

test('valid Access token is accepted and claims returned', async () => {
  const kp = keypair('k1');
  const { f } = fakeFetch(() => [kp.jwk]);
  const v = new AccessVerifier({ teamDomain: 'myteam.cloudflareaccess.com', aud: AUD, fetch: f });
  const out = await v.verify(sign(kp, claims()));
  assert.equal(out?.email, 'me@example.com');
});

test('wrong audience, issuer, expiry, signature, algorithm are rejected', async () => {
  const kp = keypair('k1');
  const other = keypair('k1'); // same kid, different key: forged signature
  const { f } = fakeFetch(() => [kp.jwk]);
  const v = new AccessVerifier({ teamDomain: TEAM, aud: AUD, fetch: f });
  assert.equal(await v.verify(sign(kp, claims({ aud: ['someone-else'] }))), null, 'aud');
  assert.equal(await v.verify(sign(kp, claims({ iss: 'https://evil.cloudflareaccess.com' }))), null, 'iss');
  assert.equal(await v.verify(sign(kp, claims({ exp: Math.floor(Date.now() / 1000) - 3600 }))), null, 'exp');
  assert.equal(await v.verify(sign(other, claims())), null, 'signature');
  assert.equal(await v.verify(sign(kp, claims(), { alg: 'HS256' })), null, 'alg');
  assert.equal(await v.verify('not.a.jwt'), null);
  assert.equal(await v.verify(undefined), null);
});

test('key rotation: unknown kid triggers a refetch, but not on every request', async () => {
  const k1 = keypair('k1');
  const k2 = keypair('k2');
  let keys = [k1.jwk];
  let t = Date.now();
  const { f, calls } = fakeFetch(() => keys);
  const v = new AccessVerifier({ teamDomain: TEAM, aud: AUD, fetch: f, now: () => t });
  assert.ok(await v.verify(sign(k1, claims())));
  assert.equal(calls.n, 1);
  keys = [k1.jwk, k2.jwk]; // Cloudflare rotated
  t += 10_000;
  assert.equal(await v.verify(sign(k2, claims())), null, 'within 30 s of the last fetch, no refetch');
  assert.equal(calls.n, 1);
  t += 31_000;
  assert.ok(await v.verify(sign(k2, claims())), 'refetched and accepted');
  assert.equal(calls.n, 2);
});

test('cookie parsing', () => {
  assert.equal(readCookie('a=1; CF_Authorization=tok%2Ben; b=2', 'CF_Authorization'), 'tok+en');
  assert.equal(readCookie('', 'x'), null);
});

test('display keys: issue, verify, tamper, expiry, revocation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lpkeys-'));
  let t = Date.now();
  const dk = new DisplayKeys({ dataDir: dir, secret: undefined, ttlDays: 1, now: () => t });
  const key = dk.issue();
  assert.equal(dk.verify(key)?.v, 1);
  assert.ok(!Buffer.from(key.split('.')[0], 'base64url').toString().includes('@'), 'no personal data inside the key');
  const [body, sig] = key.split('.');
  const forgedBody = Buffer.from(JSON.stringify({ v: 1, exp: t + 1e12, by: 'x' })).toString('base64url');
  assert.equal(dk.verify(`${forgedBody}.${sig}`), null, 'tampered payload');
  assert.equal(dk.verify(`${body}.${sig.slice(0, -2)}AA`), null, 'tampered signature');
  // survives a restart (secret persisted in the data dir)
  const again = new DisplayKeys({ dataDir: dir, secret: undefined, ttlDays: 1, now: () => t });
  assert.ok(again.verify(key));
  t += 2 * 86400_000;
  assert.equal(dk.verify(key), null, 'expired');
  t = Date.now();
  assert.ok(dk.revokeAll());
  assert.equal(dk.verify(key), null, 'revoked');
  const fixed = new DisplayKeys({ dataDir: dir, secret: 'from-env', ttlDays: 1 });
  assert.equal(fixed.revokeAll(), false, 'an env-provided secret cannot be rotated from the app');
  fs.rmSync(dir, { recursive: true, force: true });
});
