// Watch-party relay: SSE down, POST up, plus a small guarded proxy. Zero dependencies. Run: node server.js
const http = require('http'), fs = require('fs'), dns = require('dns/promises'), crypto = require('crypto'), { Readable } = require('stream');
const page = fs.readFileSync(__dirname + '/index.html');
const rooms = new Map(); // room -> { peers: Map(id -> res), px, load, subs, queue, pl, state }. Payloads are end-to-end encrypted: we only ever hold ciphertext.
// who: id -> { k, ip }. k is a secret each browser tab keeps; the first k to open a room is its host (hostK). ban holds removed addresses and tabs.
const newRoom = hostK => ({ peers: new Map(), who: new Map(), hostK, ban: new Set(), fails: new Map(), px: { n: 0, bytes: 0 } });
const TYPES = new Set(['hello', 'load', 'play', 'pause', 'wait', 'pos', 'subs', 'queue', 'pl', 'chat', 'react', 'voice', 'offer', 'answer', 'ice', 'turn', 'typing']);
const PROXY_CAP = (+process.env.PROXY_MB || 20480) * 1048576; // per room, per session

const bcast = (room, m, except) => {
  for (const [id, res] of room.peers) if (id !== except) res.write('data: ' + JSON.stringify(m) + '\n\n');
};

// --- people: addresses, host powers, room password ---
// ponytail: the address is the last X-Forwarded-For entry our proxy added (PROXY_HOPS=2 behind two proxies). Exposed directly, a client could fake its own address, which only changes its own display and ban.
const ipOf = req => {
  const c = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
  return (c[c.length - (+process.env.PROXY_HOPS || 1)] || req.socket.remoteAddress || '?').replace(/^::ffff:/, '').replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1');
};
const kOf = u => (u.searchParams.get('k') || '').slice(0, 64), pOf = u => u.searchParams.get('p') || '';
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
// 200 = may sit down, 401 = password needed or wrong, 403 = removed, 429 = too many wrong passwords. ponytail: the ban is by address and tab, so a shared address or a new device gets around it; the password is the stronger lock.
const admit = (room, id, k, p, ip) => {
  if (k && k === room.hostK) return 200;                          // the host is never locked out of their own room
  if (room.ban.has(ip) || room.ban.has(k)) return 403;
  if (!room.pw || (k && (room.who.get(id) || {}).k === k)) return 200;   // no password, or already seated (a reconnect)
  const f = room.fails.get(ip), live = f && Date.now() < f.t;
  if (live && f.n >= 8) return 429;
  if (p && same(p, room.pw)) return 200;
  if (p) room.fails.set(ip, { n: (live ? f.n : 0) + 1, t: Date.now() + 6e5 });
  return 401;
};
// everyone gets the list of who is here; only the host's copy carries addresses
const roster = room => {
  const host = id => !!room.hostK && room.who.get(id).k === room.hostK;
  for (const [to, res] of room.peers) {
    const peers = [...room.peers.keys()].map(id => ({ id, host: host(id), ...(host(to) && { ip: room.who.get(id).ip }) }));
    res.write('data: ' + JSON.stringify({ t: 'room', peers, locked: !!room.pw }) + '\n\n');
  }
};

// --- voice relay (TURN) from a provider: Cloudflare or Metered. Fetched here so an account secret never reaches a browser.
// CF_TURN_KEY_ID + CF_TURN_API_TOKEN (Cloudflare Realtime TURN)  or  METERED_URL (the full .../api/v1/turn/credentials?apiKey=... link)
let rc = { at: 0, v: null };
const provider = async () => {
  const { CF_TURN_KEY_ID: id, CF_TURN_API_TOKEN: tok, METERED_URL: mt } = process.env;
  if (!(id && tok) && !mt) return null;
  if (rc.v && Date.now() - rc.at < 36e5) return rc.v;           // credentials last 24 h, so an hour of caching is safe
  const signal = AbortSignal.timeout(8000);
  let list;
  if (id && tok) {
    const r = await fetch(`${process.env.CF_TURN_API || 'https://rtc.live.cloudflare.com'}/v1/turn/keys/${encodeURIComponent(id)}/credentials/generate-ice-servers`,
      { method: 'POST', headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: '{"ttl":86400}', signal });
    if (!r.ok) throw new Error('cloudflare ' + r.status);
    list = (await r.json()).iceServers;
  } else {
    const r = await fetch(mt, { signal });
    if (!r.ok) throw new Error('metered ' + r.status);
    list = await r.json();
  }
  // Cloudflare's port 53 is blocked in browsers and only slows ICE down
  const v = [].concat(list).map(s => ({ ...s, urls: [].concat(s.urls).filter(u => !/:53(\?|$)/.test(u)) })).filter(s => s.urls.length);
  if (!v.length) throw new Error('no servers returned');
  return rc = { at: Date.now(), v }, v;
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

  if (u.pathname === '/relay') { // default voice relay (TURN): a provider (above) if configured, else relay.json. Only for live rooms. ponytail: anyone who opens a room can read it, so use a throwaway free-tier login
    if (!rooms.has(r)) return res.writeHead(403).end();
    const J = { 'content-type': 'application/json', 'cache-control': 'no-store' };
    const file = () => fs.readFile(process.env.RELAY_FILE || __dirname + '/relay.json', (err, d) => err ? res.writeHead(404).end() : res.writeHead(200, J).end(d));
    return provider().then(v => v ? res.writeHead(200, J).end(JSON.stringify(v)) : file(), e => (console.error('relay provider:', e.message), file()));
  }

  if (u.pathname === '/lock') { // GET: is the room locked, and would this person get in (code as in admit). POST: the host sets or clears the password
    const room = rooms.get(r), k = kOf(u), p = pOf(u);
    if (req.method === 'POST') {
      if (!room || !k || k !== room.hostK) return res.writeHead(403).end();
      if (!/^([\w-]{43})?$/.test(p)) return res.writeHead(400).end();
      room.pw = p || null; roster(room);
      return res.writeHead(204).end();
    }
    return res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ locked: !!(room && room.pw), code: room ? admit(room, id, k, p, ipOf(req)) : 200 }));
  }

  if (u.pathname === '/kick' && req.method === 'POST') { // host only: remove someone and keep their address and browser tab out
    const room = rooms.get(r), k = kOf(u), who = u.searchParams.get('who'), w = room && room.who.get(who);
    if (!room || !k || k !== room.hostK) return res.writeHead(403).end();
    if (!w || w.k === room.hostK) return res.writeHead(404).end();
    const t = room.peers.get(who);
    if (w.ip !== room.hostIp) room.ban.add(w.ip);   // not when they share an address with the host (same home network)
    if (w.k) room.ban.add(w.k);
    room.peers.delete(who); room.who.delete(who);
    t.write('data: {"t":"kicked"}\n\n'); t.end();
    bcast(room, { t: 'n', n: room.peers.size }); roster(room);
    return res.writeHead(204).end();
  }

  if (u.pathname === '/events') {
    if (!r || !id || r.length > 64) return res.writeHead(400).end();
    const k = kOf(u), ip = ipOf(req);
    const room = rooms.get(r) || rooms.set(r, newRoom(k)).get(r);
    if ((room.who.get(id) || {}).k && room.who.get(id).k !== k) return res.writeHead(403).end(); // that seat belongs to another tab
    const code = admit(room, id, k, pOf(u), ip);
    if (code !== 200) return res.writeHead(code).end();
    if (room.peers.size >= 2 && !room.peers.has(id)) return res.writeHead(403).end(); // two people per room
    clearTimeout(room.gone);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
    room.peers.set(id, res); room.who.set(id, { k, ip });
    if (k && k === room.hostK) room.hostIp = ip;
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
    bcast(room, { t: 'n', n: room.peers.size });
    roster(room);
    const ka = setInterval(() => res.write(':\n\n'), 25000);
    req.on('close', () => {
      clearInterval(ka);
      if (room.peers.get(id) !== res) return; // a reconnect already replaced this connection
      room.peers.delete(id); room.who.delete(id);
      if (room.peers.size) { bcast(room, { t: 'n', n: room.peers.size }); roster(room); }
      else if (room.pw) room.gone = setTimeout(() => rooms.get(r) === room && !room.peers.size && rooms.delete(r), 6e4); // a locked room survives the host's page reload; ponytail: a server restart still opens it
      else rooms.delete(r);
    });
  } else if (u.pathname === '/send' && req.method === 'POST') {
    const room = rooms.get(r);
    if (!room) return res.writeHead(404).end();
    const w = room.who.get(id);
    if (!w || (w.k && w.k !== kOf(u))) return res.writeHead(403).end(); // only someone seated in the room can speak into it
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
}).listen(process.env.PORT || 3000, process.env.HOST || '0.0.0.0', () => console.log(`Up on ${process.env.HOST || '0.0.0.0'}:${process.env.PORT || 3000}`)); // localhost only; the tunnel/port forward reaches it from there
