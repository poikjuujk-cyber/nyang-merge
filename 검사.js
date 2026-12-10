// 냥냥 머지 자동 검사 — 헤드리스 크롬(CDP)으로 골드 경제·상점·기존 기능을 실제로 눌러 보고 캡처한다.
// 실행: node 검사.js   (캡처는 검사결과/ 아래에 쌓인다)
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');

const ROOT = __dirname;
const OUT = path.join(ROOT, '검사결과');
const CACHE = path.join(os.tmpdir(), 'nyang-merge-test');
const MATTER_URL = 'https://cdnjs.cloudflare.com/ajax/libs/matter-js/0.19.0/matter.min.js';
const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find(p => fs.existsSync(p));

// 티어 반지름 — cat-merge.html 의 TIERS 와 같아야 한다(검사 좌표 계산용)
const R = [20, 24, 28, 34, 40, 48, 57, 67, 80, 95];
const GOLD = [0, 0, 0, 0, 1, 2, 3, 5, 8, 12];   // 칸 번호 = 만들어진 냥이의 단계
const WORLD = 660, BW = 400;

let pass = 0, fail = 0;
const lines = [];
function log(s) { lines.push(s); console.log(s); }
function ok(name, extra) { pass++; log('  OK   ' + name + (extra ? ' — ' + extra : '')); }
function bad(name, extra) { fail++; log('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
function eq(name, got, want) {
  if (JSON.stringify(got) === JSON.stringify(want)) ok(name, JSON.stringify(got));
  else bad(name, '기대 ' + JSON.stringify(want) + ' / 실제 ' + JSON.stringify(got));
}
function truthy(name, v, extra) { v ? ok(name, extra) : bad(name, extra); }

const sleep = ms => new Promise(r => setTimeout(r, ms));
function freePort() {
  return new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
}
function get(url) {
  return new Promise((res, rej) => http.get(url, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => res(d)); }).on('error', rej));
}
function download(url, dest) {
  return new Promise((res, rej) => {
    const https = require('https');
    https.get(url, r => {
      if (r.statusCode !== 200) return rej(new Error('http ' + r.statusCode));
      const f = fs.createWriteStream(dest); r.pipe(f); f.on('finish', () => f.close(() => res()));
    }).on('error', rej);
  });
}

// ---- 정적 서버: mg 폴더를 그대로 내보낸다. matter.js 만 로컬 사본으로 바꿔치기해 네트워크에 안 기댄다 ----
function serve(port) {
  const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.png': 'image/png', '.md': 'text/plain; charset=utf-8' };
  return http.createServer((req, rq) => {
    const u = decodeURIComponent(req.url.split('?')[0]);
    if (u === '/matter.min.js') {
      rq.writeHead(200, { 'content-type': 'text/javascript' });
      return rq.end(fs.readFileSync(path.join(CACHE, 'matter.min.js')));
    }
    const f = path.join(ROOT, u === '/' ? 'cat-merge.html' : u);
    if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) { rq.writeHead(404); return rq.end('no'); }
    let body = fs.readFileSync(f);
    if (f.endsWith('.html')) {
      body = body.toString('utf8')
        .replace(MATTER_URL, '/matter.min.js')
        .replace('https://cdn.jsdelivr.net/npm/matter-js@0.19.0/build/matter.min.js', '/matter.min.js');
    }
    rq.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' });
    rq.end(body);
  }).listen(port, '127.0.0.1');
}

// ---- 아주 작은 CDP 클라이언트 ----
class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.waiting = new Map(); this.session = null; this.errors = []; }
  static async open(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = e => rej(new Error('ws 실패')); });
    const c = new Cdp(ws);
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id && c.waiting.has(m.id)) {
        const { res, rej } = c.waiting.get(m.id); c.waiting.delete(m.id);
        m.error ? rej(new Error(m.error.message)) : res(m.result);
      } else if (m.method === 'Runtime.exceptionThrown') {
        c.errors.push('예외: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
      } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        c.errors.push('console.error: ' + m.params.args.map(a => a.value ?? a.description).join(' '));
      }
    };
    return c;
  }
  send(method, params) {
    const id = ++this.id;
    const msg = { id, method, params: params || {} };
    if (this.session) msg.sessionId = this.session;
    this.ws.send(JSON.stringify(msg));
    return new Promise((res, rej) => this.waiting.set(id, { res, rej }));
  }
  async ev(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('평가 실패: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) + ' <- ' + expr);
    return r.result.value;
  }
}

(async () => {
  if (!CHROME) { console.error('크롬을 찾지 못했다'); process.exit(1); }
  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(CACHE, { recursive: true });
  if (!fs.existsSync(path.join(CACHE, 'matter.min.js'))) {
    log('matter.js 로컬 사본 내려받는 중…');
    await download(MATTER_URL, path.join(CACHE, 'matter.min.js'));
  }

  const port = await freePort(), dport = await freePort();
  const server = serve(port);
  const URLP = 'http://127.0.0.1:' + port + '/cat-merge.html';
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'nyang-prof-'));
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
  // 랭킹 서버에는 절대 쓰지 않는다 — 읽기까지 통째로 막아 둔다
  await c.send('Network.setBlockedURLs', { urls: ['*supabase.co*'] });
  await c.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 2, mobile: true });

  let seedId = null;
  // 저장소를 원하는 상태로 깔고 페이지를 새로 띄운다. seed=null 이면 저장소를 그대로 두고 새로고침만 한다.
  async function load(seed) {
    if (seedId) { await c.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: seedId }); seedId = null; }
    let src = `(function(){ window.__goldLog=[];
      document.addEventListener('DOMContentLoaded', function(){
        var el=document.getElementById('goldNum'); if(!el) return;
        new MutationObserver(function(){ window.__goldLog.push(el.textContent); }).observe(el,{childList:true,characterData:true,subtree:true});
      });`;
    if (seed) {
      src += `try{ localStorage.clear(); }catch(e){}
        var S=${JSON.stringify(seed.ls || {})};
        try{ for(var k in S) localStorage.setItem(k, S[k]); }catch(e){}`;
      if (seed.rnd !== undefined) src += `Math.random=function(){ return ${seed.rnd}; };`;
    }
    src += '})();';
    const r = await c.send('Page.addScriptToEvaluateOnNewDocument', { source: src });
    seedId = r.identifier;
    c.errors.length = 0;
    await c.send('Page.navigate', { url: URLP });
    for (let i = 0; i < 80; i++) {
      const ready = await c.ev(`!!(window.Matter && document.getElementById('goldNum') && document.getElementById('goldNum').textContent)`).catch(() => false);
      if (ready) break;
      await sleep(100);
    }
    await sleep(250);
  }
  const gold = () => c.ev(`+document.getElementById('goldNum').textContent.replace(/,/g,'')`);
  const score = () => c.ev(`+document.getElementById('score').textContent.replace(/,/g,'')`);
  const txt = sel => c.ev(`(document.querySelector('${sel}')||{textContent:''}).textContent.trim()`);
  // position:fixed 는 offsetParent 가 null 이다 — 실제로 그려진 사각형이 있는지로 본다
  const vis = sel => c.ev(`(function(){var e=document.querySelector('${sel}');
    return !!(e && !e.hidden && e.getClientRects().length && getComputedStyle(e).visibility!=='hidden');})()`);
  // 안 보이는 버튼을 눌러 '되는 것처럼' 보이면 안 된다 — 보일 때만 누른다
  const click = async sel => {
    const r = await c.ev(`(function(){var e=document.querySelector('${sel}'); if(!e) return 'no';
      if(e.hidden || !e.getClientRects().length) return 'hidden';
      e.click(); return 'ok';})()`);
    if (r !== 'ok') bad('클릭 ' + sel, r);
    return r;
  };

  // 저장본 한 벌 만들기 — 같은 단계 두 마리를 겹쳐 놓으면 띄우는 순간 합쳐진다
  function save(bodies, extra) {
    return JSON.stringify(Object.assign({ v: 5, h: WORLD, score: 0, cur: 0, nxt: 0, it: { remove: 0, swap: 0, promote: 0 }, fg: 0, bs: bodies }, extra || {}));
  }
  const pair = (k, y) => [{ x: 200 - (R[k] - 2), y: y || 600, t: k, a: 0, g: 0 }, { x: 200 + (R[k] - 2), y: y || 600, t: k, a: 0, g: 0 }];

  // 캔버스 월드 좌표를 눌러 준다(실제 마우스 입력)
  async function tap(wx, wy) {
    const p = await c.ev(`(function(){var r=document.getElementById('game').getBoundingClientRect();
      var s=Math.min(r.width/${BW}, r.height/${WORLD});
      return [r.left+(r.width-${BW}*s)/2+${wx}*s, r.top+(r.height-${WORLD}*s)/2+${wy}*s];})()`);
    for (const type of ['mousePressed', 'mouseReleased'])
      await c.send('Input.dispatchMouseEvent', { type, x: p[0], y: p[1], button: 'left', clickCount: 1, pointerType: 'mouse' });
  }
  async function shot(name, clip) {
    const r = await c.send('Page.captureScreenshot', Object.assign({ format: 'png' }, clip ? { clip, captureBeyondViewport: true } : {}));
    const f = path.join(OUT, name);
    fs.writeFileSync(f, Buffer.from(r.data, 'base64'));
    log('  캡처 ' + f);
    return f;
  }

  log('=== 냥냥 머지 골드 경제 검사 ===');

  // ---------- 1. 시작 지원금 ----------
  log('\n[1] 시작 지원금 50골드 · 한 번만');
  await load({ ls: {} });
  eq('처음 켠 사람 골드', await gold(), 50);
  eq('nyang_gold 저장', await c.ev(`localStorage.getItem('nyang_gold')`), '50');
  eq('nyang_gold_init 표시', await c.ev(`localStorage.getItem('nyang_gold_init')`), '1');
  await load(null);                                      // 저장소 유지한 새로고침
  eq('새로고침 뒤에도 50 (두 번 안 줌)', await gold(), 50);
  await load(null);
  eq('세 번째 켜도 50', await gold(), 50);

  // ---------- 2. 선물 드롭률 ----------
  log('\n[2] 선물 드롭률 0.25%');
  const srcHtml = fs.readFileSync(path.join(ROOT, 'cat-merge.html'), 'utf8');
  truthy('GIFT_RATE=0.0025 상수', /var\s+GIFT_RATE\s*=\s*0\.0025\s*;/.test(srcHtml));
  truthy('옛 1% 상수 없음', !/var\s+GIFT_RATE\s*=\s*0\.01\s*;/.test(srcHtml));
  truthy('피버 2배 유지', /GIFT_RATE\*\(fever\?2:1\)/.test(srcHtml));

  // ---------- 3. 단계별 골드 (저장본으로 같은 단계 두 마리를 붙여 놓고 합치게 한다) ----------
  log('\n[3] 합치면 만들어진 단계만큼 골드');
  const NAME = ['아깽이', '치즈', '하양', '삼색', '초코', '턱시도', '젖소', '샴', '페르시안', '고등어'];
  for (let k = 1; k <= 8; k++) {
    await load({ ls: { nyang_gold: '100', nyang_gold_init: '1', nyang_save: save(pair(k)) } });
    await sleep(800);
    const g = await gold();
    eq(NAME[k] + '+' + NAME[k] + ' → ' + NAME[k + 1] + ' 골드', g - 100, GOLD[k + 1]);
    if (GOLD[k + 1] === 0) eq('  0골드 단계는 플로터도 안 띄움(표시 변화 없음)', (await c.ev('window.__goldLog.length')), 0);
  }
  // 고등어 둘 = 츄르 대폭발. 새 냥이가 안 생기므로 고등어와 같은 값을 준다
  await load({ ls: { nyang_gold: '100', nyang_gold_init: '1', nyang_save: save(pair(9)) } });
  await sleep(1200);
  eq('고등어+고등어 대폭발 골드', (await gold()) - 100, GOLD[9]);

  // ---------- 4. 피버 2배 ----------
  log('\n[4] 피버 중에는 2배');
  await load({ ls: { nyang_gold: '100', nyang_gold_init: '1', nyang_save: save(pair(4), { fg: 9 }) } });
  await sleep(170);
  await shot('04-골드플로터.png');        // 합쳐진 자리에 뜨는 작은 금화 + +N
  await sleep(850);
  eq('피버 터지는 머지(초코→턱시도) 골드 2배', (await gold()) - 100, GOLD[5] * 2);
  truthy('피버 게이지에 피버 표시', /피버/.test(await txt('#fvTxt')), await txt('#fvTxt'));
  truthy('피버 시작 안내에 금화 2배가 적혀 있다', /피버 타임! 점수 x1\.5 · 금화 2배/.test(srcHtml));

  // ---------- 5. 실제로 떨궈서 모으기 + 기존 기능 ----------
  log('\n[5] 실제로 떨궈서 합치기 (점수·스태미나·도감·저장)');
  await load({ ls: { nyang_gold: '0', nyang_gold_init: '1' }, rnd: 0.5 });   // 항상 치즈가 나오게 고정
  // 천장(STAM_MAX)이 바뀌어도 깨지지 않게, 저장값이 없으면 지금 화면이 들고 있는 잔량을 기준으로 삼는다
  const stam0 = await c.ev(`(function(){ var v=localStorage.getItem('nyang_stam');
    if(v) return JSON.parse(v).n;                                   // 저장값이 있으면 그대로
    var t=(document.getElementById('stTxt')||{}).textContent||'';   // 없으면 화면에 보이는 잔량(천장이 바뀌어도 맞는다)
    var n=parseInt(t.replace(/[^0-9]/g,''),10); return isNaN(n)?0:n; })()`);
  for (let i = 0; i < 18; i++) { await tap(200, 300); await sleep(620); }
  await sleep(1500);
  const g5 = await gold(), s5 = await score();
  truthy('떨궈서 합치면 골드가 오른다', g5 > 0, '골드 ' + g5);
  truthy('점수도 오른다', s5 > 0, '점수 ' + s5);
  const logd = await c.ev(`window.__goldLog.map(Number)`);
  const deltas = logd.map((v, i) => v - (i ? logd[i - 1] : 0));
  const allowed = [1, 2, 3, 5, 8, 12, 2, 4, 6, 10, 16, 24];
  truthy('받은 금액이 전부 표의 값(또는 그 2배)', deltas.every(d => allowed.indexOf(d) >= 0), JSON.stringify(deltas));
  const stam1 = await c.ev(`(JSON.parse(localStorage.getItem('nyang_stam')||'{"n":0}')).n`);
  eq('스태미나가 떨군 만큼 줄었다', stam0 - stam1, 18);
  truthy('스태미나 표시', /🐟/.test(await txt('#stTxt')), await txt('#stTxt'));
  truthy('도감에 새 냥이 기록', (await c.ev(`(JSON.parse(localStorage.getItem('nyang_dex3')||'[]')).length`)) >= 3);
  truthy('자동 저장본 생성', (await c.ev(`!!localStorage.getItem('nyang_save')`)));
  const goldBefore = await gold();
  await load(null);
  eq('새로고침 뒤에도 골드 그대로', await gold(), goldBefore);
  truthy('저장 이어받기(냥이가 남아 있다)', (await c.ev(`(JSON.parse(localStorage.getItem('nyang_save')||'{"bs":[]}')).bs.length`)) > 0);
  await shot('05-플레이.png');

  // ---------- 6. 콤보 (머지 두 번 연속 → x1.5) ----------
  log('\n[6] 콤보 배수');
  await load({ ls: { nyang_gold: '0', nyang_gold_init: '1', nyang_save: save([{ x: 60, y: 600, t: 1, a: 0, g: 0 }, { x: 104, y: 600, t: 1, a: 0, g: 0 }, { x: 296, y: 600, t: 1, a: 0, g: 0 }, { x: 340, y: 600, t: 1, a: 0, g: 0 }]) } });
  await sleep(900);
  eq('치즈 두 쌍 = 60 + 60x1.5 = 150점', await score(), 150);
  eq('0골드 단계만 합쳤으니 골드 0', await gold(), 0);

  // ---------- 7. 상점 ----------
  log('\n[7] 상점 — 값·구매·잔액·흐림');
  await load({ ls: { nyang_gold: '400', nyang_gold_init: '1' } });
  truthy('지갑 카드도 상점 문이다', await c.ev(`document.getElementById('shopBtn').getAttribute('aria-disabled')==='false'`));
  await click('#shopBtn');
  await sleep(200);
  truthy('상점이 열린다', await vis('#shopWrap'));
  truthy('처음 열 때 한 줄 안내', !(await c.ev(`document.getElementById('shopTip').hidden`)), await txt('#shopTip'));
  eq('상점 머리 골드', +(await txt('#shopGold')).replace(/,/g, ''), 400);
  eq('값표(실측 한 판 수입 180~255에 맞춘 값)', await c.ev(`[].map.call(document.querySelectorAll('.shop-row .pr span'), function(e){return +e.textContent;})`), [60, 100, 180]);
  eq('아이템 설명 줄', await c.ev(`[].map.call(document.querySelectorAll('.shop-row .ds'), function(e){return e.textContent;})`), ['고양이 하나를 없애요', '두 고양이의 자리를 바꿔요', '고양이를 한 단계 올려요']);
  await shot('07-상점-360.png');
  // 하나 사기
  await c.ev(`document.querySelectorAll('.shop-row .buy')[0].click()`); await sleep(120);
  eq('제거 구매 → 골드 400-60', await gold(), 340);
  eq('제거 보유 1', await c.ev(`+document.getElementById('c-remove').textContent`), 1);
  // 한 번에 여러 개
  await c.ev(`document.querySelectorAll('.shop-row .buy')[0].click()`); await sleep(120);
  await c.ev(`document.querySelectorAll('.shop-row .buy')[1].click()`); await sleep(120);
  await c.ev(`document.querySelectorAll('.shop-row .buy')[2].click()`); await sleep(120);
  eq('연달아 구매 → 골드 340-60-100-180', await gold(), 0);
  eq('아이템 개수 (제거2·교환1·승급1)', await c.ev(`[+document.getElementById('c-remove').textContent,+document.getElementById('c-swap').textContent,+document.getElementById('c-promote').textContent]`), [2, 1, 1]);
  eq('돈이 없으면 세 버튼 모두 흐림', await c.ev(`[].map.call(document.querySelectorAll('.shop-row .buy'), function(b){return b.disabled;})`), [true, true, true]);
  eq('모자란 금액을 줄마다 알려 준다', await c.ev(`[].map.call(document.querySelectorAll('.shop-row .hv'), function(e){return e.textContent;})`),
    ['보유 2개 · 골드가 60 모자라요', '보유 1개 · 골드가 100 모자라요', '보유 1개 · 골드가 180 모자라요']);
  await shot('07-상점-잔액부족.png');
  const itemsBought = await c.ev(`localStorage.getItem('nyang_items')`);
  truthy('아이템이 nyang_items 에 저장', /"remove":2/.test(itemsBought || ''), itemsBought);
  // 두 번째로 열 때는 안내가 안 나온다
  await click('#shopClose'); await sleep(120);
  truthy('닫힌다', !(await vis('#shopWrap')));
  await click('#shopBtn'); await sleep(150);
  truthy('안내는 처음 한 번만', await c.ev(`document.getElementById('shopTip').hidden`));
  await click('#shopClose'); await sleep(100);

  // ---------- 8. 산 아이템이 다음 판으로 이어지는지 ----------
  log('\n[8] 산 아이템이 다음 판에 남는지');
  await load(null);
  eq('새로고침 뒤 아이템 유지', await c.ev(`[+document.getElementById('c-remove').textContent,+document.getElementById('c-swap').textContent,+document.getElementById('c-promote').textContent]`), [2, 1, 1]);
  await click('#restart'); await sleep(200);
  eq('"다시"(새 판) 뒤에도 아이템 유지', await c.ev(`[+document.getElementById('c-remove').textContent,+document.getElementById('c-swap').textContent,+document.getElementById('c-promote').textContent]`), [2, 1, 1]);
  // 게임오버를 만든다 — 큰 냥이를 두 줄로 벽에 끼워 경고선 위까지 채운다.
  // 세로·가로 이웃이 모두 다른 단계라 합쳐지지 않고, 벽과 옆줄에 끼여 무너지지도 않는다.
  // 이게 중요한 이유: 게임오버는 nyang_save 를 지운다. 예전처럼 아이템이 거기에만 있었다면 사 둔 게 날아간다.
  const wall = [];
  [[95, [9, 8, 9, 8]], [295, [8, 9, 8, 9]]].forEach(function (c2) {
    let y = WORLD - R[c2[1][0]];
    c2[1].forEach(function (t, i) {
      if (i) y -= R[c2[1][i - 1]] + R[t];
      wall.push({ x: c2[0], y: y, t: t, a: 0, g: 0 });
    });
  });
  await load({ ls: { nyang_gold: '77', nyang_gold_init: '1', nyang_items: '{"remove":2,"swap":1,"promote":1}', nyang_save: save(wall) } });
  for (let i = 0; i < 48 && !(await vis('#over')); i++) await sleep(250);
  truthy('판이 꽉 차면 게임오버가 난다', await vis('#over'));
  const goldAtOver = await gold();
  eq('게임오버까지 합치기가 없었으니 골드 그대로', goldAtOver, 77);
  eq('게임오버에 진행 저장본은 지워진다', await c.ev(`localStorage.getItem('nyang_save')`), null);
  eq('그래도 산 아이템은 남는다', await c.ev(`localStorage.getItem('nyang_items')`), '{"remove":2,"swap":1,"promote":1}');
  eq('골드도 남는다', +(await c.ev(`localStorage.getItem('nyang_gold')`)), goldAtOver);
  truthy('게임오버 창에 상점 버튼', await vis('#overShop'));
  await shot('08-게임오버.png');
  await click('#overShop'); await sleep(250);
  truthy('게임오버에서 상점이 열린다', await vis('#shopWrap'));
  eq('상점 머리 골드가 지금 골드와 같다', +(await txt('#shopGold')).replace(/,/g, ''), goldAtOver);
  eq('살 수 있는 것만 켜진다', await c.ev(`[].map.call(document.querySelectorAll('.shop-row .buy'), function(b){return b.disabled;})`),
    [60, 100, 180].map(p => goldAtOver < p));
  await shot('08-게임오버-상점.png');
  await click('#shopClose'); await sleep(120);
  await load(null);
  eq('게임오버+새로고침 뒤에도 아이템 유지', await c.ev(`[+document.getElementById('c-remove').textContent,+document.getElementById('c-swap').textContent,+document.getElementById('c-promote').textContent]`), [2, 1, 1]);
  eq('게임오버+새로고침 뒤에도 골드 유지', await gold(), goldAtOver);

  // ---------- 9. 상점 문 + 판 도중에 열면 판이 멈춘다 ----------
  // 11-29 규칙 변경: 예전에는 판 도중 상점이 잠겼다. 이제는 언제나 열리고, 열려 있는 동안 판이 멈춘다.
  log('\n[9] 상점 문 · 판 멈춤');
  await load({ ls: { nyang_gold: '300', nyang_gold_init: '1' }, rnd: 0.5 });
  const cats = () => c.ev(`window.__nm.cats()`);
  truthy('아이템 줄 옆에 상점 버튼이 보인다', await vis('#shopDoor'));
  truthy('상점 버튼에 발바닥 금화 그림', await c.ev(`!!document.querySelector('#shopDoor svg.pawcoin')`));
  eq('그림만이 아니라 글자로도 상점', await txt('#shopDoor .cap'), '상점');
  const doorBox = await c.ev(`(function(){var r=document.getElementById('shopDoor').getBoundingClientRect();
    return [Math.round(r.width),Math.round(r.height)];})()`);
  truthy('손가락이 닿는 크기', doorBox[0] >= 40 && doorBox[1] >= 40, doorBox.join('x'));
  await click('#shopDoor'); await sleep(200);
  truthy('상점 버튼으로 열린다', await vis('#shopWrap'));
  await click('#shopClose'); await sleep(150);
  // 떨어지는 중에 열어 본다
  await tap(200, 300); await sleep(120);
  const m0 = await cats();
  await sleep(200);
  truthy('(기준) 상점을 안 열면 고양이가 떨어지고 있다', JSON.stringify(await cats()) !== JSON.stringify(m0));
  await click('#shopDoor'); await sleep(150);
  truthy('판 도중에도 열린다', await vis('#shopWrap'));
  truthy('열려 있는 동안 멈춤 상태', await c.ev(`window.__nm.paused()`));
  const p1 = await cats();
  await sleep(700);
  eq('상점이 열린 동안 고양이가 멈춘다', await cats(), p1);
  // 모달에 포커스 가둠이 없어 캔버스에 키가 닿을 수 있다 — 그 키로 떨구면 안 된다
  await c.ev(`document.getElementById('game').focus()`);
  for (const kt of ['keyDown', 'keyUp'])
    await c.send('Input.dispatchKeyEvent', { type: kt, key: ' ', code: 'Space', text: ' ', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 });
  await sleep(300);
  eq('상점이 열린 동안 스페이스로 떨구지 못한다', (await cats()).length, p1.length);
  truthy('그 사이 상점은 그대로 열려 있다', await vis('#shopWrap'));
  await click('#shopClose'); await sleep(70);
  const near = await cats();
  const dy = Math.abs(near[0][1] - p1[0][1]);
  // 문턱은 '정상 낙하'와 '밀린 시간 몰아 돌리기'를 가르는 자리다. 멈춰 있던 시간이 1초쯤이라
  // 몰아서 돌리면 400px 넘게 튄다. 정상 낙하는 70ms 에 DROPG=2.6 기준 약 53px 다(12-02 낙하재기.js 실측,
  // DROPG 가 없던 때는 29px 이라 문턱이 30이었다). 낙하를 더 빠르게 바꾸면 이 숫자도 같이 올려야 한다.
  truthy('멈춘 시간을 몰아서 돌리지 않는다(순간이동 없음)', dy < 120, 'dy=' + dy);
  await sleep(350);
  truthy('닫으면 멈춤이 풀린다', !(await c.ev(`window.__nm.paused()`)));
  truthy('닫으면 다시 떨어진다', JSON.stringify(await cats()) !== JSON.stringify(p1));

  // ---------- 9b. 산 아이템을 실제로 써 보기 (updateItemUI 가 저장까지 맡고 있다) ----------
  log('\n[9b] 아이템 사용');
  await load({ ls: { nyang_gold: '0', nyang_gold_init: '1', nyang_items: '{"remove":1,"swap":0,"promote":1}',
    nyang_save: save([{ x: 200, y: 600, t: 3, a: 0, g: 0 }]) } });
  await sleep(700);
  await click('#it-promote'); await sleep(150);
  await tap(200, WORLD - R[3]);                       // 삼색을 초코로 승급
  await sleep(500);
  eq('승급을 쓰면 개수가 준다', await c.ev(`+document.getElementById('c-promote').textContent`), 0);
  eq('쓴 결과가 저장된다', await c.ev(`localStorage.getItem('nyang_items')`), '{"remove":1,"swap":0,"promote":0}');
  eq('승급은 합치기가 아니라 골드를 안 준다', await gold(), 0);
  await click('#it-remove'); await sleep(150);
  await tap(200, WORLD - R[4]);                       // 초코를 없앤다
  await sleep(500);
  eq('제거를 쓰면 개수가 준다', await c.ev(`+document.getElementById('c-remove').textContent`), 0);
  eq('아이템이 다 떨어지면 버튼이 흐려진다', await c.ev(`[].map.call(document.querySelectorAll('.items button.item:not(.shop-door)'), function(b){return b.disabled;})`), [true, true, true]);
  truthy('아이템이 없어도 상점 문은 안 흐려진다', !(await c.ev(`document.getElementById('shopDoor').disabled`)));

  // ---------- 10. 랭킹 UI (서버에는 쓰지 않는다 — URL 차단 상태) ----------
  log('\n[10] 기존 UI 가 그대로 뜨는지');
  await click('#rankBtn'); await sleep(400);
  truthy('랭킹 창 열림', await vis('#rankWrap'));
  truthy('랭킹 목록 자리 있음', (await c.ev(`!!document.getElementById('rkList')`)));
  await click('#rankClose'); await sleep(150);
  truthy('랭킹 창 닫힘', !(await vis('#rankWrap')));
  truthy('도감 띠 10칸', (await c.ev(`document.querySelectorAll('#chainRow .cell').length`)) === 10);
  truthy('아이템 버튼 3개 + 상점 문', (await c.ev(`document.querySelectorAll('.items button.item').length`)) === 4);

  // ---------- 10b. 아케이드 허브로 나가는 숏컷 ----------
  // 누르는 검사는 일부러 안 한다 — 누르면 검사 페이지가 진짜 아케이드로 떠나 뒤 검사가 전부 날아간다.
  log('\n[10b] 허브 숏컷');
  truthy('허브 버튼이 보인다', await vis('#hubBtn'));
  eq('허브 버튼 글자', await txt('#hubBtn'), '← 아케이드');
  truthy('스크린리더 이름이 있다', !!(await c.ev(`document.getElementById('hubBtn').getAttribute('aria-label')`)));
  truthy('아케이드 주소가 코드에 있다', /location\.href\s*=\s*'https:\/\/jelly-arcade\.pages\.dev\/'/.test(srcHtml));
  const hubH = await c.ev(`Math.round(document.getElementById('hubBtn').getBoundingClientRect().height)`);
  truthy('손가락이 닿는 크기', hubH >= 40, '높이 ' + hubH);
  // 443줄 상점 문 검사와 같은 방식의 쌍둥이 — 그 탐침은 #shopDoor 만 토글해서 이 버튼을 못 본다.
  const ctlHub = await c.ev(`(function(){var c=document.querySelector('.controls'), h=document.getElementById('hubBtn');
    var a=Math.round(c.getBoundingClientRect().height); h.style.display='none';
    var b=Math.round(c.getBoundingClientRect().height); h.style.display=''; return [a,b];})()`);
  truthy('허브 버튼 때문에 아랫줄이 한 줄 더 늘지 않는다', Math.abs(ctlHub[0] - ctlHub[1]) < 10, ctlHub.join(' / '));

  // ---------- 11. 금화 그림 / 폰 폭 ----------
  log('\n[11] 금화 그림과 폰 폭');
  await load({ ls: { nyang_gold: '1234', nyang_gold_init: '1' } });
  eq('상단 골드 표시', await txt('#goldNum'), '1,234');
  eq('🪙 이모지를 안 쓴다', await c.ev(`/🪙/.test(document.body.innerText)`), false);
  eq('음각 색(짙은 바탕)', await c.ev(`document.querySelector('.score-card.gold svg.pawcoin circle').getAttribute('fill')`), '#c98f14');
  eq('음각 색(밝은 발바닥)', await c.ev(`document.querySelector('.score-card.gold svg.pawcoin g').getAttribute('fill')`), '#fbe08a');
  // 카드가 하나 늘었다 — 윗줄이 두 줄로 갈라지면 판이 그만큼 깎인다. 한 줄이면 높이가 한 칸(≈42)이다.
  await c.ev(`document.fonts && document.fonts.ready`);
  await sleep(300);
  const topH = await c.ev(`Math.round(document.querySelector('.top').getBoundingClientRect().height)`);
  truthy('점수·최고·골드가 한 줄에 들어간다', topH < 50, '상단 높이 ' + topH);
  truthy('피버 게이지 글자가 안 접힌다', await c.ev(`document.getElementById('fvTxt').getBoundingClientRect().height < 20`));
  truthy('지갑 카드가 상점 문임을 🛍 로 보여준다', await c.ev(`!!document.querySelector('#shopBtn .sh')`));
  // 상점 문을 더해서 아랫줄이 한 줄 더 접히면 그만큼 놀이판이 깎인다 — 문을 숨겼을 때와 높이가 같아야 한다
  const ctlH = await c.ev(`(function(){var c=document.querySelector('.controls'), d=document.getElementById('shopDoor');
    var a=Math.round(c.getBoundingClientRect().height); d.style.display='none';
    var b=Math.round(c.getBoundingClientRect().height); d.style.display=''; return [a,b];})()`);
  truthy('상점 문 때문에 아랫줄이 한 줄 더 늘지 않는다', Math.abs(ctlH[0] - ctlH[1]) < 10, ctlH.join(' / '));
  const noOverflow = await c.ev(`document.documentElement.scrollWidth <= window.innerWidth + 1`);
  truthy('360폭 가로 넘침 없음', noOverflow, 'scrollWidth=' + (await c.ev('document.documentElement.scrollWidth')));
  const cardBox = await c.ev(`(function(){var r=document.querySelector('.score-card.gold').getBoundingClientRect(); return {x:r.x-6,y:r.y-6,width:r.width+12,height:r.height+12};})()`);
  await shot('11-금화확대.png', Object.assign({ scale: 8 }, cardBox));
  await shot('11-상단-360.png');
  // 375 폭
  await c.send('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 2, mobile: true });
  await sleep(400);
  await click('#shopBtn'); await sleep(250);
  truthy('375폭 상점 가로 넘침 없음', await c.ev(`document.documentElement.scrollWidth <= window.innerWidth + 1`));
  truthy('375폭 상점 줄이 안 겹침', await c.ev(`(function(){var rs=document.querySelectorAll('.shop-row'); for(var i=1;i<rs.length;i++){ if(rs[i-1].getBoundingClientRect().bottom > rs[i].getBoundingClientRect().top+1) return false; } return true;})()`));
  await shot('11-상점-375.png');
  await click('#shopClose'); await sleep(150);
  await c.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 2, mobile: true });
  // 어두운 테마 — 금화 색은 테마와 무관하게 고정이라 어두운 바탕에서도 읽혀야 한다
  await c.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await sleep(400);
  await click('#shopBtn'); await sleep(250);
  truthy('어두운 테마에서도 상점이 열린다', await vis('#shopWrap'));
  await shot('11-어두운테마-상점.png');
  await click('#shopClose'); await sleep(120);
  await shot('11-어두운테마.png');
  await c.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await sleep(200);

  // ---------- 11b. 밝은 테마 대비 · 탭 동기화 · 좁은 폰 · 가로 화면 ----------
  log('\n[11b] 대비·탭 동기화·320px·가로 화면');
  await load({ ls: { nyang_gold: '1950', nyang_gold_init: '1', nyang_best: '250000' } });
  const contrast = await c.ev(`(function(){
    function lin(v){ v/=255; return v<=0.03928? v/12.92 : Math.pow((v+0.055)/1.055,2.4); }
    function L(s){ var m=s.match(/\\d+/g); return 0.2126*lin(+m[0])+0.7152*lin(+m[1])+0.0722*lin(+m[2]); }
    var v=document.querySelector('.score-card.gold .val'), card=document.querySelector('.score-card.gold');
    var a=L(getComputedStyle(v).color), b=L(getComputedStyle(card).backgroundColor);
    return Math.round((Math.max(a,b)+0.05)/(Math.min(a,b)+0.05)*100)/100;
  })()`);
  truthy('밝은 테마에서 금화 숫자 대비 4.5:1 이상', contrast >= 4.5, '대비 ' + contrast + ':1');
  // 다른 탭이 바꾼 지갑·아이템을 따라간다(구경만 하는 탭이 산 아이템을 지우던 문제)
  await c.ev(`window.dispatchEvent(new StorageEvent('storage',{key:'nyang_gold',newValue:'777'}))`); await sleep(120);
  eq('다른 탭이 바꾼 골드를 따라간다', await gold(), 777);
  await c.ev(`window.dispatchEvent(new StorageEvent('storage',{key:'nyang_items',newValue:'{"remove":3,"swap":0,"promote":1}'}))`); await sleep(120);
  eq('다른 탭이 산 아이템을 따라간다', await c.ev(`[+document.getElementById('c-remove').textContent,+document.getElementById('c-swap').textContent,+document.getElementById('c-promote').textContent]`), [3, 0, 1]);
  truthy('시작 지원금은 잔액을 먼저 저장하고 플래그를 나중에 박는다', /gold\+=GOLD_START; goldSave\(\);[\s\S]{0,160}setItem\('nyang_gold_init','1'\)/.test(srcHtml));
  // 구매 버튼 터치 크기
  await click('#shopBtn'); await sleep(250);
  const buyBox = await c.ev(`[].map.call(document.querySelectorAll('.shop-row .buy'), function(b){var r=b.getBoundingClientRect(); return [Math.round(r.width),Math.round(r.height)];})`);
  truthy('구매 버튼 높이 44px 이상', buyBox.every(b => b[1] >= 44), JSON.stringify(buyBox));
  await click('#shopClose'); await sleep(120);
  // 320px 폰 — 최고 25만 · 골드 4자리 · 점수 6자리가 겹친 최악 조합
  await c.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 568, deviceScaleFactor: 2, mobile: true });
  await load({ ls: { nyang_gold: '1950', nyang_gold_init: '1', nyang_best: '250000' } });
  await c.ev(`document.fonts && document.fonts.ready`); await sleep(300);
  await c.ev(`document.getElementById('score').textContent='123,456'`); await sleep(150);
  const top320 = await c.ev(`Math.round(document.querySelector('.top').getBoundingClientRect().height)`);
  truthy('320px 에서도 점수·최고·골드가 한 줄', top320 < 50, '상단 높이 ' + top320);
  truthy('320px 가로 넘침 없음', await c.ev(`document.documentElement.scrollWidth <= window.innerWidth + 1`));
  await shot('11b-320-상단.png');
  // 게임오버 창이 판 안에 들어오는지 — 실제 게임오버 대신 창만 띄워 자리를 잰다
  const overFit = await c.ev(`(function(){ var o=document.getElementById('over'); o.hidden=false;
    var b=document.querySelector('.board').getBoundingClientRect(), r=document.getElementById('retry').getBoundingClientRect(),
        h=o.querySelector('h2').getBoundingClientRect();
    return {sh:o.scrollHeight, ch:o.clientHeight, retry:Math.round(r.bottom), bBottom:Math.round(b.bottom), h2:Math.round(h.top), bTop:Math.round(b.top)}; })()`);
  truthy('320px 게임오버 창이 판 안에 들어온다', overFit.sh <= overFit.ch + 1, JSON.stringify(overFit));
  truthy('다시하기 버튼이 판 아래로 안 넘친다', overFit.retry <= overFit.bBottom + 1, JSON.stringify(overFit));
  truthy('제목 윗줄이 판 위로 안 넘친다', overFit.h2 >= overFit.bTop - 1, JSON.stringify(overFit));
  await shot('11b-320-게임오버.png');
  // 가로로 돌린 폰 — 상점 닫기 버튼이 화면 안에 있어야 한다
  await c.send('Emulation.setDeviceMetricsOverride', { width: 800, height: 360, deviceScaleFactor: 2, mobile: true });
  await load({ ls: { nyang_gold: '500', nyang_gold_init: '1' } });
  await click('#shopBtn'); await sleep(250);
  const closeBox = await c.ev(`(function(){var r=document.getElementById('shopClose').getBoundingClientRect();
    var h=document.querySelector('.shop-hd').getBoundingClientRect();
    return {bottom:Math.round(r.bottom), hdTop:Math.round(h.top), vh:window.innerHeight};})()`);
  truthy('가로 화면에서도 닫기 버튼이 화면 안', closeBox.bottom <= closeBox.vh, JSON.stringify(closeBox));
  truthy('가로 화면에서도 상점 머리글이 화면 안', closeBox.hdTop >= 0, JSON.stringify(closeBox));
  await shot('11b-가로-상점.png');
  await click('#shopClose'); await sleep(120);
  await c.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 2, mobile: true });

  // ---------- 12. 콘솔 에러 ----------
  log('\n[12] 콘솔');
  await load({ ls: { nyang_gold: '50', nyang_gold_init: '1' } });
  await sleep(700);
  const errs = c.errors.filter(e => !/supabase|ERR_BLOCKED|net::/i.test(e));
  eq('콘솔 에러 0건 (랭킹 차단 제외)', errs, []);

  log('\n=== 통과 ' + pass + ' · 실패 ' + fail + ' ===');
  fs.writeFileSync(path.join(OUT, '검사기록.txt'), lines.join('\n'), 'utf8');

  try { chrome.kill(); } catch (e) {}
  server.close();
  await sleep(200);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('검사 자체가 터졌다:', e); process.exit(2); });
