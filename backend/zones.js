// Customer domains connected by nameservers, the way hosting companies do it: the panel adds the domain to the
// platform's Cloudflare account, the owner sets the two nameservers at their registrar, and once Cloudflare sees them
// the site goes live with HTTPS. Only the real owner can change nameservers, so that is the proof of ownership.
// Mail and existing address records are copied first, so e-mail and other hosts keep working after the switch.
import { db } from './db.js';
import { conflict, forbidden, HttpError } from './http.js';
import { findZone, createZone, addRecord } from './cloudflare.js';

const MAX_PENDING = 5; // per customer, so nobody fills the Cloudflare account with names they do not own

// Second-level labels registries sell under (example.com.np, example.co.uk): the domain is then three labels long
const SECOND_LEVEL = new Set(['com', 'net', 'org', 'edu', 'gov', 'mil', 'co', 'ac', 'or', 'ne', 'go', 'info', 'name', 'biz', 'coop', 'me', 'nom', 'firm', 'gen', 'ind', 'ltd', 'plc', 'sch']);
export function rootDomain(hostname) {
  const p = hostname.split('.');
  const three = p.length >= 3 && p.at(-1).length === 2 && SECOND_LEVEL.has(p.at(-2));
  return p.slice(three ? -3 : -2).join('.');
}

export const zonesDb = {
  get: (id) => (id ? db.prepare('SELECT * FROM domain_zones WHERE id = ?').get(id) : null),
  byName: (name) => db.prepare('SELECT * FROM domain_zones WHERE name = ?').get(name),
  pending: () => db.prepare("SELECT * FROM domain_zones WHERE status = 'pending'").all(),
  set: (id, f) => db.prepare(`UPDATE domain_zones SET ${Object.keys(f).map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...f, id }),
  remove: (id) => db.prepare('DELETE FROM domain_zones WHERE id = ?').run(id),
};

// Records of the domain at its current DNS host. A public resolver can only be asked about known names, so unusual
// ones (custom DKIM selectors, other subdomains) are not found; the page tells the owner to check.
const HOSTS = ['@', 'www', 'mail', 'webmail', 'smtp', 'imap', 'pop', 'ftp', 'cpanel', 'autodiscover', 'autoconfig'];
const TXT = ['@', '_dmarc', 'default._domainkey', 'google._domainkey', 'selector1._domainkey', 'selector2._domainkey', 'k1._domainkey'];
export async function readRecords(resolver, root) {
  const fq = (n) => (n === '@' ? root : `${n}.${root}`);
  const none = () => [];
  const out = [];
  const jobs = [
    resolver.resolveMx(root).catch(none).then((l) => l.filter((m) => m.exchange).forEach((m) => out.push({ type: 'MX', name: root, content: m.exchange, priority: m.priority }))),
  ];
  for (const n of new Set([...HOSTS, ...TXT])) {
    jobs.push((async () => {
      const name = fq(n);
      const cname = n === '@' ? [] : await resolver.resolveCname(name).catch(none);
      if (cname.length) { out.push({ type: 'CNAME', name, content: cname[0] }); return; }
      if (HOSTS.includes(n)) {
        for (const ip of await resolver.resolve4(name).catch(none)) out.push({ type: 'A', name, content: ip });
        for (const ip of await resolver.resolve6(name).catch(none)) out.push({ type: 'AAAA', name, content: ip });
      }
      if (TXT.includes(n)) for (const t of await resolver.resolveTxt(name).catch(none)) out.push({ type: 'TXT', name, content: t.join('') });
    })());
  }
  await Promise.all(jobs);
  return out;
}

// The zone row for a customer's hostname, made on first use. null = the hostname is in a zone of the platform's own
// account that the panel did not make (then the TXT check + admin approval applies).
export async function zoneForCustomer({ hostname, userId, resolver, admin }) {
  const root = rootDomain(hostname);
  const have = zonesDb.byName(root);
  if (have) {
    if (!admin && have.user_id !== userId) throw forbidden(`${root} is already connected by another account. Contact support if it is yours.`);
    if (have.status !== 'gone') return have;
  }
  if (!have && await findZone(hostname)) return null;
  if (!admin && db.prepare("SELECT COUNT(*) AS n FROM domain_zones WHERE user_id = ? AND status = 'pending'").get(userId).n >= MAX_PENDING) {
    throw conflict(`You already have ${MAX_PENDING} domains waiting for their nameservers. Finish or remove one first.`);
  }
  const records = await readRecords(resolver, root);
  let z;
  try { z = await createZone(root); } catch (err) { throw new HttpError(502, `${root} could not be added: ${err.message}`); }
  // Saved before anything else can fail, so a zone never exists without the panel knowing it
  const servers = JSON.stringify(z.name_servers || []);
  let id = have?.id;
  if (have) {
    zonesDb.set(id, { zone_id: z.id, name_servers: servers, status: 'pending' });
    db.prepare("UPDATE domains SET status = 'nameservers', error = NULL WHERE zone_ref = ?").run(id);
  } else {
    id = Number(db.prepare('INSERT INTO domain_zones (name, zone_id, user_id, name_servers, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(root, z.id, userId, servers, 'pending', Date.now()).lastInsertRowid);
  }
  let imported = 0;
  const missed = [];
  for (const r of records) await addRecord(z.id, r).then(() => { imported += 1; }, () => missed.push(`${r.type} ${r.name}`));
  zonesDb.set(id, { imported, error: missed.length ? `Not copied: ${missed.join(', ')}`.slice(0, 500) : null });
  return zonesDb.get(id);
}
