// Minimal Cloudflare API for tests: accounts, one tunnel config, zones and DNS records, in memory.
import http from 'node:http';

const ACCOUNT = 'a'.repeat(32);
const TUNNEL = '11111111-2222-3333-4444-555555555555';
export const TOKEN = 'test-token-0123456789abcdef';

export function startFakeCloudflare({ zones = [] } = {}) {
  const st = { zones: new Map(), records: new Map(), ingress: [{ hostname: 'panel.gyannportal.com', service: 'http://localhost:2026' }, { service: 'http_status:404' }], failDns: false, tunnel: TUNNEL };
  let seq = 1;
  const addZone = (name, status) => {
    const id = `zone${seq += 1}`;
    st.zones.set(id, { id, name, status, name_servers: ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'] });
    st.records.set(id, []);
    return st.zones.get(id);
  };
  zones.forEach((z) => addZone(z, 'active'));
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    const url = new URL(req.url, 'http://x');
    const send = (result, code = 200, errors = []) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify({ success: code < 400, result, errors })); };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(null, 403, [{ code: 9109, message: 'Invalid access token' }]);
    const p = url.pathname;
    if (p === '/accounts') return send([{ id: ACCOUNT, name: 'Main' }]);
    if (p === `/accounts/${ACCOUNT}/cfd_tunnel`) return send([{ id: TUNNEL, name: 'kapil-server', status: 'healthy' }, { id: TUNNEL.replace(/^1/, '9'), name: 'old', status: 'down' }]);
    if (p === `/accounts/${ACCOUNT}/cfd_tunnel/${TUNNEL}/configurations`) {
      if (req.method === 'PUT') { await new Promise((r) => setTimeout(r, 20)); st.ingress = body.config.ingress; }
      return send({ config: { ingress: st.ingress } });
    }
    if (p === '/zones' && req.method === 'GET') return send([...st.zones.values()].filter((z) => !url.searchParams.get('name') || z.name === url.searchParams.get('name')));
    if (p === '/zones') return send(addZone(body.name, 'pending'));
    const m = /^\/zones\/([^/]+)(?:\/(dns_records|activation_check)(?:\/([^/]+))?)?$/.exec(p);
    const z = m && st.zones.get(m[1]);
    if (!z) return send(null, 404, [{ code: 1001, message: 'Invalid zone identifier' }]);
    if (!m[2]) { if (req.method === 'DELETE') st.zones.delete(z.id); return send(z); }
    if (m[2] === 'activation_check') return send({ id: z.id });
    const recs = st.records.get(z.id);
    if (req.method === 'POST') {
      if (st.failDns) return send(null, 400, [{ code: 1, message: 'DNS is down' }]);
      const r = { id: `rec${seq += 1}`, ...body };
      recs.push(r);
      return send(r);
    }
    if (m[3]) {
      const i = recs.findIndex((r) => r.id === m[3]);
      if (i < 0) return send(null, 404);
      return send(req.method === 'DELETE' ? recs.splice(i, 1)[0] : recs[i]);
    }
    return send(recs.filter((r) => !url.searchParams.get('name') || r.name === url.searchParams.get('name')));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, st, zone: (n) => [...st.zones.values()].find((x) => x.name === n), recordsOf: (n) => st.records.get([...st.zones.values()].find((x) => x.name === n)?.id), close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) })));
}
