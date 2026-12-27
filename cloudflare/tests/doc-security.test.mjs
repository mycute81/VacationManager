// 인쇄·첨부 문서 보안 잠금: /api/notice, /api/pdf, /api/attachment (가짜 이름만 사용)
// - 미로그인 401, 남의 문서 403, 본인 200, 관리자 200
// - 로그인 때 심는 HttpOnly; Secure; SameSite=Lax 쿠키(vm_token)로 브라우저 새 탭·window.open 인쇄 지원
// - 쿠키는 문서 GET에만 쓰이고 상태 변경 POST API에는 쓰이지 않음
// - 연차계(formHtml) 제목 가로 정중앙 정렬(3열 grid 1fr auto 1fr) + 담당 결재란 오른쪽 유지
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import worker from '../src/worker.js';

let pass = 0;
const check = (name, cond, extra = '') => {
  if (!cond) { console.error('FAIL', name, extra); process.exit(1); }
  pass++; console.log('ok', name);
};

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
const DB = {
  prepare(sql) {
    return {
      _args: [],
      bind(...args) { this._args = args; return this; },
      async first() { return sqlite.prepare(sql).get(...this._args) || null; },
      async all() { return { results: sqlite.prepare(sql).all(...this._args) }; },
      async run() { sqlite.prepare(sql).run(...this._args); return {}; },
    };
  },
  async batch(stmts) { for (const s of stmts) await s.run(); },
};
// R2(증빙 파일) 가짜 저장소
const files = new Map();
const FILES = {
  async put(key, bytes, opts) { files.set(key, { bytes, httpMetadata: (opts || {}).httpMetadata || {} }); },
  async get(key) {
    const f = files.get(key);
    return f ? { body: f.bytes, httpMetadata: f.httpMetadata } : null;
  },
};
const env = { DB, FILES, ASSETS: { fetch: async () => new Response('') } };

async function raw(path, { method = 'GET', token, cookie, payload } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (cookie) headers.Cookie = cookie;
  if (payload !== undefined) headers['Content-Type'] = 'application/json';
  const res = await worker.fetch(new Request('http://test' + path, {
    method, headers, body: payload !== undefined ? JSON.stringify(payload) : undefined,
  }), env);
  const text = await res.text();
  let body = null; try { body = JSON.parse(text); } catch (e) {}
  return { status: res.status, body, text, headers: res.headers, setCookie: res.headers.get('Set-Cookie') || '' };
}
const api = (action, payload = {}, token = '') => raw('/api/' + action, { method: 'POST', token, payload });
const sha256 = s => createHash('sha256').update(s).digest('hex');

const Y = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 4);

// ---------- 준비: 직원 2명 + 신청서(증빙 첨부 포함) + 촉진 고지서 ----------
const adminLogin = await api('login', { user: 'admin', pw: 'admin' });
const at = adminLogin.body.token;
check('관리자 로그인 성공', adminLogin.status === 200 && !!at);
check('관리자 로그인 응답에 인쇄용 쿠키(Set-Cookie)',
  adminLogin.setCookie.startsWith('vm_token=' + at + ';') && adminLogin.setCookie.includes('Path=/')
  && adminLogin.setCookie.includes('Max-Age=2592000') && adminLogin.setCookie.includes('HttpOnly')
  && adminLogin.setCookie.includes('Secure') && adminLogin.setCookie.includes('SameSite=Lax'), adminLogin.setCookie);

await api('importEmployees', { employees: [
  { name: '홍길동', company: '회사A', dept: '가상빌딩A', pos: '소장', total: 15 },
  { name: '김철수', company: '회사B', dept: '예시빌딩B', pos: '미화', total: 16 },
] }, at);
const hongLogin = await api('login', { user: '홍길동', pw: '1234' });
const kimLogin = await api('login', { user: '김철수', pw: '1234' });
const ht = hongLogin.body.token, kt = kimLogin.body.token;
check('직원 로그인 성공 + 직원 쿠키에도 HttpOnly; Secure; SameSite=Lax',
  hongLogin.status === 200 && !!ht && !!kt
  && hongLogin.setCookie.startsWith('vm_token=' + ht + ';') && hongLogin.setCookie.includes('HttpOnly')
  && hongLogin.setCookie.includes('Secure') && hongLogin.setCookie.includes('SameSite=Lax'), hongLogin.setCookie);

const ATT_TEXT = '증빙 파일 내용입니다';
const hongSub = await api('submit', {
  kind: '연차', start: Y + '-03-02', end: Y + '-03-02', reason: '개인 사정',
  fileBase64: Buffer.from(ATT_TEXT, 'utf8').toString('base64'), fileName: '증빙.txt', fileType: 'text/plain',
}, ht);
const kimSub = await api('submit', { kind: '연차', start: Y + '-03-03', end: Y + '-03-03', reason: '병원' }, kt);
const hongReq = hongSub.body.id, kimReq = kimSub.body.id;
check('홍길동 신청서(첨부 포함)·김철수 신청서 생성', !!hongReq && !!kimReq);
await api('decide', { id: hongReq, action: 'approve1' }, at);
await api('decide', { id: kimReq, action: 'approve1' }, at);
// 홍길동 휴가취소신청서(제목이 긴 양식) 하나 더
const hongCancel = await api('submit', { cancelOf: hongReq, reason: '취소' }, ht);
const cancelReq = hongCancel.body.id;
check('홍길동 취소신청서 생성', !!cancelReq);

const promo0 = (await api('promotionData', { year: Y }, at)).body;
const hongPro = promo0.promotions.find(p => p.name === '홍길동').id;
const kimPro = promo0.promotions.find(p => p.name === '김철수').id;
const s1 = await api('promotionSave', { id: hongPro, stage: '1', date: Y + '-07-05' }, at);
const s2 = await api('promotionSave', { id: hongPro, stage: '2', date: Y + '-10-30', dates: [{ date: Y + '-12-28', days: 1 }] }, at);
const s1k = await api('promotionSave', { id: kimPro, stage: '1', date: Y + '-07-06' }, at);
check('고지서 저장(홍길동 1·2차, 김철수 1차)', s1.body.ok && s2.body.ok && s1k.body.ok, JSON.stringify([s1.body, s2.body, s1k.body]));

// ---------- 1. 미로그인 → 401 ----------
for (const [label, path] of [
  ['1차 고지서', '/api/notice/' + hongPro + '?stage=1'],
  ['2차 통보서', '/api/notice/' + hongPro + '?stage=2'],
  ['신청서 PDF', '/api/pdf/' + hongReq],
  ['첨부 파일', '/api/attachment/' + hongReq],
  ['없는 번호 고지서', '/api/notice/does-not-exist'],
  ['없는 번호 신청서', '/api/pdf/does-not-exist'],
]) {
  const r = await raw(path);
  check(`미로그인 ${label} → 401 권한이 없습니다.`, r.status === 401 && r.body && r.body.error === '권한이 없습니다.', r.status + ' ' + r.text.slice(0, 80));
}
const bad = await raw('/api/pdf/' + hongReq, { token: 'not-a-real-token' });
check('위조 Bearer 토큰 → 401', bad.status === 401 && bad.body.error === '권한이 없습니다.');
const badCookie = await raw('/api/notice/' + hongPro + '?stage=1', { cookie: 'vm_token=forged-token' });
check('위조 쿠키 → 401', badCookie.status === 401 && badCookie.body.error === '권한이 없습니다.');

// 만료된 세션 → 401
const oldLogin = await api('login', { user: '홍길동', pw: '1234' });
sqlite.prepare('UPDATE sessions SET expires=? WHERE token_hash=?').run('2000-01-01T00:00:00.000Z', sha256(oldLogin.body.token));
const oldBearer = await raw('/api/pdf/' + hongReq, { token: oldLogin.body.token });
const oldCookie = await raw('/api/notice/' + hongPro + '?stage=1', { cookie: 'vm_token=' + oldLogin.body.token });
check('만료 세션(Bearer) → 401', oldBearer.status === 401 && oldBearer.body.error === '권한이 없습니다.');
check('만료 세션(쿠키) → 401', oldCookie.status === 401 && oldCookie.body.error === '권한이 없습니다.');

// ---------- 2. 다른 직원(김철수) → 403 ----------
for (const [label, path] of [
  ['홍길동 1차 고지서', '/api/notice/' + hongPro + '?stage=1'],
  ['홍길동 2차 통보서', '/api/notice/' + hongPro + '?stage=2'],
  ['홍길동 연차계', '/api/pdf/' + hongReq],
  ['홍길동 취소신청서', '/api/pdf/' + cancelReq],
  ['홍길동 증빙 첨부', '/api/attachment/' + hongReq],
]) {
  const r = await raw(path, { token: kt });
  check(`타 직원 ${label} → 403 본인 문서만 볼 수 있습니다.`, r.status === 403 && r.body && r.body.error === '본인 문서만 볼 수 있습니다.', r.status + ' ' + r.text.slice(0, 80));
  check(`타 직원 ${label} 본문에 이름·내용 미노출`, !r.text.includes('홍길동') && !r.text.includes(ATT_TEXT));
}
const adm = await api('adminData', {}, kt);
check('일반 직원 관리자 API(adminData) 호출 차단', (adm.status === 401 || adm.status === 403) && adm.body && adm.body.error === '권한이 없습니다.', adm.status + ' ' + adm.text.slice(0, 60));

// ---------- 3. 본인 → 200 ----------
const own1 = await raw('/api/notice/' + hongPro + '?stage=1', { token: ht });
check('본인 1차 고지서 200', own1.status === 200 && own1.text.includes('연차유급휴가 사용 촉구서'));
for (const t of ['class="qrbox"', '성명 <b>홍길동</b>', '아이디 <b>홍길동</b>', '초기 비밀번호 <b>1234</b>',
  '① 휴대폰 <b>카메라</b>로 위 QR 코드를 비추고 <b>노란 링크</b>를 누르세요.',
  '② <b>아이디 · 비밀번호</b>로 로그인하세요.',
  '③ 본인 <b>촉진 고지서</b> 확인 후 날짜 선택·서명하고 <b>[제출]</b> 누르세요!',
  '@media print', 'min-height:295mm', 'window.print()'])
  check('본인 1차 고지서 내용 유지: ' + t, own1.text.includes(t));
const own2 = await raw('/api/notice/' + hongPro + '?stage=2', { token: ht });
check('본인 2차 통보서 200', own2.status === 200 && own2.text.includes('미사용 연차유급휴가 사용시기 지정 통보서'));
const ownPdf = await raw('/api/pdf/' + hongReq, { token: ht });
check('본인 연차계 200', ownPdf.status === 200 && ownPdf.text.includes('연 차 계') && ownPdf.text.includes('>홍길동<'));
const ownCancel = await raw('/api/pdf/' + cancelReq, { token: ht });
check('본인 취소신청서 200', ownCancel.status === 200 && ownCancel.text.includes('휴가취소신청서'));
const ownAtt = await raw('/api/attachment/' + hongReq, { token: ht });
check('본인 증빙 첨부 200 + 원본 내용', ownAtt.status === 200 && ownAtt.text === ATT_TEXT);
check('첨부 응답 헤더(파일명·비캐시)', (ownAtt.headers.get('Content-Disposition') || '').includes('attachment') && (ownAtt.headers.get('Cache-Control') || '').includes('no-store'));
check('문서 응답은 캐시 저장 안 함(no-store)', (ownPdf.headers.get('Cache-Control') || '').includes('no-store') && (own1.headers.get('Cache-Control') || '').includes('no-store'));
const kimOwnPdf = await raw('/api/pdf/' + kimReq, { token: kt });
check('김철수 본인 신청서 200', kimOwnPdf.status === 200 && kimOwnPdf.text.includes('>김철수<'));
const kimOwnNotice = await raw('/api/notice/' + kimPro + '?stage=1', { token: kt });
check('김철수 본인 고지서 200', kimOwnNotice.status === 200 && kimOwnNotice.text.includes('연차유급휴가 사용 촉구서'));

// ---------- 4. 관리자 → 200 (Bearer, 모든 문서) ----------
for (const [label, path] of [
  ['1차 고지서', '/api/notice/' + hongPro + '?stage=1'],
  ['2차 통보서', '/api/notice/' + hongPro + '?stage=2'],
  ['김철수 고지서', '/api/notice/' + kimPro + '?stage=1'],
  ['연차계', '/api/pdf/' + hongReq],
  ['취소신청서', '/api/pdf/' + cancelReq],
  ['증빙 첨부', '/api/attachment/' + hongReq],
]) {
  const r = await raw(path, { token: at });
  check(`관리자 ${label} 200`, r.status === 200, r.status + ' ' + r.text.slice(0, 80));
}

// ---------- 5. 쿠키 인증(브라우저 새 탭·window.open 인쇄 경로) ----------
const ck1 = await raw('/api/notice/' + hongPro + '?stage=1', { cookie: 'vm_token=' + ht });
check('쿠키만으로 본인 고지서 200', ck1.status === 200 && ck1.text.includes('연차유급휴가 사용 촉구서'));
const ck2 = await raw('/api/pdf/' + hongReq, { cookie: 'vm_token=' + ht });
check('쿠키만으로 본인 연차계 200', ck2.status === 200 && ck2.text.includes('연 차 계'));
const ck3 = await raw('/api/pdf/' + hongReq, { cookie: 'vm_token=' + kt });
check('쿠키만으로 타 직원 신청서 → 403', ck3.status === 403 && ck3.body.error === '본인 문서만 볼 수 있습니다.');
const ck4 = await raw('/api/attachment/' + hongReq, { cookie: 'vm_token=' + ht });
check('쿠키만으로 본인 첨부 200', ck4.status === 200 && ck4.text === ATT_TEXT);
const ck5 = await raw('/api/notice/' + hongPro + '?stage=1', { cookie: 'theme=dark; vm_token=' + at + '; lang=ko' });
check('여러 쿠키 중 vm_token 읽기(관리자) 200', ck5.status === 200);
const ck6 = await raw('/api/pdf/' + hongReq, { cookie: 'vm_token=' + at });
check('관리자 쿠키 200', ck6.status === 200);
// 쿠키는 상태 변경 POST API에 쓰이지 않는다 (CSRF 방지)
const ckPost = await raw('/api/adminData', { method: 'POST', cookie: 'vm_token=' + at, payload: {} });
check('쿠키만으로 관리자 POST API 호출 → 401(헤더 인증만 허용)', ckPost.status === 401 && ckPost.body.error === '로그인이 필요합니다.', ckPost.status + ' ' + ckPost.text.slice(0, 60));
const ckPostEmp = await raw('/api/me', { method: 'POST', cookie: 'vm_token=' + ht, payload: {} });
check('쿠키만으로 직원 POST API(me) 호출 → 401', ckPostEmp.status === 401);

// ---------- 6. sessionCookie(기존 로그인 브라우저에 쿠키 다시 심기) + logout ----------
const sync = await api('sessionCookie', {}, ht);
check('sessionCookie: Bearer 토큰으로 쿠키 발급', sync.status === 200 && sync.body.ok === true && sync.body.role === 'employee'
  && sync.setCookie.startsWith('vm_token=' + ht + ';') && sync.setCookie.includes('HttpOnly') && sync.setCookie.includes('Secure')
  && sync.setCookie.includes('SameSite=Lax') && sync.setCookie.includes('Path=/'), sync.setCookie);
const syncNo = await api('sessionCookie', {});
check('sessionCookie: 토큰 없으면 401', syncNo.status === 401);
const syncBad = await api('sessionCookie', {}, 'bogus');
check('sessionCookie: 위조 토큰이면 401', syncBad.status === 401);

const ht2 = (await api('login', { user: '홍길동', pw: '1234' })).body.token;
const lo = await api('logout', {}, ht2);
check('logout: 200 + 쿠키 만료(Max-Age=0)', lo.status === 200 && lo.body.ok === true
  && lo.setCookie.startsWith('vm_token=;') && lo.setCookie.includes('Max-Age=0') && lo.setCookie.includes('HttpOnly'), lo.setCookie);
const afterLo = await raw('/api/pdf/' + hongReq, { token: ht2 });
const afterLoCk = await raw('/api/pdf/' + hongReq, { cookie: 'vm_token=' + ht2 });
check('logout 후 세션 삭제 → Bearer 401', afterLo.status === 401);
check('logout 후 세션 삭제 → 쿠키 401', afterLoCk.status === 401);
const stillOk = await raw('/api/pdf/' + hongReq, { token: ht });
check('logout는 다른 세션에 영향 없음(본인 토큰 유지)', stillOk.status === 200);
const loNo = await api('logout', {});
check('logout: 토큰 없어도 조용히 성공 + 쿠키 만료', loNo.status === 200 && loNo.setCookie.includes('Max-Age=0'));

// ---------- 7. 연차계(formHtml) 제목 가로 정중앙 + 담당 결란 오른쪽 유지 ----------
const pdf = ownPdf.text;
check('제목 정중앙: .head 가로 가운데 flex(시트 전체 폭 기준)', pdf.includes('.head{position:relative;display:flex;align-items:flex-end;justify-content:center;min-height:23.7mm;margin-bottom:7mm}'));
check('제목 h1 가운데 정렬 + letter-spacing 보정(text-indent:14px)',
  pdf.includes('h1{font-size:30px;letter-spacing:14px;text-indent:14px;margin:0;font-weight:800;white-space:nowrap;text-align:center}'));
check('취소신청서 h1 보정(text-indent:4px)', pdf.includes('h1.cancel{font-size:25px;letter-spacing:4px;text-indent:4px}'));
check('담당 결란은 오른쪽 위 제자리(절대 배치 right/bottom 0) · 폭 24mm 유지', pdf.includes('.approve{position:absolute;right:0;bottom:0;width:24mm}'));
check('제목과 결란 순서(제목 먼저, 결란 표 다음)', /<div class="head">\s*<h1>연 차 계<\/h1>\s*<table class="approve">/.test(pdf));
check('모바일 폭 미디어쿼리: 제목 축소 시 text-indent·결란 폭 보정',
  pdf.includes('h1{font-size:24px;letter-spacing:8px;text-indent:8px}h1.cancel{font-size:19px;letter-spacing:2px;text-indent:2px}')
  && pdf.includes('.approve{width:20mm}'));
check('아주 좁은 화면(≤340px)에서는 제목을 줄여 결란과 겹침 방지',
  pdf.includes('@media(max-width:340px){') && pdf.includes('h1{font-size:19px;letter-spacing:5px;text-indent:5px}h1.cancel{font-size:15px;letter-spacing:1px;text-indent:1px}')
  && pdf.includes('.approve{width:18mm}'));
check('취소신청서도 같은 가운데 정렬 구조', ownCancel.text.includes('<h1 class="cancel">휴가취소신청서</h1>')
  && ownCancel.text.includes('justify-content:center') && ownCancel.text.includes('position:absolute;right:0;bottom:0'));
check('양식 나머지 요소 유지(관리번호 좌상단·담당 1칸·A4 1장)',
  pdf.indexOf('관리번호') < pdf.indexOf('연 차 계') && pdf.includes('>담당<') && !pdf.includes('팀장') && pdf.includes('min-height:297mm'));

console.log(`\n인쇄·첨부 문서 보안 + 양식 정렬 ${pass}개 검사 전부 통과`);
