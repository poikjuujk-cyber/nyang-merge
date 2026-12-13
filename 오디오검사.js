// 젤리 아케이드 세 게임이 '음소거면 폰의 오디오를 놓는다' 정책을 지키는지 소스에서 확인한다
// 사용: node 오디오검사.js   (냥냥머지 폴더에서. 소스 셋과 배포 산출물 셋을 함께 본다)
'use strict';
const fs=require('fs'), path=require('path');

const SRC=[
  { name:'1호 머지',  file:'cat-merge.html',                     wake:'audioWake',          sess:'toPlaybackSession' },
  { name:'2호 구출',  file:'../냥냥구출/cat-rescue.src.html',    wake:'ac',                 sess:'toPlayback' },
  { name:'3호 배웅',  file:'../냥냥배웅/sendoff.src.html',        wake:'ac',                 sess:'toPlayback' },
];
const BUILT=[
  { name:'머지 배포',  file:'public/nyang-merge/index.html' },
  { name:'구출 배포',  file:'public/nyang-rescue/index.html' },
  { name:'배웅 배포',  file:'public/nyang-sendoff/index.html' },
];

let fail=0, pass=0;
function chk(who,what,ok,why){
  if(ok){ pass++; return; }
  fail++; console.log('  X '+who+' — '+what+(why?('  ('+why+')'):''));
}

console.log('— 소스 ----------------------');
for(const g of SRC){
  const p=path.join(__dirname,g.file);
  if(!fs.existsSync(p)){ chk(g.name,'파일이 없다',false,g.file); continue; }
  // 줄 전체 주석은 떼고 본다 — 주석에 적은 '쓰면 안 되는 코드'가 검사에 걸리면 거짓 양성이다
  const s=fs.readFileSync(p,'utf8').split('\n').filter(function(l){ return !/^\s*\/\//.test(l); }).join('\n');

  // 1. playback 세션·무음 루프는 옵트인 뒤에만
  chk(g.name,'LOUD 플래그를 읽는다', /localStorage\.getItem\('nyang_loud'\)/.test(s));
  const sessFn=s.indexOf('function '+g.sess);
  const sessHead=sessFn<0?'':s.slice(sessFn, sessFn+260);
  chk(g.name, g.sess+'() 입구에 LOUD 가드', /if\s*\(!\s*LOUD/.test(sessHead),
      'playback 세션과 무음 WAV 루프가 기본 경로에서 돌면 남의 앱 소리를 끊는다');

  // 2. 놓을 때는 플레이어를 파괴한다 — pause 로는 안드로이드 포커스가 안 풀린다
  chk(g.name,'dropSilent() 가 있다', /function dropSilent/.test(s));
  chk(g.name,'src 를 떼고 load() 한다', /removeAttribute\('src'\)[\s\S]{0,40}\.load\(\)/.test(s));
  chk(g.name,"silentEl.src='' 를 쓰지 않는다", !/silentEl\.src\s*=\s*['"]['"]/.test(s),
      '문서 URL 을 미디어로 로드하려 든다');
  chk(g.name,'quietSession 이 dropSilent 를 부른다', /function quietSession[\s\S]{0,400}?dropSilent\(\)/.test(s));
  chk(g.name,"quietSession 이 type='auto' 로 되돌린다", /function quietSession[\s\S]{0,400}?type\s*=\s*'auto'/.test(s));

  // 3. 음소거면 만들지도 깨우지도 않는다
  const wakeFn=s.indexOf('function '+g.wake+'(');
  const wakeHead=wakeFn<0?'':s.slice(wakeFn, wakeFn+200);
  chk(g.name, g.wake+'() 입구에 muted 가드', /if\s*\(\s*muted\s*\)\s*return/.test(wakeHead),
      '터치·버튼이 전부 이 함수로 들어온다');

  // 4. 음소거 경로에 suspend 가 없다 — 예약된 BGM 음이 얼어붙었다가 되살아난다
  const mute=s.match(/if\s*\(\s*muted\s*\)\s*\{[^}]*\}/g)||[];
  chk(g.name,'음소거 경로에 suspend 가 없다', !mute.some(m=>/suspend/.test(m)),
      'bgmStop 의 페이드가 끝나기 전에 시계가 멈춘다');

  // 5. 놓는 시점 셋
  chk(g.name,'pagehide 에서도 놓는다', /addEventListener\('pagehide'/.test(s),
      '아이폰 앱 전환은 visibilitychange 를 빠뜨리는 경로가 있다');
  // 머지는 goQuiet() 한 겹을 거친다 — 그 안에서 quietSession 을 부르면 같은 것이다
  chk(g.name,'visibilitychange 에서 오디오를 놓는다',
      /visibilitychange[\s\S]{0,400}?(quietSession|goQuiet)\(\)/.test(s)
      && /function goQuiet[\s\S]{0,200}?quietSession\(\)/.test(s) === /goQuiet\(\)/.test(s.match(/visibilitychange[\s\S]{0,400}/)[0]));

  // 6. 음소거 토글이 실제로 놓는다
  chk(g.name,'음소거 토글이 quietSession 을 부른다',
      /(muted\s*=\s*!\s*muted|muted\s*=\s*!on)[\s\S]{0,400}?quietSession\(\)/.test(s));

  // 7. 음소거가 BGM 도 끈다
  chk(g.name,'BGM 틱에 muted 조건', /function bgmTick[\s\S]{0,200}?muted/.test(s) || /BGM\.on\s*\|\|\s*muted/.test(s) || /muted\s*\|\|\s*document\.hidden/.test(s));
}

console.log('— 배포 산출물 ----------------------');
for(const g of BUILT){
  const p=path.join(__dirname,g.file);
  if(!fs.existsSync(p)){ chk(g.name,'빌드가 안 돼 있다',false,g.file+' — build 를 먼저 돌린다'); continue; }
  const s=fs.readFileSync(p,'utf8');
  chk(g.name,'패치가 빌드에 실려 있다', /function dropSilent/.test(s) && /nyang_loud/.test(s),
      '소스만 고치고 빌드를 안 돌렸다');
}

console.log('');
console.log(fail? ('실패 '+fail+'건 · 통과 '+pass+'건') : ('OK 전부 통과 ('+pass+'건)'));
process.exit(fail?1:0);
