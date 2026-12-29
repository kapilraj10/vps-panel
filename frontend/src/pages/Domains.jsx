import { useState } from 'react';
import { api, ago } from '../lib.jsx';
import { useLive } from '../live.js';
import { PageHeader, Card, Badge, Empty, SkeletonRows, ErrorNote, Note, Icon, Field, Copy, useApi, useAction, useConfirm } from '../ui.jsx';

const TONE = { active: 'good', pending: 'warn', manual: 'warn', error: 'bad', rejected: 'bad', unverified: 'warn', dns: 'warn', nameservers: 'warn' };
const STATUS_TEXT = { active: 'live', pending: 'waiting for approval', manual: 'route needed', error: 'error', rejected: 'rejected', unverified: 'add DNS records', dns: 'waiting for DNS', nameservers: 'change nameservers' };

// One card per domain that still waits for its nameservers: what to do, step by step
function Connect({ zone, hosts, onCheck }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  async function check() {
    setBusy(true);
    try { setMsg(await onCheck()); } finally { setBusy(false); }
  }
  return (
    <Card title={`Finish connecting ${zone.name}`} sub={`${hosts.join(' and ')} ${hosts.length > 1 ? 'go' : 'goes'} live automatically after step 2.`}>
      <ol className="connect">
        <li><b>Log in where you bought {zone.name}</b><span className="muted">For example GoDaddy, Namecheap, Hostinger or your .np registrar. Open the domain and find “Nameservers”.</span></li>
        <li><b>Replace the nameservers with these two</b><span className="muted">Remove any others, and turn DNSSEC off there if it is on.</span>
          <span className="connect__ns">{zone.nameServers.map((n) => <span key={n}><code>{n}</code> <Copy text={n} /></span>)}</span></li>
        <li><b>That's all</b><span className="muted">We check every 2 minutes. It usually takes under an hour, at most 24 hours. HTTPS is set up for you.</span></li>
      </ol>
      {zone.imported > 0 && <p className="muted small">We copied {zone.imported} existing DNS record(s), such as e-mail (MX). If you use other subdomains or special e-mail records, tell support before you switch.</p>}
      {zone.error && <Note tone="warn">{zone.error}</Note>}
      {msg && <Note tone={msg.verified ? 'info' : 'warn'}>{msg.message}</Note>}
      <button type="button" className="btn btn--primary" disabled={busy} onClick={check}><Icon name="refresh" size={14} /> {busy ? 'Checking…' : 'Check now'}</button>
    </Card>
  );
}

// Super admin, once: paste a token; the account and tunnel are found by the panel
function CloudflareCard({ onDone }) {
  const run = useAction();
  const [token, setToken] = useState('');
  const [choose, setChoose] = useState(null);
  const [tunnelId, setTunnelId] = useState('');
  async function submit(e) {
    e.preventDefault();
    const r = await run(() => api('/api/cloudflare/connect', { method: 'POST', body: { token, tunnelId: tunnelId || null } }), (x) => (x.choose ? 'Pick the tunnel of this server' : `Connected to tunnel ${x.tunnel}`));
    if (r?.choose) { setChoose(r.choose); setTunnelId(r.choose[0].id); } else if (r) { setToken(''); onDone(); }
  }
  return (
    <Card title="Connect Cloudflare" sub="Do this once. After it, customers can connect their own .com and go live without your help.">
      <ol className="steps">
        <li>Open <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noreferrer noopener">Cloudflare → API Tokens</a> → Create Token → Custom token.</li>
        <li>Add three permissions: <b>Account · Cloudflare Tunnel · Edit</b>, <b>Zone · Zone · Edit</b>, <b>Zone · DNS · Edit</b>.</li>
        <li>Under Zone Resources choose <b>All zones from an account</b> and your account. Create the token and paste it here.</li>
      </ol>
      <form className="form mt12" onSubmit={submit}>
        <div className="fgrid">
          <Field label="API token" hint="Stored encrypted. It is never shown again."><input required type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} /></Field>
          {choose && <Field label="Tunnel of this server"><select value={tunnelId} onChange={(e) => setTunnelId(e.target.value)}>{choose.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.status})</option>)}</select></Field>}
        </div>
        <div><button type="submit" className="btn btn--primary">Connect</button></div>
      </form>
    </Card>
  );
}

// The records the owner must add, with copy buttons
function DnsRecords({ d }) {
  if (!d.dns?.length || (d.status === 'active' && d.verified)) return null;
  return (
    <div className="dnsrec">
      {d.dns.map((r) => (
        <div key={`${r.type}-${r.name}`} className="dnsrec__row">
          <Badge>{r.type}</Badge> <code>{r.name}</code> → <code>{r.value}</code> <Copy text={r.value} />
          <small className="block muted">{r.why}</small>
        </div>
      ))}
    </div>
  );
}

function sslBadge(ssl, fresh) {
  if (fresh && ssl?.status !== 'valid') return <Badge tone="warn" title={ssl?.status || ''}>being set up</Badge>;
  if (!ssl?.status) return <span className="muted">not checked</span>;
  if (ssl.status === 'valid') return <Badge tone="good"><Icon name="lock" size={12} /> valid{ssl.expiresAt ? ` · until ${new Date(ssl.expiresAt).toLocaleDateString()}` : ''}</Badge>;
  return <Badge tone="bad" title={ssl.status}>{ssl.status.split(':')[0]}</Badge>;
}

export default function Domains() {
  const { me, cts } = useLive();
  const run = useAction();
  const confirm = useConfirm();
  const { data, error, reload } = useApi('/api/domains', { interval: 30000 });
  const apps = useApi('/api/apps');
  const tunnel = useApi(me.isAdmin ? '/api/domains-tunnel' : null);
  const servers = Object.values(cts).filter((c) => me.isAdmin || me.containers.includes(c.name)).map((c) => c.name).sort();
  const [f, setF] = useState({ hostname: '', container: '', appId: '', port: '', www: true });
  // Every place the user has apps: their servers, the main server app host, their VPS
  const places = [...new Set([...servers.filter((n) => !/^apps-/.test(n) || me.isAdmin), ...(apps.data?.apps || []).map((a) => a.container)])];
  const placeLabel = (c) => { const a = (apps.data?.apps || []).find((x) => x.container === c); return a?.target === 'main' ? 'Main server' : a?.target === 'vps' ? `My VPS: ${a.serverName}` : c; };
  const container = f.container || places[0] || '';
  const appsHere = (apps.data?.apps || []).filter((a) => a.container === container);
  const onlyApps = /^vps-|^apps-/.test(container);

  const suffixes = data?.suffixes || [];
  const ownDomain = f.hostname.includes('.') && !suffixes.some((x) => f.hostname === x || f.hostname.endsWith(`.${x}`));
  const rootName = ownDomain && !f.hostname.startsWith('www.');
  const waiting = Object.values((data?.domains || []).filter((d) => d.status === 'nameservers' && d.zone).reduce((m, d) => {
    (m[d.zone.name] ||= { zone: d.zone, id: d.id, hosts: [] }).hosts.push(d.hostname);
    return m;
  }, {}));

  async function add(e) {
    e.preventDefault();
    const appId = f.appId || (onlyApps ? appsHere[0]?.id : '');
    const body = { hostname: f.hostname, container, www: rootName && f.www, ...(appId ? { appId: Number(appId) } : { port: Number(f.port) }) };
    if (await run(() => api('/api/domains', { method: 'POST', body }), (r) => (r.domain.status === 'nameservers' ? 'Added. Now change the nameservers as shown.' : r.domain.status === 'active' ? `${r.domain.hostname} is live` : r.domain.dns?.length ? 'Added. Now create the DNS records shown below, then press Verify.' : me.isAdmin ? 'Domain added' : 'Requested. An administrator will approve it.'))) {
      setF({ hostname: '', container: '', appId: '', port: '', www: true });
      reload();
    }
  }
  const act = async (d, op, okText) => { if (await run(() => api(`/api/domains/${d.id}/${op}`, { method: 'POST' }), okText)) { reload(); tunnel.reload?.(); } };
  const remove = async (d) => {
    const typed = await confirm({ title: `Remove ${d.hostname}?`, typed: d.hostname, danger: true, confirmLabel: 'Remove', body: d.routeSynced ? 'The tunnel route and its DNS record are removed. The site stops being reachable.' : 'The domain is removed from Sampanna Cloud.' });
    if (typed && await run(() => api(`/api/domains/${d.id}`, { method: 'DELETE', body: { confirm: typed } }), `Removed ${d.hostname}`)) { reload(); tunnel.reload?.(); }
  };

  const cf = data?.cloudflare;
  return (
    <>
      <PageHeader title="Domains" sub="Connect your own domain or use a free subdomain. HTTPS is included." />
      {data && !cf?.configured && me.role === 'super_admin' && <CloudflareCard onDone={() => { reload(); tunnel.reload?.(); }} />}
      {data && !cf?.configured && me.isAdmin && (
        <Note tone="warn">Cloudflare API is not configured, so approved domains need their route added by hand
          (Zero Trust → Tunnels → kapil-server → Public hostnames → hostname → the <b>target</b> shown below).
          A super admin can connect Cloudflare here to automate it.</Note>
      )}
      {waiting.map((w) => <Connect key={w.zone.name} zone={w.zone} hosts={w.hosts} onCheck={async () => { const r = await run(() => api(`/api/domains/${w.id}/verify`, { method: 'POST' })); reload(); return r; }} />)}
      <Card title="Add a domain" sub={cf?.configured ? `Type your own domain, such as example.com, or a subdomain of ${suffixes.join(', ')}.` : `Subdomains of ${suffixes.join(', ') || 'your domain'} work out of the box.`}>
        <form className="form" onSubmit={add}>
          <div className="fgrid">
            <Field label="Hostname"><input required value={f.hostname} onChange={(e) => setF({ ...f, hostname: e.target.value.toLowerCase().trim() })} placeholder={`app.${data?.suffixes?.[0] || 'example.com'}`} /></Field>
            <Field label="Where"><select value={container} onChange={(e) => setF({ ...f, container: e.target.value, appId: '' })}>{places.map((s) => <option key={s} value={s}>{placeLabel(s)}</option>)}</select></Field>
            <Field label="Application"><select value={f.appId} onChange={(e) => setF({ ...f, appId: e.target.value })}>
              {!onlyApps && <option value="">Custom port…</option>}
              {appsHere.map((a) => <option key={a.id} value={a.id}>{a.name} (port {a.port})</option>)}
            </select></Field>
            {!f.appId && !onlyApps && <Field label="Port inside the server"><input required type="number" min={1} max={65535} value={f.port} onChange={(e) => setF({ ...f, port: e.target.value })} /></Field>}
          </div>
          {rootName && cf?.configured && !/^vps-/.test(container) && <label className="check"><input type="checkbox" checked={f.www} onChange={(e) => setF({ ...f, www: e.target.checked })} /> Also connect www.{f.hostname}</label>}
          <p className="muted small">{/^vps-/.test(container) ? 'For an app on your own VPS you add a TXT record to prove the domain is yours, and an A record that points at that server.'
            : cf?.configured ? 'For your own domain you change its nameservers once; it then goes live by itself. Free subdomains are approved by an administrator.'
              : 'For your own domain you add a TXT record to prove it is yours; an administrator then connects it.'}</p>
          <div><button type="submit" className="btn btn--primary" disabled={!places.length}><Icon name="plus" size={14} /> {me.isAdmin || ownDomain ? 'Connect domain' : 'Request domain'}</button></div>
        </form>
      </Card>
      <ErrorNote error={error} onRetry={reload} />
      <Card title="Domains" pad={false}>
        {!data ? <div className="pad"><SkeletonRows /></div> : data.domains.length ? (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Hostname</th><th>Points to</th><th>Status</th><th>SSL</th>{me.isAdmin && <th>Owner</th>}<th className="num">Actions</th></tr></thead>
            <tbody>{data.domains.map((d) => (
              <tr key={d.id}>
                <td>{d.status === 'active' ? <a href={d.url} target="_blank" rel="noreferrer noopener">{d.hostname} <Icon name="external" size={12} /></a> : d.hostname}
                  {' '}{d.custom && <Badge tone={d.verified ? 'good' : 'warn'}>{d.verified ? 'verified' : 'not verified'}</Badge>}
                  {d.error && <small className="block bad-text">{d.error}</small>}
                  <DnsRecords d={d} /></td>
                <td className="muted">{d.container}{d.app ? ` / ${d.app}` : ''} :{d.port}{me.isAdmin && d.target ? <small className="block"><code>{d.target}</code></small> : null}</td>
                <td><Badge tone={TONE[d.status]} dot>{STATUS_TEXT[d.status] || d.status}</Badge></td>
                <td>{sslBadge(d.ssl, d.zone && (d.status === 'nameservers' || Date.now() - d.verifiedAt < 24 * 3600_000))}{d.ssl?.checkedAt && <small className="block muted">checked {ago(d.ssl.checkedAt)}</small>}</td>
                {me.isAdmin && <td className="muted">{d.owner}</td>}
                <td className="num"><span className="row-actions">
                  {(['unverified', 'dns'].includes(d.status) || (d.zone?.status === 'active' && d.status === 'error')) && <button type="button" className="btn btn--small btn--primary" onClick={async () => { const r = await run(() => api(`/api/domains/${d.id}/verify`, { method: 'POST' }), (x) => x.message); if (r) reload(); }}>{d.zone ? 'Try again' : 'Verify'}</button>}
                  {me.isAdmin && !d.zone && ['pending', 'error', 'rejected', 'manual'].includes(d.status) && <button type="button" className="btn btn--small btn--primary" onClick={() => act(d, 'approve', 'Approved')}>{d.status === 'pending' ? 'Approve' : 'Retry'}</button>}
                  {me.isAdmin && d.status === 'pending' && <button type="button" className="btn btn--small" onClick={() => act(d, 'reject', 'Rejected')}>Reject</button>}
                  {me.isAdmin && d.status === 'active' && <button type="button" className="btn btn--small" onClick={() => act(d, 'resync', 'Route updated')}>Resync</button>}
                  <button type="button" className="btn btn--small" onClick={() => act(d, 'check-ssl', 'SSL checked')}>Check SSL</button>
                  <button type="button" className="btn btn--small btn--danger" onClick={() => remove(d)} aria-label={`Remove ${d.hostname}`}><Icon name="trash" size={14} /></button>
                </span></td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <Empty icon="globe" title="No domains yet">Add one above to give an app a public HTTPS address.</Empty>}
      </Card>
      {me.isAdmin && cf?.configured && (
        <Card title="Tunnel routes" sub={`Everything the Cloudflare Tunnel routes. Sampanna Cloud only changes rows marked managed. CNAME target: ${cf.tunnelTarget}`} pad={false}
          actions={me.role === 'super_admin' && cf.source === 'panel' && <button type="button" className="btn btn--small" onClick={async () => { if (await confirm({ title: 'Disconnect Cloudflare?', danger: true, confirmLabel: 'Disconnect', body: 'Live domains keep working, but the panel can no longer add, change or remove them.' }) && await run(() => api('/api/cloudflare', { method: 'DELETE' }), 'Disconnected')) reload(); }}>Disconnect</button>}>
          {tunnel.error && <ErrorNote error={tunnel.error} />}
          {!tunnel.data ? <div className="pad"><SkeletonRows /></div> : (
            <div className="table-wrap"><table className="table">
              <thead><tr><th>Hostname</th><th>Service</th><th>Managed</th></tr></thead>
              <tbody>{tunnel.data.rules.map((r, i) => <tr key={`${r.hostname}-${i}`}><td>{r.hostname || <span className="muted">catch-all</span>}</td><td><code>{r.service}</code></td><td>{r.managed ? <Badge tone="info">Sampanna Cloud</Badge> : <span className="muted">no</span>}</td></tr>)}</tbody>
            </table></div>
          )}
        </Card>
      )}
    </>
  );
}
