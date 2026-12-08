// Watch-party relay: SSE down, POST up, plus a small guarded proxy. Zero dependencies. Run: node server.js
const http = require('http'), fs = require('fs'), dns = require('dns/promises'), { Readable } = require('stream');
const page = fs.readFileSync(__dirname + '/index.html');
const rooms = new Map(); // room -> { peers: Map(id -> res), px, load, subs, queue, pl, state }. Payloads are end-to-end encrypted: we only ever hold ciphertext.
const { timingSafeEqual } = require('crypto');
// hts: id -> secret browser token (never sent to anyone). The host is whoever holds hostToken: the first one in. allowed: tokens that got in, so a reconnect needs no password. banned: kicked tokens.
const newRoom = () => ({ peers: new Map(), px: { n: 0, bytes: 0 }, ips: new Map(), hts: new Map(), allowed: new Set(), banned: new Set(), hostToken: null, lock: null });
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const isHost = (room, ht) => !!room && !!room.hostToken && same(ht, room.hostToken);
// ponytail: behind a tunnel the real address is in x-forwarded-for; anyone reaching the server directly can fake it, and only the host ever sees it
const ipOf = req => ((req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '').replace(/^::ffff:/, '');
const TYPES = new Set(['hello', 'load', 'play', 'pause', 'wait', 'pos', 'subs', 'queue', 'pl', 'chat', 'react', 'voice', 'offer', 'answer', 'ice', 'turn', 'typing']);
const PROXY_CAP = (+process.env.PROXY_MB || 20480) * 1048576; // per room, per session

// who is in the room; only the host's copy carries addresses
const roster = room => {
  const hostId = [...room.hts].find(([, h]) => h === room.hostToken);
  for (const [id, res] of room.peers) {
    const me = isHost(room, room.hts.get(id));
    res.write('data: ' + JSON.stringify({ t: 'n', n: room.peers.size, host: hostId ? hostId[0] : null, locked: !!room.lock, peers: [...room.peers.keys()].map(p => me ? { id: p, ip: room.ips.get(p) } : { id: p }) }) + '\n\n');
  }
};
// --- voice relay: plain ICE servers from relay.json, plus providers that hand out fresh logins (asked from here, so their secret never reaches a browser) ---
const CF = process.env.CF_API || 'https://rtc.live.cloudflare.com';
async function fromProvider(p) {
  if (p.cloudflare) { // https://developers.cloudflare.com/realtime/turn/generate-credentials/
    const c = p.cloudflare, r = await fetch(`${CF}/v1/turn/keys/${encodeURIComponent(c.keyId)}/credentials/generate-ice-servers`, { method: 'POST', signal: AbortSignal.timeout(8000),
      headers: { authorization: 'Bearer ' + c.token, 'content-type': 'application/json' }, body: JSON.stringify({ ttl: c.ttl || 86400 }) });
    if (!r.ok) throw new Error('cloudflare answered ' + r.status);
    return [].concat((await r.json()).iceServers).map(x => ({ ...x, urls: [].concat(x.urls).filter(w => !/:53(\?|$)/.test(w)) })); // browsers block port 53
  }
  const m = p.metered, r = await fetch(typeof m === 'string' ? m : `https://${m.app}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(m.apiKey)}`, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error('metered answered ' + r.status);
  return r.json();
}
const cache = new Map(); // provider logins live for hours: ask again every 10 min (30 s after a failure)
async function viaProvider(p) {
  const key = JSON.stringify(p), hit = cache.get(key);
  if (hit && Date.now() < hit.until) return hit.v;
  let v = [], ttl = 30e3;
  try { v = await fromProvider(p); ttl = 600e3; } catch (e) { console.error('relay provider:', e.message); }   // message has no secrets
  cache.set(key, { v, until: Date.now() + ttl }); return v;
}
async function relayServers() {
  let raw = null; try { raw = JSON.parse(await fs.promises.readFile(process.env.RELAY_FILE || __dirname + '/relay.json')); } catch {}
  const list = [].concat(raw || []);
  if (process.env.CF_TURN_KEY_ID && process.env.CF_TURN_TOKEN) list.push({ cloudflare: { keyId: process.env.CF_TURN_KEY_ID, token: process.env.CF_TURN_TOKEN } });
  if (process.env.METERED_URL) list.push({ metered: process.env.METERED_URL });
  return (await Promise.all(list.map(p => p.cloudflare || p.metered ? viaProvider(p) : [p]))).flat();
}

const bcast = (room, m, except) => {
  for (const [id, res] of room.peers) if (id !== except) res.write('data: ' + JSON.stringify(m) + '\n\n');
};

// --- proxy: reaches streams/playlists/APIs that block CORS or are plain http. Only for live rooms. ---
const priv = a => /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::1?$|f[cd]|fe[89ab]|::ffff:)/i.test(a);

async function fetchSafe(t, headers, signal, hops = 0) {
  const x = new URL(t);
  if (!/^https?:$/.test(x.protocol)) throw new Error('scheme');
  // ponytail: DNS is checked here and again inside fetch, so a rebinding host could slip past; pin the IP if this ever goes public
  if (!process.env.ALLOW_LOCAL && priv((await dns.lookup(x.hostname)).address)) throw new Error('private');
  const r = await fetch(x, { headers, redirect: 'manual', signal });
  const loc = r.headers.get('location');
  if (r.status >= 300 && r.status < 400 && loc && hops < 5) return fetchSafe(new URL(loc, x).href, headers, signal, hops + 1);
  return [r, x];
}

// point every URL in an HLS manifest back through the proxy
const rewrite = (text, base, room) => text.split('\n').map(l => {
  l = l.trim();
  const P = s => /^data:/i.test(s) ? s : `/proxy?r=${room}&u=${encodeURIComponent(new URL(s, base).href)}`;
  if (!l) return l;
  return l[0] === '#' ? l.replace(/URI="([^"]*)"/g, (_, s) => `URI="${P(s)}"`) : P(l);
}).join('\n');

async function proxy(req, res, u) {
  const room = u.searchParams.get('r'), t = u.searchParams.get('u');
  const rm = rooms.get(room);
  if (!rm || !t) return res.writeHead(403).end();
  if (rm.px.n >= 12 || rm.px.bytes >= PROXY_CAP) return res.writeHead(429).end(); // too many parallel downloads, or room used up its data
  rm.px.n++;
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 15000);
  res.on('close', () => { rm.px.n--; ac.abort(); });
  try {
    const h = { 'user-agent': 'Mozilla/5.0' };
    if (req.headers.range) h.range = req.headers.range;
    const [r, x] = await fetchSafe(t, h, ac.signal);
    clearTimeout(timer);
    const it = r.body[Symbol.asyncIterator](), first = await it.next();
    const head = { 'content-type': r.headers.get('content-type') || 'application/octet-stream' };
    for (const k of ['content-length', 'content-range', 'accept-ranges']) if (r.headers.get(k)) head[k] = r.headers.get(k);
    // sniff the body, not the content-type: HLS manifests are often served as octet-stream
    if (!first.done && Buffer.from(first.value.subarray(0, 7)).toString() === '#EXTM3U') {
      const parts = [first.value]; let n = first.value.length;
      for (let c; !(c = await it.next()).done;) { parts.push(c.value); if ((n += c.value.length) > 3e7) throw new Error('too big'); }
      rm.px.bytes += n;
      let text = Buffer.concat(parts).toString();
      if (text.includes('#EXT-X-')) text = rewrite(text, x.href, room); // channel lists have no EXT-X tags and pass untouched
      delete head['content-length']; delete head['content-range'];
      return res.writeHead(r.status === 206 ? 200 : r.status, head).end(text);
    }
    res.writeHead(r.status, head);
    Readable.from((async function* () { if (!first.done) { rm.px.bytes += first.value.length; yield first.value; } for (let c; !(c = await it.next()).done;) { rm.px.bytes += c.value.length; yield c.value; } })())
      .on('error', () => res.destroy()).pipe(res);
  } catch { clearTimeout(timer); res.headersSent ? res.destroy() : res.writeHead(502).end(); }
}

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/proxy') return proxy(req, res, u);
  if (u.pathname === '/hls.min.js') // self-hosted player: drop hls.min.js next to this file (read per request, no restart needed)
    return fs.readFile(__dirname + '/hls.min.js', (err, d) => err ? res.writeHead(404).end() : res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'max-age=86400' }).end(d));
  const r = u.searchParams.get('r'), id = u.searchParams.get('id');

  if (u.pathname === '/relay') // default voice relay (TURN/STUN) for live rooms: relay.json and/or env providers. ponytail: anyone who opens a room can read it, so use a throwaway free-tier login
    return !rooms.has(r) ? res.writeHead(403).end() : relayServers().then(l => l.length ? res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(l)) : res.writeHead(404).end());

  const ht = (u.searchParams.get('ht') || id || '').slice(0, 64), pw = (u.searchParams.get('pw') || '').slice(0, 128);
  if (u.pathname === '/info') { // what the join screen needs: is there a password, and would mine get me in
    const room = rooms.get(r);
    return res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ n: room ? room.peers.size : 0, locked: !!(room && room.lock),
      ok: !room || !room.lock || room.allowed.has(ht) || same(pw, room.lock), banned: !!(room && room.banned.has(ht)) }));
  }
  if (u.pathname === '/kick' && req.method === 'POST') { // host only, proven by the secret token, not by the public id
    const room = rooms.get(r), to = u.searchParams.get('to'), t = room && room.peers.get(to);
    if (!isHost(room, ht)) return res.writeHead(403).end();
    if (!t || room.hts.get(to) === room.hostToken) return res.writeHead(404).end();
    const h = room.hts.get(to); room.banned.add(h); room.allowed.delete(h);
    t.write('data: {"t":"kicked"}\n\n'); t.end();
    room.peers.delete(to); room.ips.delete(to); room.hts.delete(to);
    roster(room); return res.writeHead(204).end();
  }
  if (u.pathname === '/lock' && req.method === 'POST') { // host sets or removes the room password; the body is the browser-derived proof, never the password itself
    const room = rooms.get(r); let b = '';
    if (!isHost(room, ht)) return res.writeHead(403).end();
    req.on('data', c => { b += c; if (b.length > 1000) req.destroy(); }).on('end', () => {
      try { const p = JSON.parse(b).pw; room.lock = typeof p === 'string' && p ? p.slice(0, 128) : null; roster(room); res.writeHead(204).end(); } catch { res.writeHead(400).end(); }
    });
    return;
  }

  if (u.pathname === '/events') {
    if (!r || !id || r.length > 64) return res.writeHead(400).end();
    const room = rooms.get(r) || rooms.set(r, newRoom()).get(r);
    if (!room.peers.size && !room.hostToken) { room.hostToken = ht; room.lock = pw || null; } // the first one in is the host, and may set the password
    else if (room.banned.has(ht)) return res.writeHead(403).end();
    else if (room.lock && !room.allowed.has(ht) && !same(pw, room.lock)) return res.writeHead(403).end();
    if (room.peers.size >= 2 && !room.peers.has(id)) return res.writeHead(403).end(); // two people per room
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
    room.peers.set(id, res); room.allowed.add(ht); room.hts.set(id, ht); room.ips.set(id, ipOf(req));
    res.write(':ok\n\n');
    // replay current video + playback position so late joiners catch up
    if (room.pl) res.write('data: ' + JSON.stringify(room.pl) + '\n\n');
    if (room.queue) res.write('data: ' + JSON.stringify(room.queue) + '\n\n');
    if (room.load) res.write('data: ' + JSON.stringify(room.load) + '\n\n');
    if (room.subs) res.write('data: ' + JSON.stringify(room.subs) + '\n\n');
    if (room.state) {
      const { at, ...s } = room.state;
      s.age = Date.now() - at; // the client adds this to the (encrypted) position
      res.write('data: ' + JSON.stringify(s) + '\n\n');
    }
    roster(room);
    const ka = setInterval(() => res.write(':\n\n'), 25000);
    req.on('close', () => {
      clearInterval(ka);
      if (room.peers.get(id) !== res) return; // a reconnect already replaced this connection
      room.peers.delete(id); room.ips.delete(id); room.hts.delete(id);
      if (room.peers.size) roster(room);
      else rooms.delete(r);
    });
  } else if (u.pathname === '/send' && req.method === 'POST') {
    const room = rooms.get(r);
    if (!room) return res.writeHead(404).end();
    let b = '';
    req.on('data', c => { b += c; if (b.length > 3e6) req.destroy(); }).on('end', () => {
      try {
        const e = JSON.parse(b);
        if (!TYPES.has(e.t) || typeof e.c !== 'string') return res.writeHead(400).end();
        const m = { t: e.t, c: e.c, from: id };
        if (m.t === 'load') { room.load = m; room.state = null; room.subs = null; }
        if (m.t === 'subs') room.subs = m;
        if (m.t === 'queue') room.queue = m;
        if (m.t === 'pl') room.pl = m;
        if (m.t === 'play' || m.t === 'pause') room.state = { ...m, at: Date.now() };
        bcast(room, m, id);
      } catch {}
      res.writeHead(204).end();
    });
  } else res.writeHead(200, { 'content-type': 'text/html' }).end(page);
}).listen(process.env.PORT || 3000, process.env.HOST || '127.0.0.1', () => console.log(`Up on ${process.env.HOST || '127.0.0.1'}:${process.env.PORT || 3000}`)); // localhost only; the tunnel/port forward reaches it from there
