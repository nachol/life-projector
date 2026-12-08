import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Spaces, MAIN } from '../server/spaces.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lpspaces-'));
const make = (dir, o = {}) => new Spaces({ dataDir: dir, cfg: { name: 'LP' }, enabled: true, legacyOwner: 'Owner@Example.com', legacyMembers: ['Flor@Example.com'], admins: ['admin@example.com'], ...o });

test('LAN mode: one space, everyone owns it', () => {
  const s = new Spaces({ dataDir: tmp(), cfg: {}, enabled: false });
  assert.equal(s.roleOf(MAIN, null), 'owner');
  assert.equal(s.roleOf('u-000000000000', null), null);
  assert.equal(s.isAdmin('admin@example.com'), false);
});

test('legacy owner and members from config, case-insensitive', () => {
  const s = make(tmp());
  assert.equal(s.roleOf(MAIN, 'OWNER@example.com'), 'owner');
  assert.equal(s.roleOf(MAIN, 'flor@example.COM'), 'member');
  assert.equal(s.roleOf(MAIN, 'someone@example.com'), null);
  assert.equal(s.roleOf(MAIN, null), null);
});

test('without LP_LEGACY_OWNER nobody owns main, and a later config can claim it', () => {
  const dir = tmp();
  const s = make(dir, { legacyOwner: '', legacyMembers: [] });
  assert.equal(s.get(MAIN).owner, null);
  assert.equal(s.roleOf(MAIN, 'owner@example.com'), null);
  const again = make(dir);
  assert.equal(again.roleOf(MAIN, 'owner@example.com'), 'owner');
});

test('own space is created once and the legacy owner gets none', () => {
  const dir = tmp();
  const s = make(dir);
  s.ensureOwnSpace('owner@example.com');
  assert.equal(Object.keys(s.reg.spaces).length, 1, 'legacy owner already owns main');
  for (let i = 0; i < 5; i++) s.ensureOwnSpace('New@Example.com');
  const mine = Object.values(s.reg.spaces).filter((x) => x.owner === 'new@example.com');
  assert.equal(mine.length, 1);
  assert.match(mine[0].id, /^u-[a-f0-9]{12}$/);
});

test('space ids are validated before touching the disk; main can never be deleted', () => {
  const dir = tmp();
  const s = make(dir);
  assert.throws(() => s.dirOf('../etc'));
  assert.throws(() => s.dirOf('u-../../x'));
  assert.equal(s.dirOf(MAIN), dir);
  assert.equal(s.delete(MAIN), false);
  assert.ok(fs.existsSync(dir));
  s.ensureOwnSpace('b@example.com');
  const id = Object.values(s.reg.spaces).find((x) => x.owner === 'b@example.com').id;
  fs.mkdirSync(path.join(dir, 'spaces', id, 'media'), { recursive: true });
  assert.equal(s.delete(id), true);
  assert.ok(!fs.existsSync(path.join(dir, 'spaces', id)));
  assert.ok(fs.existsSync(dir));
});

test('display keys carry their space; keys without one belong to main', () => {
  const dir = tmp();
  const s = make(dir);
  s.ensureOwnSpace('b@example.com');
  const bId = Object.values(s.reg.spaces).find((x) => x.owner === 'b@example.com').id;
  const bKey = s.runtime(bId).keys.issue(bId);
  assert.equal(s.verifyDisplayKey(bKey)?.space, bId);
  const legacy = s.runtime(MAIN).keys.issue(); // minted before spaces
  assert.equal(s.verifyDisplayKey(legacy)?.space, MAIN);
  // a key signed by B's space but claiming main is rejected (signature is per space)
  const [body, sig] = bKey.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), s: MAIN })).toString('base64url');
  assert.equal(s.verifyDisplayKey(`${forged}.${sig}`), null);
  for (const rt of s.runtimes.values()) rt.hub.stop();
});
