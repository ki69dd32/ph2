// Full automatic test: node e2e.js
// Dev-only: npm i -D playwright && npx playwright install chromium. The app itself stays zero-dependency.
// Starts the server, a tiny media server and two real browsers with fake microphones, then checks
// encryption, room cap, chat, sync, buffering, late joiner, queue, subtitles, reactions, Hide my IP,
// and voice in every press order, with real audio measured on the receiving side.
// ponytail: media is generated WAV (needs no codecs or ffmpeg); it exercises the same <video> sync path as mp4.
const { spawn, execFileSync } = require('child_process'), http = require('http'), fs = require('fs'), os = require('os'), assert = require('assert');
const { chromium } = require('playwright');
const SP = 3991, MP = 3992, BASE = `http://localhost:${SP}/`, MEDIA = `http://localhost:${MP}`;
const wait = ms => new Promise(r => setTimeout(r, ms));

const wav = (secs, rate, hz, amp = 12000) => {
  const n = secs * rate, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(2 * Math.PI * hz * i / rate) * amp), 44 + i * 2);
  return b;
};
const files = { '/a.wav': wav(10, 8000, 220), '/b.wav': wav(4, 8000, 330), '/c.wav': wav(10, 8000, 440) };
const media = http.createServer((q, s) => {   // with Range support, like a real file host
  const f = files[q.url.split('?')[0]]; if (!f) return s.writeHead(404).end();
  const m = /bytes=(\d+)-(\d*)/.exec(q.headers.range || ''), h = { 'content-type': 'audio/wav', 'accept-ranges': 'bytes' };
  if (!m) return s.writeHead(200, { ...h, 'content-length': f.length }).end(f);
  const a = +m[1], z = m[2] ? +m[2] : f.length - 1;
  s.writeHead(206, { ...h, 'content-range': `bytes ${a}-${z}/${f.length}`, 'content-length': z - a + 1 }).end(f.subarray(a, z + 1));
}).listen(MP);
const TONE = os.tmpdir() + '/e2e-tone.wav'; fs.writeFileSync(TONE, wav(3, 48000, 440, 16000));   // what the fake microphone "says"

const SRV_RELAY = os.tmpdir() + '/e2e-server-relay.json';   // absent until the step that needs it (the server reads it per request)
let browser, server, cur = null, pass = 0, fail = 0;
const until = async (fn, what, ms = 15000) => {
  const t = Date.now(); let last;
  for (;;) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e.message; }
    if (Date.now() - t > ms) throw new Error('timeout: ' + what + (last ? ' (' + String(last).slice(0, 150) + ')' : ''));
    await wait(150);
  }
};

// two people in one room. first: who joins first. a/b: init scripts (e.g. a saved relay).
async function pair({ first = 'A', a, b } = {}) {
  const errs = [], ctxs = [];
  const mk = async init => {
    const c = await browser.newContext(); ctxs.push(c);
    if (init) await c.addInitScript(init);
    const p = await c.newPage(); p.on('pageerror', e => errs.push(e.message)); return p;
  };
  const A = await mk(a), B = await mk(b);
  await A.goto(BASE); const url = A.url();
  const join = async (p, n) => { if (p !== A) await p.goto(url); await p.fill('#nm', n); await p.click('#go'); };
  for (const [p, n] of first === 'A' ? [[A, 'Ann'], [B, 'Ben']] : [[B, 'Ben'], [A, 'Ann']]) await join(p, n);
  for (const p of [A, B]) await until(() => p.evaluate(() => $('stat').className === 'on'), 'both seated');
  cur = { A, B, errs, url, ctxs, close: () => Promise.all(ctxs.map(c => c.close())) };
  return cur;
}
const ids = async ({ A, B }) => { const [x, y] = [await A.evaluate(() => me), await B.evaluate(() => me)]; return x < y ? { lo: A, hi: B } : { lo: B, hi: A }; };

// real audio is arriving: the receiver's connection reports energy and the <audio> element is playing
const heard = p => p.evaluate(async () => {
  if (!pc) return false;
  let e = 0; (await pc.getStats()).forEach(s => { if (s.type === 'inbound-rtp' && s.kind === 'audio') e = Math.max(e, s.totalAudioEnergy || 0); });
  return e > 0.01 && !$('aud').paused;
});
const pressMic = async p => { await p.click('#mic'); await p.waitForFunction(() => $('mic').textContent === 'Mute', null, { timeout: 8000 }); };
const t = p => p.evaluate(() => v.currentTime), playing = p => p.evaluate(() => !v.paused && v.currentTime > 0.2);
const log = p => p.evaluate(() => $('log').innerText);
const load = async (p, u) => { await p.fill('#u', u); await p.press('#u', 'Enter'); };

async function step(name, fn) {
  if (process.env.ONLY && !new RegExp(process.env.ONLY).test(name)) return;   // ONLY=voice node e2e.js
  cur = null;
  try {
    await fn();
    if (cur && cur.errs.length) throw new Error('page error: ' + cur.errs[0]);
    pass++; console.log('  ok   ' + name);
  } catch (e) {
    fail++; console.log('  FAIL ' + name + '\n       ' + e.message.split('\n')[0]);
    if (cur) for (const [n, p] of [['A', cur.A], ['B', cur.B]]) {
      console.log(`       ${n} chat: ` + (await log(p).catch(() => '?')).replace(/\n+/g, ' | ').slice(0, 400));
      console.log(`       ${n} voice: ` + await p.evaluate(() => pc ? [me, pc.signalingState, pc.iceConnectionState, 'relay=' + relay.length, 'mic=' + !!mic].join(' ') : 'no call yet').catch(() => '?'));
    }
  }
  if (cur) await cur.close().catch(() => {});
}

(async () => {
  execFileSync('node', ['test.js'], { cwd: __dirname, stdio: 'inherit' });   // relay + proxy + parser first
  server = spawn('node', ['server.js'], { env: { ...process.env, PORT: SP, ALLOW_LOCAL: 1, RELAY_FILE: SRV_RELAY }, cwd: __dirname, stdio: 'ignore' });
  await wait(600);
  browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--use-file-for-fake-audio-capture=' + TONE, '--disable-features=WebRtcHideLocalIpsWithMdns'] });

  console.log('privacy');
  await step('server only sees ciphertext; chat both ways', async () => {
    const P = await pair(), seen = [];
    P.A.on('request', r => r.url().includes('/send') && seen.push(r.postData()));
    await P.A.fill('#t', 'secret-hello-123'); await P.A.press('#t', 'Enter');
    await until(async () => (await log(P.B)).includes('secret-hello-123'), 'B got A chat');
    await P.B.fill('#t', 'reply-456'); await P.B.press('#t', 'Enter');
    await until(async () => (await log(P.A)).includes('reply-456'), 'A got B chat');
    const chat = seen.map(JSON.parse).find(m => m.t === 'chat');
    assert(chat && Object.keys(chat).sort().join() === 'c,t', 'envelope is {t,c}');
    assert(!seen.join().includes('secret-hello-123'), 'plaintext leaked');
    const L = await P.A.evaluate(() => LOG.join('\n')), key = await P.A.evaluate(() => secret);
    assert(L.includes('tx chat') && L.includes('rx chat'), 'log records that chat happened');
    assert(!L.includes('secret-hello-123') && !L.includes('reply-456') && !L.includes(key), 'log must not hold chat text or the invite key');
  });
  await step('wrong key cannot read, third person refused', async () => {
    const P = await pair(), c = await P.ctxs[0].newPage();   // same invite, so same key: this one is the 3rd seat
    await c.goto(P.url); await c.fill('#nm', 'Cat'); await c.click('#go');
    await until(async () => (await log(c)).includes('Could not join'), 'third refused');
    await P.close();
    const A = await (await browser.newContext()).newPage(), B = await (await browser.newContext()).newPage();
    await A.goto(BASE); const u = A.url(); await A.fill('#nm', 'a'); await A.click('#go');
    await B.goto(u.replace(/\.[\w-]+$/, '.' + 'x'.repeat(22))); await B.reload(); await B.fill('#nm', 'b'); await B.click('#go');
    await until(() => A.evaluate(() => $('stat').className === 'on'), 'seated');
    await A.fill('#t', 'hi'); await A.press('#t', 'Enter');
    await until(async () => (await log(B)).includes("Couldn't read"), 'B warned');
    await A.context().close(); await B.context().close();
  });

  console.log('video');
  await step('play, pause, seek stay in sync; buffering holds partner', async () => {
    const P = await pair(), { A, B } = P;
    await load(A, MEDIA + '/a.wav');
    await until(async () => (await playing(A)) && (await playing(B)), 'both playing');
    assert(Math.abs((await t(A)) - (await t(B))) < 1.5, 'start drift');
    await wait(1300);
    await B.evaluate(() => v.pause());
    await until(() => A.evaluate(() => v.paused), 'A follows pause');
    await B.evaluate(() => v.currentTime = 6);
    await until(async () => Math.abs((await t(A)) - 6) < 1, 'A follows seek');
    await wait(1200);
    await A.evaluate(() => v.play());
    await until(async () => (await playing(A)) && (await playing(B)) && Math.abs((await t(A)) - (await t(B))) < 1.5, 'both resume together');
    await wait(1200);
    await B.evaluate(() => v.dispatchEvent(new Event('waiting')));
    await until(() => A.evaluate(() => v.paused && !$('wt').hidden), 'A waits for B');
    await B.evaluate(() => v.dispatchEvent(new Event('canplay')));
    await until(() => A.evaluate(() => !v.paused && $('wt').hidden), 'A resumes');
    // late joiner: B reloads and catches up (a reload has no tap, so the tap button may be needed)
    await B.reload();
    await until(async () => (await B.evaluate(() => cur)).endsWith('/a.wav'), 'B gets the video back');
    await until(async () => (await playing(B)) || (await B.evaluate(() => { const b = $('tap'); if (!b.hidden) { b.click(); } return false; })), 'B plays again');
    await until(async () => Math.abs((await t(A)) - (await t(B))) < 2, 'B caught up');
  });
  await step('a stuck partner does not freeze you forever, and says why', async () => {
    const P = await pair(), { A, B } = P;
    await A.evaluate(() => HOLD_MS = 1500); await B.evaluate(() => STALL_MS = 800);
    await load(A, MEDIA + '/a.wav');
    await until(async () => (await playing(A)) && (await playing(B)), 'both playing');
    await wait(1300);
    await B.evaluate(() => v.dispatchEvent(new Event('waiting')));   // B stalls and never recovers
    await until(() => A.evaluate(() => v.paused && !$('wt').hidden), 'A waits at first');
    await until(() => A.evaluate(() => !v.paused && $('wt').hidden), 'A plays on by itself');
    assert((await log(A)).includes('still loading'), 'A told why');
    await until(async () => (await log(B)).includes('Still loading'), 'B told what is wrong');
  });
  await step('one side cannot load the video: the other is told and keeps playing', async () => {
    const P = await pair(), { A, B } = P;
    await B.route(/a\.wav/, r => r.abort());   // blocks direct and proxied
    await load(A, MEDIA + '/a.wav');
    await until(async () => /(can't play|Couldn't play)/.test(await log(B)), 'B reports failure');
    await until(async () => (await log(A)).includes("couldn't load this video"), 'A is told');
    await until(() => playing(A), 'A keeps playing');
  });
  await step('no picture (audio only) is detected and reported to both', async () => {
    const P = await pair(), { A, B } = P;   // the test file has no video track, so it looks exactly like an undecodable one
    await load(A, MEDIA + '/a.wav');
    await until(async () => (await log(A)).includes('no picture') && (await log(B)).includes('no picture'), 'both told');
  });
  await step('queue advances, subtitles and reactions reach partner', async () => {
    const P = await pair(), { A, B } = P;
    await load(A, MEDIA + '/a.wav');
    await until(async () => (await playing(A)) && (await playing(B)), 'playing');
    await A.fill('#u', MEDIA + '/b.wav'); await A.click('#qa');
    await until(() => B.evaluate(() => Q.items.length === 2), 'B sees queue');
    await wait(1200);
    await A.evaluate(() => v.currentTime = v.duration - 0.4);
    await until(async () => (await Promise.all([A, B].map(p => p.evaluate(() => cur.endsWith('/b.wav') && Q.i === 1)))).every(Boolean), 'both on item 2');
    await A.setInputFiles('#sf', { name: 's.srt', mimeType: 'text/plain', buffer: Buffer.from('1\n00:00:00,000 --> 00:00:02,000\nhello\n') });
    await until(() => B.evaluate(() => v.textTracks.length === 1 && v.textTracks[0].mode === 'showing'), 'B has subtitles');
    await A.click('.rx .emo button');
    await until(() => B.evaluate(() => $('fx').children.length > 0), 'B sees reaction');
  });
  await step('Hide my IP sends video through the proxy for both', async () => {
    const P = await pair(), { A, B } = P;
    await A.check('#hp');
    await load(A, MEDIA + '/c.wav');
    await until(async () => (await Promise.all([A, B].map(p => p.evaluate(() => v.src.includes('/proxy?') && !v.paused && v.currentTime > 0.2)))).every(Boolean), 'both play via /proxy');
  });

  console.log('voice (real audio measured on the receiving side)');
  const RELAY = JSON.stringify([{ urls: 'turn:127.0.0.1:9', username: 'user-SECRETX', credential: 'pw-SECRETX' }]);   // a dud: must never block a direct call
  const order = (name, groups, opts) => step('voice: ' + name, async () => {
    const P = await pair(opts), who = await ids(P), held = [];
    for (const g of groups) { await Promise.all(g.map(k => pressMic(who[k]))); held.push(...g); }
    for (const k of held) {
      const other = who[k === 'lo' ? 'hi' : 'lo'];
      await until(() => heard(other), `${k === 'lo' ? 'higher' : 'lower'}-id side hears the ${k}-id side`, 20000);
    }
    assert((await who.lo.evaluate(() => pairs(pc))).includes('answered'), 'pair summary works');
  });
  await order('lower id first, then higher', [['lo'], ['hi']]);
  await order('higher id first, then lower', [['hi'], ['lo']]);
  await order('both at the same instant', [['lo', 'hi']]);
  await order('only the higher id talks (lower just listens)', [['hi']]);
  await order('only the lower id talks (higher just listens)', [['lo']]);
  await order('works with an unreachable relay configured', [['lo', 'hi']], { a: `localStorage.rl=${JSON.stringify(RELAY)}` });
  await step('voice: comes back after a reload', async () => {
    const P = await pair(), { A, B } = P;
    await Promise.all([pressMic(A), pressMic(B)]);
    await until(async () => (await heard(A)) && (await heard(B)), 'connected both ways', 20000);
    await A.evaluate(() => window.old = pc);
    await B.reload(); await pressMic(B);
    await until(async () => (await A.evaluate(() => pc !== window.old)) && (await heard(A)) && (await heard(B)), 'reconnected both ways', 20000);
  });
  await step('voice: a failed connection retries by itself', async () => {
    const P = await pair(), { A, B } = P;
    await Promise.all([pressMic(A), pressMic(B)]);
    await until(async () => (await heard(A)) && (await heard(B)), 'connected both ways', 20000);
    await Promise.all([A, B].map(p => p.evaluate(() => window.old = pc)));
    for (const p of [A, B]) await p.evaluate(() => { Object.defineProperty(pc, 'iceConnectionState', { get: () => 'failed' }); pc.dispatchEvent(new Event('iceconnectionstatechange')); });
    await until(async () => (await A.evaluate(() => pc !== window.old)) && (await B.evaluate(() => pc !== window.old)) && (await heard(A)) && (await heard(B)), 'reconnected on its own', 25000);
  });
  await step('diagnostic log: useful, private, and copyable', async () => {
    const P = await pair(), { A, B } = P;
    await P.ctxs[0].grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE.slice(0, -1) });
    await Promise.all([pressMic(A), pressMic(B)]);
    await load(A, MEDIA + '/a.wav');
    await until(async () => (await heard(A)) && (await heard(B)) && (await playing(B)), 'voice and video up', 20000);
    await until(() => A.evaluate(() => LOG.some(l => / voice-stats .*in \d+B/.test(l))), 'voice stats logged', 8000);
    await A.click('#lg');
    await until(() => A.evaluate(() => $('lg').textContent === 'Copied'), 'copy button worked');
    const text = await A.evaluate(() => navigator.clipboard.readText());
    for (const w of [' env ', '"h264":', ' load ', ' media playing', ' voice ice connected', ' voice-stats ']) assert(text.includes(w), 'log has ' + w);
    assert(/(tx|rx) offer/.test(text) && /(tx|rx) answer/.test(text), 'log has the voice handshake');
    assert(!text.split('\n').filter(l => !/ env /.test(l)).some(l => /\b\d{1,3}(\.\d{1,3}){3}\b/.test(l)), 'no IP addresses in the log');
  });
  for (const first of ['A', 'B']) await step(`relay reaches the partner when the relay owner joins ${first === 'A' ? 'first' : 'second'}`, async () => {
    const P = await pair({ first, a: `localStorage.rl=${JSON.stringify(RELAY)}` });
    await until(() => P.B.evaluate(() => relay.length === 1 && !relayMine), 'B received the relay');
    for (const p of [P.A, P.B]) assert(!(await p.evaluate(() => LOG.join('\n'))).includes('SECRETX'), 'log must not hold relay logins');
  });

  await step('server default relay (relay.json) reaches both without any setup', async () => {
    fs.writeFileSync(SRV_RELAY, RELAY);
    try {
      const P = await pair();
      for (const p of [P.A, P.B]) await until(() => p.evaluate(() => relay.length === 1 && !relayMine), 'relay from server');
    } finally { fs.rmSync(SRV_RELAY, { force: true }); }
  });

  console.log('people');
  const rows = p => p.evaluate(() => [...document.querySelectorAll('#plist .pr')].map(r => [...r.children].map(c => c.textContent).join('|')));
  await step('host sees names and addresses, guest sees names only; host removes guest for good', async () => {
    const P = await pair(), { A, B } = P;   // A opened the room, so A is the host
    await A.click('#ppb'); await B.click('#ppb');
    const ip = '(127\\.0\\.0\\.1|::1)';
    await until(async () => { const r = await rows(A); return r.length === 2 && new RegExp('^Ann \\(you\\)\\|host · ' + ip + '$').test(r[0]) && new RegExp('^Ben\\|' + ip + '\\|Remove$').test(r[1]); }, 'host sees names, host mark, addresses and Remove');
    await until(async () => JSON.stringify(await rows(B)) === JSON.stringify(['Ann|host', 'Ben (you)|']), 'guest sees names and who is host: no addresses, no Remove');
    assert.equal(await A.evaluate(() => $('ppb').textContent), 'People (2)');
    A.once('dialog', d => d.accept());
    await A.click('#plist button');
    await until(() => B.evaluate(() => !$('join').hidden && $('join').innerText.includes('removed you')), 'guest is blocked with a reason');
    await until(() => A.evaluate(() => $('ppb').textContent === 'People (1)'), 'host roster shrinks');
    await B.reload();
    await until(() => B.evaluate(() => !$('join').hidden && $('join').innerText.includes("can't join")), 'cannot come back by reloading');
  });
  await step('locked room: password asked up front, wrong refused, right admitted; host stays host after reload', async () => {
    const P = await pair(), { A, B } = P;
    await B.close(); await until(() => A.evaluate(() => $('stat').className !== 'on'), 'B left');
    await A.click('#ppb'); await A.fill('#pw1', 'abc'); await A.press('#pw1', 'Enter');
    assert((await A.evaluate(() => $('lkm').textContent)).includes('at least 6'), 'short password refused');
    await A.fill('#pw1', 'movie-night'); await A.press('#pw1', 'Enter');
    await until(async () => (await log(A)).includes('Room password set'), 'locked');
    const C = await P.ctxs[1].newPage(), seen = [];   // a new person (own tab, own secret) opens the invite
    C.on('request', r => seen.push(r.url() + (r.postData() || '')));
    await C.goto(P.url);
    await until(() => C.evaluate(() => !$('pw').hidden), 'password box shown up front');
    await C.fill('#nm', 'Cat'); await C.fill('#pw', 'wrong-guess'); await C.click('#go');
    await until(() => C.evaluate(() => !$('join').hidden && $('join').innerText.includes('not right')), 'wrong password refused');
    await C.fill('#pw', 'movie-night'); await C.click('#go');
    await until(() => C.evaluate(() => $('stat').className === 'on'), 'right password seats them');
    assert(!seen.join('\n').includes('movie-night') && !seen.join('\n').includes('wrong-guess'), 'the password itself never leaves the browser');
    await C.reload();   // a reload keeps the password for this tab
    await until(() => C.evaluate(() => $('stat').className === 'on'), 'reload re-enters without asking');
    await A.reload();   // the host's reload must not hand host rights to the other person
    await until(async () => (await A.evaluate(() => (R.peers.find(p => p.id === me) || {}).host)) === true, 'A is still host');
    await until(async () => (await C.evaluate(() => (R.peers.find(p => p.id === me) || {}).host)) === false, 'C is not host');
  });
  await step('typing indicator shows for the partner and clears when the message lands', async () => {
    const P = await pair(), { A, B } = P;
    await A.click('#t'); await A.keyboard.type('hel');
    await until(() => B.evaluate(() => $('ty').textContent === 'Ann is typing…'), 'B sees typing');
    await A.keyboard.type('lo'); await A.press('#t', 'Enter');
    await until(async () => (await log(B)).includes('hello') && (await B.evaluate(() => $('ty').textContent)) === '', 'cleared on message');
    await A.keyboard.type('x'); await until(() => B.evaluate(() => $('ty').textContent !== ''), 'typing again');
    await until(() => B.evaluate(() => $('ty').textContent === ''), 'fades by itself', 6000);
    assert(!(await A.evaluate(() => LOG.join('\n'))).includes(' typing'), 'typing is not spammed into the diagnostic log');
  });

  await browser.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => { server && server.kill(); media.close(); process.exit(process.exitCode); });
