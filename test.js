// Smoke test: node test.js
// relay (opaque payloads), 2-person rooms, late-joiner replay, proxy safety/limits, m3u8 rewrite, M3U parser
const { spawn } = require('child_process'), http = require('http'), fs = require('fs'), assert = require('assert');
const wait = ms => new Promise(r => setTimeout(r, ms));
const srv = (port, env = {}) => spawn('node', ['server.js'], { env: { ...process.env, PORT: port, ...env }, cwd: __dirname });
// open an event stream; resolves once the server has answered
const open = (port, id, qs = '') => new Promise(ok => {
  const got = [];
  const req = http.get(`http://localhost:${port}/events?r=t&id=${id}${qs}`, res => {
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
const p4 = srv(3994), p3 = srv(3995, { RELAY_FILE: '/tmp/relay-test.json' }), p1 = srv(3999, { RELAY_FILE: '/nonexistent' }), p2 = srv(3996, { ALLOW_LOCAL: 1, PROXY_MB: 0.004 }); // p2 may reach localhost; its room cap is ~4 KB
 
(async () => {
  await wait(600);
  // relay: the server only sees { t, c } and never echoes to the sender
  const a = await open(3999, 'a'), b = await open(3999, 'b');
  await post('a', { t: 'load', c: 'L1' }); await post('a', { t: 'play', c: 'P1' }); await wait(100);
  assert(b.got.some(m => m.t === 'load' && m.c === 'L1') && b.got.some(m => m.t === 'play' && m.c === 'P1'), 'relay');
  assert(!a.got.some(m => m.t === 'play'), 'no echo to sender');
  await post('a', { t: 'subs', c: 'S1' }); await post('a', { t: 'queue', c: 'Q1' }); await post('a', { t: 'pl', c: 'PL1' }); await post('a', { t: 'wait', c: 'W1' }); await post('a', { t: 'turn', c: 'T1' }); await post('a', { t: 'typing', c: 'Y1' }); await wait(100);
  assert(['subs', 'queue', 'pl', 'wait', 'turn', 'typing'].every(t => b.got.some(m => m.t === t)), 'all types relayed');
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
 
  // host, roster, kick, password. The host is proven by a secret token (ht), never by the public id that every message carries.
  const rq = (path, body) => fetch(`http://localhost:3994${path}`, { method: 'POST', body }).then(r => r.status);
  const last = c => [...c.got].reverse().find(m => m.t === 'n');
  const h = await open(3994, 'h', '&ht=HT1'), g = await open(3994, 'g', '&ht=HT2'); await wait(150);
  assert(last(h).host === 'h' && last(g).host === 'h', 'first one in is the host');
  assert(last(h).peers.find(p => p.id === 'g').ip, 'host sees addresses');
  assert(last(g).peers.every(p => !('ip' in p)), 'guest sees no addresses');
  assert.equal(await rq('/kick?r=t&id=g&ht=HT2&to=h'), 403, 'guest cannot kick');
  assert.equal(await rq('/kick?r=t&id=h&ht=NOPE&to=g'), 403, 'knowing the host id is not enough');
  assert.equal(await rq('/lock?r=t&id=g&ht=HT2', '{"pw":"x"}'), 403, 'guest cannot set a password');
  assert.equal(await rq('/kick?r=t&id=h&ht=HT1&to=g'), 204, 'host kicks');
  await wait(150); assert(g.got.some(m => m.t === 'kicked'), 'kicked person is told');
  assert.equal(last(h).n, 1, 'seat freed');
  assert.equal((await open(3994, 'g2', '&ht=HT2')).status, 403, 'kicked browser cannot come back');
  assert.equal(await rq('/lock?r=t&id=h&ht=HT1', '{"pw":"PROOF"}'), 204, 'host sets a password');
  const info = (q) => fetch(`http://localhost:3994/info?r=t${q}`).then(r => r.json());
  assert.deepEqual(await info('&ht=HT3'), { n: 1, locked: true, ok: false, banned: false }, 'info: password needed');
  assert.equal((await open(3994, 's1', '&ht=HT3')).status, 403, 'no password, no entry');
  assert.equal((await open(3994, 's2', '&ht=HT3&pw=WRONG')).status, 403, 'wrong password');
  const s3 = await open(3994, 's3', '&ht=HT3&pw=PROOF'); assert.equal(s3.status, 200, 'right password gets in');
  s3.req.destroy(); await wait(150);
  assert.equal((await open(3994, 's4', '&ht=HT3')).status, 200, 'someone who got in once can reconnect without it');
  assert.equal(await rq('/lock?r=t&id=h&ht=HT1', '{"pw":""}'), 204, 'host removes the password');
  assert.equal((await open(3994, 'x', '&ht=HT9')).status, 403, 'room is full again');   // h + s4

  // relay providers: Cloudflare (POST with a bearer token, fresh login) and Metered (a link), asked once and cached; a dead provider must not break the rest
  let seen = { cf: 0, mt: 0, auth: '', body: '' };
  const fake = http.createServer((q, s) => {
    if (q.method === 'POST' && q.url === '/v1/turn/keys/KID/credentials/generate-ice-servers') { seen.cf++; seen.auth = q.headers.authorization; let b = ''; q.on('data', c => b += c).on('end', () => { seen.body = b;
      s.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ iceServers: [{ urls: ['stun:cf:3478', 'stun:cf:53'] }, { urls: ['turn:cf:3478?transport=udp', 'turn:cf:53?transport=udp', 'turns:cf:443?transport=tcp'], username: 'cfuser', credential: 'cfpass' }] })); }); }
    else if (q.url === '/api/v1/turn/credentials?apiKey=K') { seen.mt++; s.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([{ urls: 'stun:mt:80' }, { urls: 'turn:mt:80', username: 'mu', credential: 'mp' }])); }
    else s.writeHead(404).end();
  }).listen(3990);
  fs.writeFileSync('/tmp/relay-prov.json', JSON.stringify([{ cloudflare: { keyId: 'KID', token: 'TOK' } }, { metered: 'http://localhost:3990/api/v1/turn/credentials?apiKey=K' }, { metered: 'http://localhost:1/dead' }, { urls: 'turn:static:1' }]));
  const p5 = srv(3989, { RELAY_FILE: '/tmp/relay-prov.json', CF_API: 'http://localhost:3990' }); await wait(500);
  await open(3989, 'q');
  const got = await (await fetch('http://localhost:3989/relay?r=t')).json(), urls = got.flatMap(x => x.urls);
  assert(urls.includes('turn:static:1') && urls.includes('turn:mt:80') && urls.includes('turn:cf:3478?transport=udp') && urls.includes('turns:cf:443?transport=tcp'), 'all providers merged: ' + urls);
  assert(!urls.some(w => /:53(\?|$)/.test(w)), 'port 53 removed');
  assert(got.some(x => x.username === 'cfuser' && x.credential === 'cfpass'), 'cloudflare login passed through');
  assert.equal(seen.auth, 'Bearer TOK', 'cloudflare asked with the token'); assert.equal(JSON.parse(seen.body).ttl, 86400, 'ttl sent');
  await fetch('http://localhost:3989/relay?r=t'); assert.deepEqual([seen.cf, seen.mt], [1, 1], 'providers asked once, then cached');
  p5.kill(); fake.close();

  // M3U parser, pulled straight out of index.html
  const parseM3u = new Function(fs.readFileSync(__dirname + '/index.html', 'utf8').match(/\/\/ M3U-START([\s\S]*?)\/\/ M3U-END/)[1] + ';return parseM3u')();
  const L = parseM3u('#EXTM3U\n#EXTINF:-1 tvg-name="A, B" group-title="News, UK",BBC, One\nhttp://x/1.m3u8\n#EXTVLCOPT:foo\n#EXTINF:-1,Plain\nhttps://x/2\njunk\n#EXTINF:-1,Bad\nrtmp://x/3\n');
  assert.deepEqual(L.map(c => [c.name, c.group, c.url]), [['BBC, One', 'News, UK', 'http://x/1.m3u8'], ['Plain', '', 'https://x/2']], 'm3u parser');
  console.log('ok');
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => { p1.kill(); p2.kill(); p3.kill(); p4.kill(); up.close(); process.exit(process.exitCode); });
