// Smoke test: node test.js
// relay (opaque payloads), 2-person rooms, late-joiner replay, proxy safety/limits, m3u8 rewrite, M3U parser
const { spawn } = require('child_process'), http = require('http'), fs = require('fs'), assert = require('assert');
const wait = ms => new Promise(r => setTimeout(r, ms));
const srv = (port, env = {}) => spawn('node', ['server.js'], { env: { ...process.env, PORT: port, ...env }, cwd: __dirname });
// open an event stream; resolves once the server has answered
const open = (port, id) => new Promise(ok => {
  const got = [];
  const req = http.get(`http://localhost:${port}/events?r=t&id=${id}`, res => {
    res.on('data', d => d.toString().split('\n').filter(l => l.startsWith('data:')).forEach(l => got.push(JSON.parse(l.slice(5)))));
    ok({ got, req, status: res.statusCode });
  });
});
const post = (id, m) => new Promise(r => http.request(`http://localhost:3999/send?r=t&id=${id}`, { method: 'POST' }, r).end(JSON.stringify(m))).then(r => r.statusCode);
const px = (port, u, room = 't') => fetch(`http://localhost:${port}/proxy?r=${room}&u=${encodeURIComponent(u)}`);
 
const up = http.createServer((q, s) => {
  if (q.url === '/a.m3u8') s.writeHead(200, { 'content-type': 'application/octet-stream' }).end('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:4,\nseg.ts\n');
  else if (q.url === '/seg.ts') s.writeHead(200, { 'content-type': 'video/mp2t' }).end(Buffer.from([1, 2, 3, 4]));
  else if (q.url === '/big') s.writeHead(200).end(Buffer.alloc(5000));
  else if (q.url === '/list.m3u') s.writeHead(200).end('#EXTM3U\n#EXTINF:-1 group-title="News",CNN\nhttp://example.com/cnn.m3u8\n');
  else s.writeHead(404).end();
}).listen(3997);
// mock Cloudflare + Metered: counts calls so the cache can be checked
const calls = { cf: 0, mt: 0 };
const mock = http.createServer((q, s) => {
  if (q.method === 'POST' && q.url === '/v1/turn/keys/kid/credentials/generate-ice-servers') {
    if (q.headers.authorization !== 'Bearer tok') return s.writeHead(401).end();
    calls.cf++;
    return s.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ iceServers: [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:53'] },
      { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turn:turn.cloudflare.com:53?transport=udp', 'turns:turn.cloudflare.com:5349?transport=tcp', 'turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'c' }] }));
  }
  if (q.url === '/m?apiKey=K') { calls.mt++; return s.writeHead(200).end(JSON.stringify([{ urls: 'stun:stun.relay.metered.ca:80' }, { urls: 'turn:global.relay.metered.ca:80', username: 'mu', credential: 'mc' }])); }
  s.writeHead(404).end();
}).listen(3983);
const p4 = srv(3984, {}), p5 = srv(3982, { CF_TURN_API: 'http://localhost:3983', CF_TURN_KEY_ID: 'kid', CF_TURN_API_TOKEN: 'tok' }),
  p6 = srv(3981, { METERED_URL: 'http://localhost:3983/m?apiKey=K' }), p7 = srv(3980, { CF_TURN_API: 'http://localhost:3983', CF_TURN_KEY_ID: 'kid', CF_TURN_API_TOKEN: 'wrong', RELAY_FILE: '/tmp/relay-test.json' });
const p3 = srv(3995, { RELAY_FILE: '/tmp/relay-test.json' }), p1 = srv(3999, { RELAY_FILE: '/nonexistent' }), p2 = srv(3996, { ALLOW_LOCAL: 1, PROXY_MB: 0.004 }); // p2 may reach localhost; its room cap is ~4 KB
 
(async () => {
  await wait(600);
  // relay: the server only sees { t, c } and never echoes to the sender
  const a = await open(3999, 'a'), b = await open(3999, 'b');
  await post('a', { t: 'load', c: 'L1' }); await post('a', { t: 'play', c: 'P1' }); await wait(100);
  assert(b.got.some(m => m.t === 'load' && m.c === 'L1') && b.got.some(m => m.t === 'play' && m.c === 'P1'), 'relay');
  assert(!a.got.some(m => m.t === 'play'), 'no echo to sender');
  await post('a', { t: 'subs', c: 'S1' }); await post('a', { t: 'queue', c: 'Q1' }); await post('a', { t: 'pl', c: 'PL1' }); await post('a', { t: 'wait', c: 'W1' }); await post('a', { t: 'turn', c: 'T1' }); await wait(100);
  assert(['subs', 'queue', 'pl', 'wait', 'turn'].every(t => b.got.some(m => m.t === t)), 'all types relayed');
  assert.equal(await post('a', { t: 'evil', c: 'x' }), 400, 'unknown type refused');
  assert.equal(await post('a', { t: 'chat', c: 5 }), 400, 'non-string payload refused');
 
  // two people per room
  assert.equal((await open(3999, 'c')).status, 403, 'third person refused');
  b.req.destroy(); await wait(150);
  const c = await open(3999, 'c'); assert.equal(c.status, 200, 'seat freed when someone leaves'); await wait(100);
  assert(['pl', 'queue', 'subs', 'load'].every(t => c.got.some(m => m.t === t)), 'late joiner replay');
  assert(c.got.some(m => m.t === 'play' && m.c === 'P1' && m.age >= 0), 'late joiner gets state + age');
 
  // default relay: live room only, served from the file, 404 when there is none
  fs.writeFileSync('/tmp/relay-test.json', '[{"urls":"turn:x:1"}]');
  const rl = (port, room) => fetch(`http://localhost:${port}/relay?r=${room}`);
  assert.equal((await rl(3996, 'nope')).status, 403, 'relay needs a live room');
  assert.equal((await rl(3999, 't')).status, 404, 'no relay file, no relay');
  await open(3995, 'z'); assert.deepEqual(await (await rl(3995, 't')).json(), [{ urls: 'turn:x:1' }], 'relay served');

  // proxy
  await open(3996, 'x');
  assert.equal((await px(3999, 'http://localhost:3997/seg.ts')).status, 502, 'private addresses blocked');
  assert.equal((await px(3996, 'http://localhost:3997/seg.ts', 'nope')).status, 403, 'needs a live room');
  const m3 = await (await px(3996, 'http://localhost:3997/a.m3u8')).text();
  assert(m3.includes(encodeURIComponent('http://localhost:3997/seg.ts')) && m3.includes(encodeURIComponent('http://localhost:3997/key.bin')), 'manifest rewritten');
  assert.deepEqual([...Buffer.from(await (await px(3996, 'http://localhost:3997/seg.ts')).arrayBuffer())], [1, 2, 3, 4], 'segment passthrough');
  assert((await (await px(3996, 'http://localhost:3997/list.m3u')).text()).includes('http://example.com/cnn.m3u8'), 'channel list untouched');
  assert.equal((await (await px(3996, 'http://localhost:3997/big')).arrayBuffer()).byteLength, 5000, 'big file served');
  assert.equal((await px(3996, 'http://localhost:3997/seg.ts')).status, 429, 'room data cap enforced');
 
  // M3U parser, pulled straight out of index.html
  const parseM3u = new Function(fs.readFileSync(__dirname + '/index.html', 'utf8').match(/\/\/ M3U-START([\s\S]*?)\/\/ M3U-END/)[1] + ';return parseM3u')();
  const L = parseM3u('#EXTM3U\n#EXTINF:-1 tvg-name="A, B" group-title="News, UK",BBC, One\nhttp://x/1.m3u8\n#EXTVLCOPT:foo\n#EXTINF:-1,Plain\nhttps://x/2\njunk\n#EXTINF:-1,Bad\nrtmp://x/3\n');
  assert.deepEqual(L.map(c => [c.name, c.group, c.url]), [['BBC, One', 'News, UK', 'http://x/1.m3u8'], ['Plain', '', 'https://x/2']], 'm3u parser');
  // ---- people: roster, typing, host powers, password ----
  const H = '1'.repeat(43), W = '2'.repeat(43);
  const join = (room, id, k, p = '', ip = '') => new Promise(ok => {
    const got = [], req = http.get(`http://localhost:3984/events?r=${room}&id=${id}&k=${k}&p=${p}`, { headers: ip ? { 'x-forwarded-for': ip } : {} }, res => {
      res.on('data', d => d.toString().split('\n').filter(l => l.startsWith('data:')).forEach(l => got.push(JSON.parse(l.slice(5)))));
      ok({ got, req, status: res.statusCode, closed: new Promise(c => res.on('close', c)) });
    });
  });
  const hit = (path, method = 'GET') => fetch('http://localhost:3984' + path, { method }).then(r => r.status);
  const peek = path => fetch('http://localhost:3984' + path).then(r => r.json());
  const last = (c, t) => c.got.filter(m => m.t === t).pop();
  const host = await join('h', 'H', 'hostk', '', '1.1.1.1'), guest = await join('h', 'G', 'gk', '', '2.2.2.2'); await wait(150);
  const hr = last(host, 'room'), gr = last(guest, 'room');
  assert.deepEqual(hr.peers.map(p => [p.id, p.host, p.ip]), [['H', true, '1.1.1.1'], ['G', false, '2.2.2.2']], 'host sees everyone, with addresses');
  assert(gr.peers.every(p => !('ip' in p)) && gr.peers.find(p => p.id === 'G').host === false, 'guest sees no addresses and is not host');
  const sendAs = (id, k, m) => fetch(`http://localhost:3984/send?r=h&id=${id}&k=${k}`, { method: 'POST', body: JSON.stringify(m) }).then(r => r.status);
  assert.equal(await sendAs('G', 'gk', { t: 'typing', c: 'x' }), 204); await wait(100);
  assert(host.got.some(m => m.t === 'typing' && m.from === 'G') && !guest.got.some(m => m.t === 'typing'), 'typing reaches only the partner');
  assert.equal(await sendAs('G', 'stolen', { t: 'chat', c: 'x' }), 403, 'someone else cannot speak with a seat that is not theirs');
  assert.equal(await join('h', 'G', 'other', '', '3.3.3.3').then(c => c.status), 403, 'cannot take over a connected seat with another tab');

  // only the host can remove people, and removal sticks
  assert.equal(await hit('/kick?r=h&k=gk&who=H', 'POST'), 403, 'guest cannot remove');
  assert.equal(await hit('/kick?r=h&k=&who=G', 'POST'), 403, 'no token, no power');
  assert.equal(await hit('/kick?r=h&k=hostk&who=H', 'POST'), 404, 'host cannot remove themselves');
  assert.equal(await hit('/kick?r=h&k=hostk&who=G', 'POST'), 204); await wait(100);
  assert(guest.got.some(m => m.t === 'kicked'), 'removed person is told'); await guest.closed;
  assert.equal(last(host, 'room').peers.length, 1, 'roster updated');
  assert.equal((await join('h', 'G2', 'gk', '', '9.9.9.9')).status, 403, 'same browser tab stays out');
  assert.equal((await join('h', 'G3', 'fresh', '', '2.2.2.2')).status, 403, 'same address stays out');
  assert.equal(await sendAs('G', 'gk', { t: 'chat', c: 'x' }), 403, 'removed person cannot send');
  const g4 = await join('h', 'G4', 'newtab', '', '4.4.4.4'); assert.equal(g4.status, 200, 'a different person is fine'); g4.req.destroy(); await wait(150);

  // password: only host sets it, the check value is format-checked, wrong guesses are limited
  assert.equal(await hit(`/lock?r=h&k=gk&p=${W}`, 'POST'), 403, 'guest cannot lock');
  assert.equal(await hit('/lock?r=h&k=hostk&p=short', 'POST'), 400, 'bad check value refused');
  assert.equal(await hit(`/lock?r=h&k=hostk&p=${W}`, 'POST'), 204);
  const code = (id, k, p, ip) => peek(`/lock?r=h&id=${id}&k=${k}&p=${p}`).then(j => j.code);
  assert.equal((await peek('/lock?r=h')).locked, true);
  assert.equal(await code('Y', 'yk', ''), 401, 'password needed');
  assert.equal(await code('Y', 'yk', H), 401, 'wrong password');
  assert.equal(await code('X', 'hostk', ''), 200, 'host bypasses their own lock');
  assert.equal((await join('h', 'Y', 'yk', H)).status, 401, 'events refuses a wrong password too');
  const y = await join('h', 'Y', 'yk', W); assert.equal(y.status, 200, 'right password gets in');
  assert.equal(await code('Y', 'yk', ''), 200, 'a seated person can reconnect without it');
  assert.equal(last(host, 'room').locked, true, 'roster says locked');
  assert.equal(await hit('/lock?r=h&k=hostk&p=', 'POST'), 204); assert.equal(await code('Z', 'zk', ''), 200, 'unlocking opens the room'); y.req.destroy(); await wait(100);
  await hit(`/lock?r=h&k=hostk&p=${W}`, 'POST');
  for (let i = 0; i < 8; i++) await fetch(`http://localhost:3984/lock?r=h&id=B&k=bk&p=${'3'.repeat(42)}${i}`, { headers: { 'x-forwarded-for': '8.8.8.8' } });
  assert.equal((await fetch(`http://localhost:3984/lock?r=h&id=B&k=bk&p=${W}`, { headers: { 'x-forwarded-for': '8.8.8.8' } }).then(r => r.json())).code, 429, 'guessing is rate limited, even with the right password');
  // a locked room survives everyone leaving for a moment (host reload); an open room does not
  host.req.destroy(); await wait(200);
  assert.equal((await peek('/lock?r=h')).locked, true, 'lock survives the host reloading');
  const o = await join('open', 'o', 'ok'); o.req.destroy(); await wait(150);
  assert.equal((await peek('/lock?r=open')).locked, false);
  assert.equal((await join('open', 'o2', 'ok2')).status, 200, 'open room is simply recreated');

  // voice relay providers
  const relay = async port => { await open(port, 'z'); return (await fetch(`http://localhost:${port}/relay?r=t`)).json(); };
  const cf = await relay(3982); await relay(3982);
  assert.deepEqual(cf.map(x => x.urls), [['stun:stun.cloudflare.com:3478'], ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:5349?transport=tcp', 'turns:turn.cloudflare.com:443?transport=tcp']], 'cloudflare: port 53 dropped, 5349 kept');
  assert.equal(cf[1].username + cf[1].credential, 'uc'); assert.equal(calls.cf, 1, 'cloudflare credentials are cached');
  const mt = await relay(3981); assert.deepEqual(mt.map(x => x.urls), [['stun:stun.relay.metered.ca:80'], ['turn:global.relay.metered.ca:80']]); assert.equal(mt[1].username, 'mu');
  assert.deepEqual(await relay(3980), [{ urls: 'turn:x:1' }], 'a failing provider falls back to relay.json');
  console.log('ok');
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => { p1.kill(); p2.kill(); p3.kill(); p4.kill(); p5.kill(); p6.kill(); p7.kill(); up.close(); mock.close(); process.exit(process.exitCode); });
