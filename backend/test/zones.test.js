// Customer .com domains: Cloudflare connected from the panel, domain added by nameservers, live by itself afterwards.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import { startFakeLxd } from './fake-lxd.js';
import { startFakeDns } from './fake-dns.js';
import { startFakeCloudflare, TOKEN } from './fake-cloudflare.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zones-test-'));
const DB = path.join(tmp, 'panel.db');
const PORT = 5200 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const PW = 'correct-horse-battery';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lxd; let dns; let cf; let proc; let logs = '';

function client() {
  let cookie = ''; let csrf = '';
  const req = async (method, url, body) => {
    const r = await fetch(BASE + url, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = r.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
  return { req, login: async (username) => { assert.equal((await req('POST', '/api/login', { username, password: PW })).status, 200); csrf = (await req('GET', '/api/me')).data.csrf; } };
}
const sup = client(); const ana = client(); const bob = client();
async function until(fn, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out\n${logs}`); await sleep(100); }
}
const list = async (c) => (await c.req('GET', '/api/domains')).data.domains;

before(async () => {
  const d = new Database(DB);
  d.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'user')), container_name TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      csrf TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE audit (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, username TEXT, ip TEXT, action TEXT NOT NULL, target TEXT, result TEXT NOT NULL, detail TEXT);`);
  const add = d.prepare('INSERT INTO users (username, password_hash, role, container_name, created_at) VALUES (?, ?, ?, ?, ?)');
  const hash = bcrypt.hashSync(PW, 4);
  add.run('kapil', hash, 'admin', null, 1); add.run('ana', hash, 'user', 'web1', 1); add.run('bob', hash, 'user', 'web2', 1);
  d.close();
  lxd = await startFakeLxd(path.join(tmp, 'lxd.sock'), { instances: { web1: {}, web2: {} } });
  dns = await startFakeDns({ 'anashop.com': { A: ['203.0.113.9'], TXT: ['v=spf1 -all'] }, 'mail.anashop.com': { A: ['203.0.113.10'] } });
  cf = await startFakeCloudflare({ zones: ['gyannportal.com', 'sampannatech.online'] });
  proc = spawn(process.execPath, ['server.js'], {
    cwd: path.join(here, '..'),
    env: { ...process.env, DB_PATH: DB, LXD_SOCKET: path.join(tmp, 'lxd.sock'), SESSION_SECRET: 'x'.repeat(64), PORT: String(PORT), HOST: '127.0.0.1', COOKIE_SECURE: 'false', SAMPLE_MS: '300',
      BACKUP_HELPER: '/nonexistent/panel-backup', BACKUP_STATE_DIR: path.join(tmp, 'state'), BACKUP_DISK_CHECK: 'off', MONITOR_SERVICES: '',
      CF_API_TOKEN: '', CF_API_BASE: cf.url, DNS_SERVER: `127.0.0.1:${dns.port}`, ZONE_CHECK_MS: '300', STAGING_MODE: '1' },
  });
  proc.stdout.on('data', (b) => { logs += b; }); proc.stderr.on('data', (b) => { logs += b; });
  await until(() => logs.includes('running on'), 15000);
  await sup.login('kapil'); await ana.login('ana'); await bob.login('bob');
  await until(async () => (await sup.req('GET', '/api/containers')).data.containers?.length === 2);
});
after(async () => { proc?.kill('SIGTERM'); await sleep(300); dns?.close(); await cf?.close(); await lxd?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('Cloudflare is connected with only a token; it is stored encrypted and never returned', async () => {
  assert.equal((await ana.req('POST', '/api/cloudflare/connect', { token: TOKEN })).status, 403);
  assert.equal((await sup.req('POST', '/api/cloudflare/connect', { token: 'wrong-token-0123456789' })).status, 400);
  const r = await sup.req('POST', '/api/cloudflare/connect', { token: TOKEN });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.tunnel, 'kapil-server', 'the running tunnel is picked');
  const page = await sup.req('GET', '/api/domains');
  assert.equal(page.data.cloudflare.configured, true);
  assert.ok(!JSON.stringify([page.data, (await sup.req('GET', '/api/settings')).data]).includes(TOKEN));
  const d = new Database(DB, { readonly: true });
  assert.ok(!d.prepare("SELECT value FROM settings WHERE key = 'cloudflare'").get().value.includes(TOKEN));
  d.close();
});

test('a customer adds their .com, gets nameservers, and it goes live by itself after the change', async () => {
  const r = await ana.req('POST', '/api/domains', { hostname: 'anashop.com', container: 'web1', port: 3000, www: true });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.domain.status, 'nameservers');
  assert.deepEqual(r.data.domain.zone.nameServers, ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com']);
  assert.equal(r.data.domains.length, 2, 'www too');
  assert.deepEqual(cf.recordsOf('anashop.com').map((x) => `${x.type} ${x.name}`).sort(), ['A anashop.com', 'A mail.anashop.com', 'TXT anashop.com'], 'existing records are kept');
  assert.ok(!cf.st.ingress.some((x) => x.hostname?.includes('anashop')), 'nothing is routed before ownership is proven');

  const v = await ana.req('POST', `/api/domains/${r.data.domain.id}/verify`);
  assert.equal(v.data.verified, false);
  assert.equal((await sup.req('POST', `/api/domains/${r.data.domain.id}/approve`)).status, 409, 'not even an admin can skip the nameservers');

  cf.zone('anashop.com').status = 'active';
  const live = await until(async () => { const l = await list(ana); return l.length === 2 && l.every((x) => x.status === 'active') ? l : null; });
  assert.ok(live.every((x) => x.verified));
  assert.deepEqual(cf.st.ingress.map((x) => x.hostname || '*'), ['panel.gyannportal.com', 'anashop.com', 'www.anashop.com', '*'], 'other routes untouched, catch-all last');
  const recs = cf.recordsOf('anashop.com');
  assert.deepEqual(recs.filter((x) => x.name === 'anashop.com').map((x) => x.type).sort(), ['CNAME', 'TXT'], 'the old address gave way, TXT stayed');
  assert.ok(recs.some((x) => x.name === 'mail.anashop.com' && x.content === '203.0.113.10'));
});

test('another hostname of a connected domain is live at once; other customers cannot use it', async () => {
  assert.equal((await bob.req('POST', '/api/domains', { hostname: 'x.anashop.com', container: 'web2', port: 3000 })).status, 403);
  const r = await ana.req('POST', '/api/domains', { hostname: 'blog.anashop.com', container: 'web1', port: 4000 });
  assert.equal(r.data.domain.status, 'active', JSON.stringify(r.data));
});

test("a name inside the platform's own zones still needs the TXT proof and an admin", async () => {
  const r = await bob.req('POST', '/api/domains', { hostname: 'evil.sampannatech.online', container: 'web2', port: 3000 });
  assert.equal(r.data.domain.status, 'unverified');
  assert.equal(r.data.domain.zone, undefined);
});

test('removing a domain that never switched removes its zone; a released zone can be added again', async () => {
  const a = await bob.req('POST', '/api/domains', { hostname: 'shop.bob.com.np', container: 'web2', port: 3000 });
  assert.equal(a.data.domain.zone.name, 'bob.com.np', 'three-label domains');
  assert.equal((await bob.req('DELETE', `/api/domains/${a.data.domain.id}`, { confirm: 'shop.bob.com.np' })).status, 200);
  assert.equal(cf.zone('bob.com.np'), undefined);

  const b = await bob.req('POST', '/api/domains', { hostname: 'bobs.com', container: 'web2', port: 3000 });
  cf.st.zones.delete(cf.zone('bobs.com').id);
  await until(async () => (await list(bob)).find((x) => x.id === b.data.domain.id).status === 'error');
  await bob.req('POST', '/api/domains', { hostname: 'app.bobs.com', container: 'web2', port: 3000 });
  assert.ok(cf.zone('bobs.com'));
  assert.equal((await list(bob)).find((x) => x.id === b.data.domain.id).status, 'nameservers');
});

test('a failed DNS write leaves no half-made route, so a retry works', async () => {
  cf.st.failDns = true;
  const r = await ana.req('POST', '/api/domains', { hostname: 'late.anashop.com', container: 'web1', port: 3000 });
  assert.equal(r.data.domain.status, 'error');
  assert.ok(!cf.st.ingress.some((x) => x.hostname === 'late.anashop.com'));
  cf.st.failDns = false;
  assert.equal((await ana.req('POST', `/api/domains/${r.data.domain.id}/verify`)).data.domain.status, 'active');
});
