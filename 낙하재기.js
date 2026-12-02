// 중력 값을 바꿔 가며 실제 낙하 시간과 더미 안정화 시간을 헤드리스 크롬으로 잰다.
// 실행: node 낙하재기.js [값1 값2 ...]   (기본 1.0 1.2 1.4 1.6 2.0)
// 소스는 안 고친다 — 서버가 내보낼 때 grav 값만 바꿔치기해서 띄운다.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');

const ROOT = __dirname;
const CACHE = path.join(os.tmpdir(), 'nyang-merge-test');
const MATTER_URL = 'https://cdnjs.cloudflare.com/ajax/libs/matter-js/0.19.0/matter.min.js';
const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find(p => fs.existsSync(p));
// 인자는 "중력" 또는 "중력,공기저항" 형태다. 예: node 낙하재기.js 1.0,0.012
const VALUES = (process.argv.slice(2).length ? process.argv.slice(2) : ['1.0'])
  .map(a => { const [g, air, dg] = a.split(','); return { g: Number(g), air: air ? Number(air) : null, dg: dg ? Number(dg) : null }; })
  .filter(v => v.g > 0);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const get = url => new Promise((res, rej) => http.get(url, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => res(d)); }).on('error', rej));
function download(url, dest) {
  return new Promise((res, rej) => require('https').get(url, r => {
    if (r.statusCode !== 200) return rej(new Error('http ' + r.statusCode));
    const f = fs.createWriteStream(dest); r.pipe(f); f.on('finish', () => f.close(() => res()));
  }).on('error', rej));
}

// grav 만 바꿔 내보내는 정적 서버. ?grav=1.4 로 요청하면 그 값으로 바꿔 준다.
const GRAV_RE = /(var PHYS=\{grav:)([0-9.]+)/;
const AIR_RE = /(air:)([0-9.]+)(\})/;
const DROPG_RE = /(var DROPG=)([0-9.]+)/;
function serve(port) {
  return http.createServer((req, rq) => {
    const [u, qs] = decodeURIComponent(req.url).split('?');
    if (u === '/matter.min.js') { rq.writeHead(200, { 'content-type': 'text/javascript' }); return rq.end(fs.readFileSync(path.join(CACHE, 'matter.min.js'))); }
    const f = path.join(ROOT, u === '/' ? 'cat-merge.html' : u);
    if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) { rq.writeHead(404); return rq.end('no'); }
    let body = fs.readFileSync(f);
    if (f.endsWith('.html')) {
      let s = body.toString('utf8').replace(MATTER_URL, '/matter.min.js');
      const q = new URLSearchParams(qs || '');
      const g = q.get('grav'), air = q.get('air'), dg = q.get('dropg');
      if (g) {
        if (!GRAV_RE.test(s)) throw new Error('grav 앵커를 못 찾았다 — cat-merge.html 이 바뀌었다');
        s = s.replace(GRAV_RE, (m, a) => a + Number(g).toFixed(2));
      }
      if (air) {
        if (!AIR_RE.test(s)) throw new Error('air 앵커를 못 찾았다 — cat-merge.html 이 바뀌었다');
        s = s.replace(AIR_RE, (m, a, v, z) => a + Number(air) + z);
      }
      if (dg) {
        if (!DROPG_RE.test(s)) throw new Error('DROPG 앵커를 못 찾았다 — cat-merge.html 이 바뀌었다');
        s = s.replace(DROPG_RE, (m, a) => a + Number(dg));
      }
      body = s;
    }
    rq.writeHead(200, { 'content-type': f.endsWith('.html') ? 'text/html; charset=utf-8' : f.endsWith('.js') ? 'text/javascript' : 'application/octet-stream' });
    rq.end(body);
  }).listen(port, '127.0.0.1');
}

class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.waiting = new Map(); this.session = null; }
  static async open(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws 실패')); });
    const c = new Cdp(ws);
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id && c.waiting.has(m.id)) { const { res, rej } = c.waiting.get(m.id); c.waiting.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
    };
    return c;
  }
  send(method, params) {
    const id = ++this.id; const msg = { id, method, params: params || {} };
    if (this.session) msg.sessionId = this.session;
    this.ws.send(JSON.stringify(msg));
    return new Promise((res, rej) => this.waiting.set(id, { res, rej }));
  }
  async ev(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('평가 실패: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }
}

// 판 위 한 점을 눌러 떨어뜨린다. 캔버스 화면 좌표로 변환해서 보낸다.
async function tapBoard(c, fx) {
  const box = await c.ev("(function(){var r=document.getElementById('game').getBoundingClientRect();return [r.left,r.top,r.width,r.height];})()");
  const x = box[0] + box[2] * fx, y = box[1] + box[3] * 0.25;
  for (const type of ['mousePressed', 'mouseReleased'])
    await c.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, pointerType: 'mouse' });
}

const REC = `window.__rec=[];(function f(){var c=window.__nm&&__nm.cats();if(c&&c.length)__rec.push([performance.now(),c.map(function(b){return b[1];})]);requestAnimationFrame(f);})();`;

(async () => {
  if (!CHROME) { console.error('크롬을 찾지 못했다'); process.exit(1); }
  fs.mkdirSync(CACHE, { recursive: true });
  if (!fs.existsSync(path.join(CACHE, 'matter.min.js'))) await download(MATTER_URL, path.join(CACHE, 'matter.min.js'));

  const port = await freePort(), dport = await freePort();
  const server = serve(port);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'nyang-grav-'));
  const chrome = spawn(CHROME, ['--headless=new', '--mute-audio', '--remote-debugging-port=' + dport,
    '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--hide-scrollbars', '--window-size=360,800', 'about:blank'], { stdio: 'ignore' });

  let ver = null;
  for (let i = 0; i < 60 && !ver; i++) { try { ver = JSON.parse(await get('http://127.0.0.1:' + dport + '/json/version')); } catch (e) { await sleep(250); } }
  if (!ver) { console.error('크롬 디버거에 붙지 못했다'); process.exit(1); }

  const c = await Cdp.open(ver.webSocketDebuggerUrl);
  const t = await c.send('Target.createTarget', { url: 'about:blank' });
  const att = await c.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
  c.session = att.sessionId;
  await c.send('Page.enable'); await c.send('Runtime.enable'); await c.send('Network.enable');
  await c.send('Network.setBlockedURLs', { urls: ['*supabase.co*'] });   // 랭킹 서버는 읽기도 막는다
  await c.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 2, mobile: true });

  const rows = [];
  for (const V of VALUES) {
    const g = V.g, qsAir = (V.air === null ? '' : '&air=' + V.air) + (V.dg === null ? '' : '&dropg=' + V.dg);
    await c.send('Page.navigate', { url: 'http://127.0.0.1:' + port + '/cat-merge.html?grav=' + g + qsAir });
    await sleep(2200);
    await c.ev("(function(){try{localStorage.clear();}catch(e){}})()");
    await c.send('Page.reload', { ignoreCache: true });
    await sleep(2200);
    await c.ev(REC);

    // ① 빈 판에 한 마리만 떨어뜨려 순수 낙하를 잰다
    await c.ev('window.__rec.length=0');
    const t0 = await c.ev('performance.now()');
    await tapBoard(c, 0.5);
    await sleep(3500);
    const rec = await c.ev('window.__rec');
    const counts = {};
    for (const r of rec) counts[r[1].length] = (counts[r[1].length] || 0) + 1;
    if (process.env.NMDEBUG) console.log('   [디버그] 프레임 ' + rec.length + ' · 고양이수 분포 ' + JSON.stringify(counts));
    const ys = rec.filter(r => r[1].length === 1).map(r => [r[0] - t0, r[1][0]]);
    let fall = null, land = null;
    if (ys.length > 4) {
      const restY = ys[ys.length - 1][1];
      const first = ys[0];
      for (const [ms, y] of ys) if (y >= restY - 2) { land = ms; break; }
      fall = { from: first[1], to: restY, ms: land };
    }

    // ② 같은 자리에 12마리를 0.45초 간격으로 떨어뜨리고, 마지막 뒤로 더미가 멎는 시간을 잰다
    await c.ev("document.getElementById('restart').click()"); await sleep(900);
    await c.ev('window.__rec.length=0');
    for (let i = 0; i < 12; i++) { await tapBoard(c, 0.3 + (i % 5) * 0.1); await sleep(450); }
    const tDrop = await c.ev('performance.now()');
    await sleep(4000);
    const rec2 = await c.ev('window.__rec');
    // 마지막 투하 뒤 프레임들 중, 모든 고양이의 y 변화가 0.3px 미만으로 들어간 첫 시점
    const after = rec2.filter(r => r[0] >= tDrop);
    let calm = null;
    for (let i = 1; i < after.length; i++) {
      const a = after[i - 1][1], b = after[i][1];
      if (a.length !== b.length) continue;
      let mx = 0; for (let k = 0; k < a.length; k++) mx = Math.max(mx, Math.abs(a[k] - b[k]));
      if (mx < 0.3) { calm = Math.round(after[i][0] - tDrop); break; }
    }
    const n = after.length ? after[after.length - 1][1].length : 0;

    // ③ '작은 냥이가 큰 냥이를 미는가' — 고등어(9단계)를 바닥에 앉히고 아깽이(0단계)를 실제 투하 높이에서 떨군다
    await c.ev("document.getElementById('restart').click()"); await sleep(900);
    const WORLD = 660, Hb = 560, SPAWNY = 40, Wb = 400;
    const bigMass = await c.ev('window.__nm.put(9, ' + (Wb / 2) + ', ' + (WORLD - 140) + ')');
    await sleep(2500);
    const before = (await c.ev('window.__nm.cats()')).find(b => b[2] === 9);
    const smallMass = await c.ev('window.__nm.put(0, ' + (Wb / 2 + 4) + ', ' + (WORLD - Hb + SPAWNY) + ', ' + (V.dg || 2.6) + ')');
    await sleep(3000);
    const after9 = (await c.ev('window.__nm.cats()')).find(b => b[2] === 9);
    const shove = (before && after9)
      ? { dx: Math.abs(after9[0] - before[0]), dy: Math.abs(after9[1] - before[1]) } : null;

    rows.push({ g, fall, calm, n, shove, bigMass, smallMass });
    console.log('grav ' + g.toFixed(2) + ' air ' + (V.air === null ? '0.022' : V.air) + ' dropG ' + (V.dg === null ? '기본' : V.dg) + ' | 낙하 ' + (fall ? Math.round(fall.ms) + 'ms (' + Math.round(fall.from) + '→' + Math.round(fall.to) + 'px)' : '측정실패')
      + ' | 12마리 후 멎음 ' + (calm === null ? '4초 안에 안 멎음' : calm + 'ms') + ' | 남은 고양이 ' + n
      + ' | 아깽이가 고등어를 민 거리 ' + (shove ? shove.dx.toFixed(0) + 'px(가로) ' + shove.dy.toFixed(0) + 'px(세로)' : '측정실패'));
    await c.ev("(function(){try{localStorage.clear();}catch(e){}})()");
  }

  console.log('\n기준(1.00) 대비');
  const base = rows.find(r => Math.abs(r.g - 1) < 1e-9);
  if (base && base.fall) for (const r of rows) if (r.fall)
    console.log('  grav ' + r.g.toFixed(2) + ' → 낙하 ' + (r.fall.ms / base.fall.ms * 100).toFixed(0) + '%'
      + (base.calm && r.calm ? ' · 멎음 ' + (r.calm / base.calm * 100).toFixed(0) + '%' : ''));

  try { chrome.kill(); } catch (e) {}
  server.close();
})().catch(e => { console.error(e); process.exit(1); });
