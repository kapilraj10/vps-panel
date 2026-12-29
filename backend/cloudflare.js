// Cloudflare Tunnel + DNS for user domains. Connected on the Domains page (token stored encrypted in settings) or with
// CF_API_TOKEN/CF_ACCOUNT_ID/CF_TUNNEL_ID in .env, which win. Without either, the panel shows the route an admin must
// add by hand instead.
// Safety: the tunnel config is read, only hostnames Sampanna Cloud manages are added/removed, everything else
// (panel.gyannportal.com, ssh, existing sites) is written back unchanged. A hostname that already has a rule or a
// DNS record we did not create is refused.
import { settings } from './db.js';
import { seal, open as unseal } from './secrets.js';

const API = process.env.CF_API_BASE || 'https://api.cloudflare.com/client/v4'; // CF_API_BASE: tests only
const SETTING = 'cloudflare';
const valid = (c) => !!(c?.token && /^[0-9a-f]{32}$/.test(c.account) && /^[0-9a-f-]{36}$/.test(c.tunnel));
const fromEnv = { token: process.env.CF_API_TOKEN || '', account: process.env.CF_ACCOUNT_ID || '', tunnel: process.env.CF_TUNNEL_ID || '', source: 'env' };

let cached; // undefined = not read yet, null = not connected
function creds() {
  if (valid(fromEnv)) return fromEnv;
  if (cached === undefined) {
    const s = settings.get(SETTING);
    try { cached = s?.token ? { ...s, token: unseal(s.token), source: 'panel' } : null; } catch { cached = null; }
    if (!valid(cached)) cached = null;
  }
  return cached;
}
export const cfConfigured = () => !!creds();
export const cfInfo = () => { const c = creds(); return c ? { source: c.source, tunnelName: c.tunnelName || null, accountName: c.accountName || null } : null; };
export const tunnelTarget = () => `${creds()?.tunnel}.cfargotunnel.com`;

export function disconnect(by) {
  settings.set(SETTING, null, by);
  cached = undefined;
}

// Checks a token, finds the account and tunnel by itself and saves them. With several tunnels it returns the choices.
export async function connect({ token, tunnelId = null, by }) {
  const get = (path) => cf('GET', path, undefined, token);
  const found = [];
  for (const a of await get('/accounts?per_page=50')) {
    const list = await get(`/accounts/${a.id}/cfd_tunnel?is_deleted=false&per_page=100`).catch(() => []);
    for (const t of list) found.push({ id: t.id, name: t.name, status: t.status, account: a.id, accountName: a.name });
  }
  if (!found.length) throw new Error('This token sees no Cloudflare Tunnel. It needs the permission Account > Cloudflare Tunnel > Edit.');
  const running = found.filter((t) => t.status === 'healthy');
  const pick = tunnelId ? found.find((t) => t.id === tunnelId) : found.length === 1 ? found[0] : running.length === 1 ? running[0] : null;
  if (!pick) return { choose: found.map(({ id, name, status, accountName }) => ({ id, name, status, accountName })) };
  await get(`/accounts/${pick.account}/cfd_tunnel/${pick.id}/configurations`);
  const zones = await get('/zones?per_page=50').catch(() => { throw new Error('This token cannot read zones. Add the permissions Zone > Zone > Edit and Zone > DNS > Edit, for all zones of the account.'); });
  settings.set(SETTING, { token: seal(token), account: pick.account, tunnel: pick.id, tunnelName: pick.name, accountName: pick.accountName }, by);
  cached = undefined;
  return { tunnel: pick.name, account: pick.accountName, zones: zones.map((z) => z.name) };
}

async function cf(method, path, body, token = creds()?.token) {
  const r = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.success === false) {
    const err = new Error(`Cloudflare: ${data.errors?.map((e) => e.message).join('; ') || `HTTP ${r.status}`}`);
    err.missing = r.status === 404 || !!data.errors?.some((e) => [1001, 1049].includes(e.code)); // no such zone
    throw err;
  }
  return data.result;
}

// The Cloudflare zone a hostname belongs to, or null when no zone in this account covers it
export async function findZone(hostname) {
  const parts = hostname.split('.');
  for (let i = 0; i < parts.length - 1; i += 1) {
    const name = parts.slice(i).join('.');
    const zones = await cf('GET', `/zones?name=${encodeURIComponent(name)}`);
    if (zones?.length) return zones[0];
  }
  return null;
}
async function zoneFor(hostname) {
  const z = await findZone(hostname);
  if (!z) throw new Error(`${hostname} is not in a Cloudflare zone this token can see`);
  return z;
}

// ---------- customer zones: the owner changes the nameservers at their registrar, which also proves ownership ----------
export const createZone = (name) => cf('POST', '/zones', { name, account: { id: creds().account }, type: 'full' });
export const getZone = (id) => cf('GET', `/zones/${encodeURIComponent(id)}`);
export const deleteZone = (id) => cf('DELETE', `/zones/${encodeURIComponent(id)}`);
// Asks Cloudflare to look at the nameservers now (it limits how often; the periodic check goes on anyway)
export const askActivation = (id) => cf('PUT', `/zones/${encodeURIComponent(id)}/activation_check`).catch(() => null);
export const addRecord = (zoneId, rec) => cf('POST', `/zones/${encodeURIComponent(zoneId)}/dns_records`, { proxied: false, ttl: 1, comment: 'Copied by Sampanna Cloud', ...rec });

// The tunnel config is one document: changes run one after another, or two at once would drop a route
let queue = Promise.resolve();
const serial = (fn) => { const p = queue.then(fn); queue = p.catch(() => {}); return p; };

const configPath = () => `/accounts/${creds().account}/cfd_tunnel/${creds().tunnel}/configurations`;
const getConfig = async () => (await cf('GET', configPath()))?.config || { ingress: [] };
const putConfig = (config) => cf('PUT', configPath(), { config });

export async function tunnelRules() {
  if (!cfConfigured()) return null;
  const cfg = await getConfig();
  return (cfg.ingress || []).map((r) => ({ hostname: r.hostname || null, service: r.service, path: r.path || null }));
}

// "*.example.com" matches "a.example.com" (one label or more, like cloudflared)
export const wildcardMatches = (pattern, hostname) => !!pattern && pattern.startsWith('*.') && hostname.toLowerCase().endsWith(pattern.slice(1).toLowerCase());

// Adds (or updates) the rule for a hostname we manage, keeping the catch-all last. replaceDns: in a zone the panel made
// for a customer, the address records copied from their old host give way when they connect that exact name.
export const addRoute = (hostname, service, opts) => serial(() => addRouteNow(hostname, service, opts));
async function addRouteNow(hostname, service, { managed, replaceDns = false }) {
  // DNS is checked first: a route without its DNS record would only be in the way at the next try
  const zone = await zoneFor(hostname);
  const existing = await cf('GET', `/zones/${zone.id}/dns_records?name=${encodeURIComponent(hostname)}`);
  const ours = existing.find((d) => d.type === 'CNAME' && d.content === tunnelTarget());
  // MX and TXT records may sit next to the CNAME (Cloudflare flattens it at the root of a domain)
  const address = existing.filter((d) => ['A', 'AAAA', 'CNAME'].includes(d.type) && d !== ours);
  if (!ours && address.length && !replaceDns) throw new Error(`${hostname} already has a DNS record (${address[0].type} ${address[0].content}). Remove it in Cloudflare first.`);

  const cfg = await getConfig();
  const ingress = [...(cfg.ingress || [])];
  const idx = ingress.findIndex((r) => r.hostname?.toLowerCase() === hostname);
  if (idx >= 0 && !managed) throw new Error(`The tunnel already has a route for ${hostname} that Sampanna Cloud did not create. Not touching it.`);
  const rule = { hostname, service };
  if (idx >= 0) ingress[idx] = { ...ingress[idx], ...rule };
  else {
    // cloudflared uses the FIRST matching rule, so a new hostname goes before any wildcard that would also match it
    // (e.g. *.gyannportal.com -> localhost:80) and before the catch-all
    const before = ingress.findIndex((r) => (!r.hostname && !r.path) || wildcardMatches(r.hostname, hostname));
    if (before >= 0) ingress.splice(before, 0, rule);
    else ingress.push(rule, { service: 'http_status:404' });
  }
  await putConfig({ ...cfg, ingress });
  if (ours) return ours.id;
  try {
    for (const d of address) await cf('DELETE', `/zones/${zone.id}/dns_records/${d.id}`);
    const rec = await cf('POST', `/zones/${zone.id}/dns_records`, {
      type: 'CNAME', name: hostname, content: tunnelTarget(), proxied: true, comment: 'Sampanna Cloud',
    });
    return rec.id;
  } catch (err) {
    if (idx < 0) await putConfig(cfg).catch(() => {});
    throw err;
  }
}

export const removeRoute = (hostname, dnsRecordId) => serial(() => removeRouteNow(hostname, dnsRecordId));
async function removeRouteNow(hostname, dnsRecordId) {
  const cfg = await getConfig();
  const ingress = (cfg.ingress || []).filter((r) => r.hostname?.toLowerCase() !== hostname);
  if (ingress.length !== (cfg.ingress || []).length) await putConfig({ ...cfg, ingress });
  if (dnsRecordId) {
    const zone = await zoneFor(hostname);
    // Only delete the record if it is still the tunnel CNAME we created
    const rec = await cf('GET', `/zones/${zone.id}/dns_records/${encodeURIComponent(dnsRecordId)}`).catch(() => null);
    if (rec && rec.type === 'CNAME' && rec.content === tunnelTarget() && rec.name.toLowerCase() === hostname) {
      await cf('DELETE', `/zones/${zone.id}/dns_records/${encodeURIComponent(dnsRecordId)}`);
    }
  }
}
