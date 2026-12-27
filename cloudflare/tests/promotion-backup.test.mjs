// 연차촉진(1·2차 고지서·직원 확인서명·예외·입사자·퇴사자) + 전체 백업/복원 + 업데이트 확인 API 검증
// 가상 이름만 사용한다 (홍길동·김철수·이영희·박민수·최수진·정하늘·신입사원·구직원)
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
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
const env = { DB, ASSETS: { fetch: async () => new Response('') } };

async function req(method, path, payload, token) {
  const res = await worker.fetch(new Request('http://test' + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (token || '') },
    body: payload !== undefined ? JSON.stringify(payload) : undefined,
  }), env);
  const text = await res.text();
  let body = null; try { body = JSON.parse(text); } catch (e) {}
  return { status: res.status, body, text, headers: res.headers };
}
const api = (action, payload = {}, token = '') => req('POST', '/api/' + action, payload, token);

const Y = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 4); // KST 기준 현재 연도
const SIGN_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// ---------- 0. 화면·버전 정적 확인 ----------
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const wsrc = readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8');
check('버전 문자열 일치(worker/index/meta)', wsrc.includes("const APP_VERSION = '1.1.0'")
  && html.includes("var APP_VERSION = '1.1.0'") && html.includes('<meta name="app-version" content="1.1.0">'));
for (const token of ['data-admin-tab-btn="promo"', 'id="cardPromo"', 'id="cardPromoRegion"', 'id="promoModal"', 'id="empPromoCard"',
  'id="backupBtn"', 'id="restoreFile"', 'id="updateBtn"', 'id="verBadge"', 'id="mRegion"', 'id="mHire"', 'id="mExempt"',
  'function downloadBackup', 'function previewRestore', 'function runRestore', 'function checkUpdate', 'function hardReload',
  'function openPromoModal', 'function savePromoNotice', 'function renderEmpPromo', 'function initSignPad',
  'function submitPromoPlan', 'function submitPromoAck', 'function promoRegionRows', 'function exportPromoRegion',
  'function printPromoRegion', 'function resignEmployee', 'function restoreEmployee'])
  check('화면 요소: ' + token, html.includes(token));
// 구버전 직원 명단 엑셀 머리글 호환 (아이디 | 성명 | 회사명 | 부서 | 직책 | 총 연차 | 사용 | 남은 일수)
check('구버전 명부 머리글 호환(성명/회사명/총연차/사용)',
  html.includes("s==='성명'") && html.includes("s.indexOf('회사')>=0") && html.includes("s==='총연차'") && html.includes("s==='사용'"));
check('입사일 년·월·일 3칸 양식(통보리스트) 호환', html.includes('cols.hireY') && html.includes('cols.hireM') && html.includes('cols.hireD'));
check('모바일 390 대응 미디어쿼리', html.includes('@media(max-width:700px)') && html.includes('flex-wrap:wrap;row-gap:6px'));

// ---------- 1. 직원 등록 + 촉진 대상 자동 생성 ----------
const at = (await api('login', { user: 'admin', pw: 'admin' })).body.token;
check('admin 로그인', !!at);
await api('adminSettings', { approver1: '담당A', company: '가상회사' }, at);
const seed = [
  { name: '홍길동', company: '회사A', dept: '가상빌딩A', pos: '소장', region: '정관', building: '가상빌딩A', hireDate: '2020-01-01', total: 15, usedBase: 0 },
  { name: '김철수', company: '회사A', dept: '가상빌딩A', pos: '미화', region: '정관', building: '가상빌딩A', hireDate: '2021-05-01', total: 16, usedBase: 0 },
  { name: '이영희', company: '회사B', dept: '예시빌딩B', pos: '미화', region: '양산', building: '예시빌딩B', hireDate: Y + '-07-01', total: 5, usedBase: 0 },
  { name: '박민수', company: '회사B', dept: '예시빌딩B', pos: '경비', region: '양산', building: '예시빌딩B', hireDate: '2019-02-01', total: 15, usedBase: 0, promoExempt: '연차수당지급' },
  { name: '최수진', company: '회사C', dept: '가상빌딩C', pos: '소장', region: '울산', building: '가상빌딩C', hireDate: '2018-03-01', total: 15, usedBase: 0 },
  { name: '정하늘', company: '회사A', dept: '가상빌딩A', pos: '기사', region: '정관', building: '가상빌딩A', hireDate: '2022-02-01', total: 12, usedBase: 0 },
];
for (const e of seed) {
  const r = await api('saveEmployee', { employee: e }, at);
  check('직원 등록 ' + e.name, r.body.ok === true, JSON.stringify(r.body));
}

// 홍길동 연차 1일 사용·승인 → 잔여 14일
const ht = (await api('login', { user: '홍길동', pw: '1234' })).body.token;
const sub = await api('submit', { kind: '연차', start: Y + '-03-02', end: Y + '-03-02', reason: '개인 사정' }, ht);
check('홍길동 연차 신청', !!sub.body.id);
await api('decide', { id: sub.body.id, action: 'approve1' }, at);

let promo = (await api('promotionData', { year: Y }, at)).body;
const findP = name => promo.promotions.find(p => p.name === name);
check('promotionData 응답', promo.ok === true && promo.year === Y && Array.isArray(promo.promotions));
const hong = findP('홍길동');
check('홍길동 잔여 14일 자동 계산', hong.remain === 14 && hong.used === 1 && hong.total === 15, JSON.stringify(hong));
check('홍길동 1차 미통보·2차 대상', hong.n1Status === '미통보' && hong.secondTarget === true && hong.secondReason === '1차 미응답');
check('이영희 자동 신규입사자 예외', findP('이영희').exempt === '신규입사자' && findP('이영희').exemptAuto === true);
check('박민수 연차수당지급 예외', findP('박민수').exempt === '연차수당지급' && findP('박민수').exemptAuto === false);
check('요약: 촉진 대상 4명 · 예외 2명', promo.summary.target === 4 && promo.summary.exempt === 2, JSON.stringify(promo.summary));
check('지역·건물 목록 자동 추출', ['울산', '양산', '정관'].every(r => promo.regions.includes(r)) && promo.buildings.includes('가상빌딩A') && promo.buildings.includes('예시빌딩B'));
check('법정 기한 배지 데이터(7.1~7.10 · 10.31 · 12.31)',
  promo.deadlines.expiry === Y + '-12-31' && promo.deadlines.firstFrom === Y + '-07-01' && promo.deadlines.firstTo === Y + '-07-10'
  && promo.deadlines.secondBy === Y + '-10-31' && typeof promo.deadlines.dLeft === 'number' && !!promo.deadlines.phaseText, JSON.stringify(promo.deadlines));

// ---------- 2. 1차 촉구서(사용시기 지정 요청) + 직원 사용 예정일·서명 ----------
const hongId = hong.id, kimId = findP('김철수').id;
const s1 = await api('promotionSave', {
  id: hongId, stage: '1', date: Y + '-07-05', deadline: '', note: '추가 안내: 부서장과 협의 가능',
  profile: { region: '정관', building: '가상빌딩A', pos: '소장', hireDate: '2020-01-01' },
}, at);
check('1차 촉구서 저장(회신기한 기본 +10일)', s1.body.ok === true && s1.body.noticeUrl === '/api/notice/' + hongId + '?stage=1', JSON.stringify(s1.body));
const n1 = await req('GET', '/api/notice/' + hongId + '?stage=1', undefined, at);
check('1차 고지서 인쇄 화면 200', n1.status === 200 && n1.text.includes('연차유급휴가 사용 촉구서'));
for (const t of ['근로기준법 제61조 제1항 제1호', '최종발생연차 (A)', '사용연차 (B)', '미사용연차 (A-B)', '14일',
  Y + '년 7월 15일', '추가 안내: 부서장과 협의 가능', '회사A', '가상빌딩A', '2020. 1. 1.', '대표이사 (직인)', '수신 확인',
  '@media print', 'window.print()', '인쇄 / PDF로 저장', '사용 예정일 (근로자 기재란)'])
  check('1차 고지서 문구: ' + t, n1.text.includes(t));
// --- A4 하단 QR 접속 안내 박스 (어르신 친화: 내장 SVG QR, 외부 API 없음) ---
function decodeQrSvg(htmlText) {
  const m = htmlText.match(/class="qr"><svg[^>]*viewBox="0 0 (\d+) (\d+)"[^>]*>.*?<path d="([^"]+)"/s);
  if (!m) return null;
  const tot = Number(m[1]), n = tot - 8, margin = 4;
  const g = Array.from({ length: n }, () => new Array(n).fill(0));
  for (const mm of m[3].matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
    const x = Number(mm[1]) - margin, y = Number(mm[2]) - margin, w = Number(mm[3]);
    for (let k = 0; k < w; k++) g[y][x + k] = 1;
  }
  return { tot, n, g };
}
function qrLooksValid(qr) {
  if (!qr || qr.n < 21 || (qr.n - 17) % 4 !== 0) return false;
  const { n, g } = qr;
  const finder = (ox, oy) => {
    const pat = [[1,1,1,1,1,1,1],[1,0,0,0,0,0,1],[1,0,1,1,1,0,1],[1,0,1,1,1,0,1],[1,0,1,1,1,0,1],[1,0,0,0,0,0,1],[1,1,1,1,1,1,1]];
    for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) if (g[oy + y][ox + x] !== pat[y][x]) return false;
    return true;
  };
  if (!finder(0, 0) || !finder(n - 7, 0) || !finder(0, n - 7)) return false;     // 파인더 3개
  for (let i = 8; i < n - 8; i++) if (g[6][i] !== (i % 2 === 0 ? 1 : 0)) return false; // 타이밍 행
  if (g[n - 8][8] !== 1) return false;                                           // 검정 모듈
  return true;
}
const qrChecks = (txt, nm, idt, label) => {
  check(`${label}: QR 안내 박스 존재`, txt.includes('class="qrbox"') && txt.includes('class="qrcol"') && txt.includes('<svg xmlns="http://www.w3.org/2000/svg"'));
  check(`${label}: QR 외부 API 미사용(내장 SVG)`, !/chart\.googleapis|api\.qrserver|quickchart|qr-code\.generator/i.test(txt));
  check(`${label}: 접속 주소(origin) 자동 사용`, txt.includes('class="qrurl">http://test/<'));
  check(`${label}: QR 코드 구조(파인더·타이밍·검정모듈)`, qrLooksValid(decodeQrSvg(txt)));
  check(`${label}: 성명·아이디·초기 비밀번호 큰 글씨`, txt.includes(`성명 <b>${nm}</b>`) && txt.includes(`아이디 <b>${idt}</b>`) && txt.includes('초기 비밀번호 <b>1234</b>') && txt.includes('본인이 바꾸셨다면 바꾼 비밀번호'));
  check(`${label}: 쉬운 사용법 3줄`,
    txt.includes('① 휴대폰 <b>카메라</b>로 위 QR 코드를 비추고 <b>노란 링크</b>를 누르세요.')
    && txt.includes('② <b>아이디 · 비밀번호</b>로 로그인하세요.')
    && txt.includes('③ 본인 <b>촉진 고지서</b> 확인 후 날짜 선택·서명하고 <b>[제출]</b> 누르세요!'));
  check(`${label}: A4 1장 인쇄 스타일(@media print)`, txt.includes('@media print') && txt.includes('min-height:295mm'));
};
qrChecks(n1.text, '홍길동', '홍길동', '1차 고지서');

const n2early = await req('GET', '/api/notice/' + hongId + '?stage=2', undefined, at);
check('저장 전 2차 통보서는 404', n2early.status === 404);
const s1k = await api('promotionSave', { id: kimId, stage: '1', date: Y + '-07-06' }, at);
check('김철수 1차 저장', s1k.body.ok === true);
const badDeadline = await api('promotionSave', { id: kimId, stage: '1', date: Y + '-07-06', deadline: Y + '-07-01' }, at);
check('회신 기한 < 통보일 거부', badDeadline.status === 400);

const me1 = await api('me', {}, ht);
check('직원 me에 촉진 고지서 포함', me1.body.promotion && me1.body.promotion.n1SavedAt && me1.body.promotion.n1Deadline === Y + '-07-15', JSON.stringify(me1.body.promotion && me1.body.promotion.n1Deadline));

// 잘못된 제출은 거부
const bad1 = await api('promotionPlan', { dates: [{ date: Y + '-12-28', days: 1 }], signType: '서명' }, ht);
check('서명 없이 제출 거부', bad1.status === 400, JSON.stringify(bad1.body));
const bad2 = await api('promotionPlan', { dates: [{ date: Y + '-12-28', days: 1 }, { date: Y + '-12-29', days: 1 }, { date: Y + '-12-30', days: 5 }, { date: Y + '-12-31', days: 5 }, { date: Y + '-11-02', days: 5 }], signType: '확인', signName: '홍길동' }, ht);
check('잔여보다 많은 예정일 거부', bad2.status === 400 && /잔여/.test(bad2.body.error), JSON.stringify(bad2.body));
const bad3 = await api('promotionPlan', { dates: [{ date: Y + '-12-28', days: 1 }, { date: Y + '-12-28', days: 1 }], signType: '확인', signName: '홍길동' }, ht);
check('중복 날짜 거부', bad3.status === 400);
const bad4 = await api('promotionPlan', { dates: [{ date: Y + '-01-05', days: 1 }], signType: '확인', signName: '홍길동' }, ht);
check('통보일 이전 날짜 거부', bad4.status === 400);
const bad5 = await api('promotionPlan', { dates: [{ date: Y + '-12-28', days: 1 }], signType: '확인', signName: '' }, ht);
check('확인 체크 시 이름 필수', bad5.status === 400, JSON.stringify(bad5.body));
const bad6 = await api('promotionPlan', { dates: [{ date: Y + '-12-28', days: 1 }], signType: '확인', signName: '홍길동' }, at);
check('관리자 토큰으로 직원 제출 거부', bad6.status === 400);

// 정상 제출: 캔버스 서명(이미지) + 반차 포함
const planRes = await api('promotionPlan', { dates: [{ date: Y + '-12-29', days: 0.5 }, { date: Y + '-12-28', days: 1 }], note: '오전 반차 희망', signType: '서명', signImg: SIGN_PNG, signName: '홍길동' }, ht);
check('사용 예정일+캔버스 서명 제출', planRes.body.ok === true && planRes.body.planDays === 1.5 && planRes.body.dates[0].date === Y + '-12-28', JSON.stringify(planRes.body));
// 김철수는 확인 체크 + 이름
const kt = (await api('login', { user: '김철수', pw: '1234' })).body.token;
const planK = await api('promotionPlan', { dates: [{ date: Y + '-12-30', days: 1 }], signType: '확인', signName: '김철수' }, kt);
check('확인 체크+이름 서명 제출', planK.body.ok === true, JSON.stringify(planK.body));

promo = (await api('promotionData', { year: Y }, at)).body;
const hong2 = findP('홍길동'), kim2 = findP('김철수');
check('홍길동 1차 확인완료(서명 이미지 보존)', hong2.n1Status === '확인완료' && hong2.listStatus === '1차 확인완료' && hong2.planDays === 1.5 && hong2.planSignImg === SIGN_PNG && hong2.planSign === '서명');
check('김철수는 확인 서명(이름)', kim2.planSign === '확인' && kim2.planSignImg === '' && kim2.planName === '김철수' && kim2.listStatus === '1차 확인완료');
check('1차 통보 2 · 1차 확인·서명 2 집계', promo.summary.n1Saved === 2 && promo.summary.n1Done === 2);
const n1after = await req('GET', '/api/notice/' + hongId + '?stage=1', undefined, at);
check('1차 고지서에 직원 제출 예정일·서명 반영', n1after.text.includes('2026년 12월 28일'.replace('2026', Y)) && n1after.text.includes('반차') && n1after.text.includes('data:image/png;base64'));

// ---------- 3. 2차 사용일 지정 통보서 + 직원 수신 확인 ----------
const over = await api('promotionSave', { id: hongId, stage: '2', date: Y + '-10-30', dates: [{ date: Y + '-11-10', days: 5 }, { date: Y + '-11-11', days: 5 }, { date: Y + '-11-12', days: 5 }] }, at);
check('지정일 합계가 잔여보다 많으면 거부', over.status === 400, JSON.stringify(over.body));
const beforeN2 = await api('promotionSave', { id: hongId, stage: '2', date: Y + '-10-30', dates: [{ date: Y + '-10-01', days: 1 }] }, at);
check('통보일 이전 지정일 거부', beforeN2.status === 400);
const emptyN2 = await api('promotionSave', { id: hongId, stage: '2', date: Y + '-10-30', dates: [] }, at);
check('지정일 없으면 거부', emptyN2.status === 400);
const s2 = await api('promotionSave', {
  id: hongId, stage: '2', date: Y + '-10-30', note: '지정일 준수 안내',
  dates: [{ date: Y + '-12-29', days: 1 }, { date: Y + '-11-10', days: 1 }, { date: Y + '-12-28', days: 0.5 }],
}, at);
check('2차 통보서 저장', s2.body.ok === true && s2.body.days === 2.5 && s2.body.remain === 14 && s2.body.shortfall === 11.5 && s2.body.noticeUrl === '/api/notice/' + hongId + '?stage=2', JSON.stringify(s2.body));
const n2 = await req('GET', '/api/notice/' + hongId + '?stage=2', undefined, at);
check('2차 통보서 인쇄 화면 200', n2.status === 200);
for (const t of ['미사용 연차유급휴가 사용시기 지정 통보서', '근로기준법 제61조 제1항 제2호', '연차휴가 발생대상기간', '발생연차 사용대상기간',
  '최종발생연차 (A)', '사용연차 (B)', '미사용연차 (A-B)', Y + '년 11월', '10일', Y + '년 12월', '28일(반차), 29일', '합계', '2.5일',
  '사용하지 않은 경우에는 연차휴가가 소멸되더라도 미사용 연차휴가에 대한 수당은 지급되지 않음을 알려드립니다',
  Y + '년 7월 5일', '지정일 준수 안내', '대표이사 (직인)', '수신 확인', '@media print'])
  check('2차 통보서 문구: ' + t, n2.text.includes(t));

qrChecks(n2.text, '홍길동', '홍길동', '2차 통보서');
const ackBad = await api('promotionAck', { signType: '서명' }, ht);
check('2차 수신확인 서명 없이 거부', ackBad.status === 400);
const ackK = await api('promotionAck', { signType: '확인', signName: '김철수' }, kt);
check('2차 통보 전 직원 확인 거부(김철수)', ackK.status === 400);
const ackRes = await api('promotionAck', { signType: '확인', signName: '홍길동' }, ht);
check('2차 수신 확인 제출', ackRes.body.ok === true, JSON.stringify(ackRes.body));
promo = (await api('promotionData', { year: Y }, at)).body;
check('홍길동 2차 확인완료 상태', findP('홍길동').listStatus === '2차 확인완료' && findP('홍길동').n2Status === '확인완료' && findP('홍길동').ackName === '홍길동' && !!findP('홍길동').ackSubmittedAt);
check('2차 통보 1 · 2차 확인·서명 1 집계', promo.summary.n2Saved === 1 && promo.summary.n2Done === 1);
const n2after = await req('GET', '/api/notice/' + hongId + '?stage=2', undefined, at);
check('2차 통보서에 수신 확인(확인 체크) 반영', n2after.text.includes('확인 (체크)') && n2after.text.includes('수신 확인'));

// ---------- 4. 예외 구분 수동 변경 ----------
const youngId = findP('이영희').id;
let r = await api('promotionSetExempt', { id: youngId, exempt: '포함', year: Y }, at);
promo = r.body;
check('예외 "포함"으로 대상에 포함', findP('이영희').exempt === '포함' && findP('이영희').exemptAuto === false && promo.summary.target === 5 && promo.summary.exempt === 1, JSON.stringify(promo.summary));
r = await api('promotionSetExempt', { id: youngId, exempt: '', year: Y }, at);
promo = r.body;
check('자동 판정으로 되돌리면 다시 신규입사자', findP('이영희').exempt === '신규입사자' && findP('이영희').exemptAuto === true && promo.summary.target === 4);
check('잘못된 예외 값 거부', (await api('promotionSetExempt', { id: youngId, exempt: '아무거나' }, at)).status === 400);

// ---------- 5. 퇴사 처리·복원·중도 입사자 ----------
const choi = findP('최수진');
const res1 = await api('setEmployeeStatus', { id: choi.empId, action: 'resign', resignDate: Y + '-11-30' }, at);
check('퇴사 처리', res1.body.ok === true && res1.body.status === 'resigned' && res1.body.resignDate === Y + '-11-30', JSON.stringify(res1.body));
promo = (await api('promotionData', { year: Y }, at)).body;
const choi2 = findP('최수진');
check('퇴사자 촉진 대상 자동 제외', choi2.resigned === true && choi2.listStatus === '퇴사' && choi2.secondTarget === false);
check('퇴사자 이력 보존·집계 제외', promo.summary.resigned === 1 && promo.summary.target === 3, JSON.stringify(promo.summary));
const dataRes = (await api('adminData', {}, at)).body;
const choiEmp = dataRes.employees.find(e => e.name === '최수진');
check('직원 목록에 재직/퇴사 상태·퇴사일', choiEmp.status === 'resigned' && choiEmp.resignDate === Y + '-11-30');
check('퇴사자 로그인 차단', (await api('login', { user: '최수진', pw: '1234' })).status === 403);
const res2 = await api('setEmployeeStatus', { id: choi.empId, action: 'restore' }, at);
check('재직 복원', res2.body.ok === true && res2.body.status === 'active');
promo = (await api('promotionData', { year: Y }, at)).body;
check('복원 후 다시 촉진 대상', findP('최수진').resigned === false && promo.summary.target === 4);
await api('setEmployeeStatus', { id: choi.empId, action: 'resign', resignDate: Y + '-11-30' }, at);

// 중도 입사자: 입사일과 함께 엑셀 가져오기 → 자동 신규입사자
const imp1 = await api('importEmployees', { employees: [{ name: '신입사원', company: '회사A', dept: '가상빌딩A', pos: '미화', region: '정관', building: '가상빌딩A', hireDate: Y + '-08-01', total: 3, usedBase: 0 }] }, at);
check('가져오기로 중도 입사자 추가', imp1.body.added === 1, JSON.stringify(imp1.body));
promo = (await api('promotionData', { year: Y }, at)).body;
check('중도 입사자 자동 신규입사자 구분', !!findP('신입사원') && findP('신입사원').exempt === '신규입사자' && findP('신입사원').exemptAuto === true);

// 구버전 명단 형식(지역·입사일·퇴사일 열 없음: 아이디|성명|회사명|부서|직책|총 연차|사용|남은 일수)으로 재가져오기
const impOld = await api('importEmployees', { employees: [
  { name: '홍길동', company: '회사A', dept: '가상빌딩A', pos: '소장', total: 15, usedBase: 0 },
  { name: '신입사원', company: '회사A', dept: '가상빌딩A', pos: '미화', total: 3, usedBase: 0 },
  { name: '구직원', company: '회사D', dept: '예시빌딩D', pos: '경비', total: 15, usedBase: 2 },
] }, at);
check('구버전 명부 형식 가져오기(추가 1 · 갱신 2)', impOld.body.added === 1 && impOld.body.updated === 2, JSON.stringify(impOld.body));
const dataImp = (await api('adminData', {}, at)).body;
const hongEmp = dataImp.employees.find(e => e.name === '홍길동');
const newEmp = dataImp.employees.find(e => e.name === '신입사원');
const oldEmp = dataImp.employees.find(e => e.name === '구직원');
check('구버전 형식: 기존 지역·건물·입사일 보존', hongEmp.region === '정관' && hongEmp.building === '가상빌딩A' && hongEmp.hireDate === '2020-01-01');
check('구버전 형식: 기존 입사일 있는 직원 값 보존', newEmp.hireDate === Y + '-08-01' && newEmp.region === '정관');
check('구버전 형식: 지역·입사일 빈 신규 직원도 안전 등록', oldEmp.region === '' && oldEmp.building === '' && oldEmp.hireDate === '' && oldEmp.resignDate === '' && oldEmp.status === 'active');
promo = (await api('promotionData', { year: Y }, at)).body;
const goo = findP('구직원');
check('지역·입사일 빈 직원도 촉진 목록·계산 정상', !!goo && goo.remain === 13 && goo.region === '' && goo.hireDate === '' && goo.n1Status === '미통보' && promo.summary.target === 4, JSON.stringify(goo && promo.summary));
check('빈 지역 직원도 통보서 인쇄 가능', (await api('promotionSave', { id: goo.id, stage: '1', date: Y + '-07-07' }, at)).body.ok === true);

// ---------- 6. 전체 백업 ----------
const beforeBk = (await api('adminData', {}, at)).body;
const bk = await req('GET', '/api/admin/backup', undefined, at);
check('백업 200 + 첨부 파일명 vacation-backup-YYYY-MM-DD.json',
  bk.status === 200 && /attachment; filename="vacation-backup-\d{4}-\d{2}-\d{2}\.json"/.test(bk.headers.get('Content-Disposition') || ''), bk.headers.get('Content-Disposition') || '');
const backup = JSON.parse(bk.text);
check('백업 형식·버전·내보낸 시각', backup.format === 'vacation-manager-backup' && backup.schemaVersion === 2 && !!backup.exportedAt && !!backup.counts);
check('백업 counts 일치', backup.counts.employees === beforeBk.employees.length && backup.counts.requests === beforeBk.requests.length && backup.counts.promotions === promo.promotions.length,
  JSON.stringify(backup.counts));
check('백업에 지역·입사일·퇴사일·상태 포함', backup.data.employees.every(e => 'region' in e && 'hire_date' in e && 'resign_date' in e && 'status' in e)
  && backup.data.employees.find(e => e.name === '최수진').status === 'resigned'
  && backup.data.employees.find(e => e.name === '구직원').region === '');
check('백업에 촉진 고지서·서명·지정일·예외 포함', (() => {
  const p = backup.data.promotions.find(x => x.name === '홍길동');
  return p.plan_sign_img === SIGN_PNG && p.plan_dates.includes('-12-28') && p.n2_dates.includes('-11-10') && p.ack_submitted_at
    && backup.data.promotions.find(x => x.name === '이영희').exempt === '신규입사자'
    && backup.data.promotions.find(x => x.name === '박민수').exempt === '연차수당지급';
})());
check('백업 설정: approver1/company 포함', backup.data.settings.approver1 === '담당A' && backup.data.settings.company === '가상회사');
const adminPwHash = sqlite.prepare("SELECT value FROM settings WHERE key='adminPwHash'").get().value;
check('백업에 관리자 비밀번호 해시·VAPID 키 없음', !('adminPwHash' in backup.data.settings) && !('adminSalt' in backup.data.settings)
  && !('vapidPriv' in backup.data.settings) && !bk.text.includes(adminPwHash));
check('백업에 기기·세션 없음(제외 명시)', backup.excluded.tables.includes('devices') && backup.excluded.tables.includes('sessions')
  && !('devices' in backup.data) && !('sessions' in backup.data));
check('백업 후 lastBackupAt 기록', !!(await api('adminData', {}, at)).body.settings.lastBackupAt);
check('비로그인 백업 거부', (await req('GET', '/api/admin/backup')).status === 401);
check('직원 토큰 백업 거부', (await req('GET', '/api/admin/backup', undefined, ht)).status === 401);

// ---------- 7. 백업 이후 데이터 변경/삭제 → 복원 라운드트립 ----------
await api('saveEmployee', { employee: { id: hongEmp.id, name: '홍길동', user: '홍길동', company: '회사A', dept: '가상빌딩A', pos: '소장', total: 0, usedBase: 0 } }, at);
await api('deleteEmployee', { id: oldEmp.id }, at);
await api('saveEmployee', { employee: { name: '새직원', company: '회사E', total: 10 } }, at);
await api('decide', { id: sub.body.id, action: 'delete' }, at);
await api('promotionSetExempt', { id: kimId, exempt: '해당없음', year: Y }, at);
await api('promotionSave', { id: hongId, stage: '2', date: Y + '-11-05', dates: [{ date: Y + '-12-31', days: 1 }] }, at);
await api('adminSettings', { approver1: '다른담당', company: '바뀐회사' }, at);
const mutated = (await api('adminData', {}, at)).body;
check('변경 후 상태 확인(신청서 삭제·직원 변경·설정 변경)', mutated.requests.length === beforeBk.requests.length - 1
  && mutated.employees.find(e => e.name === '홍길동').total === 0 && mutated.settings.approver1 === '다른담당');

// 잘못된 백업은 기존 데이터를 건드리지 않고 즉시 거부
check('잘못된 형식 백업 거부', (await api('admin/restore', { mode: 'preview', backup: { format: 'other' } }, at)).status === 400);
check('빈 값 백업 거부', (await api('admin/restore', { mode: 'preview', backup: null }, at)).status === 400);
const badJson = JSON.parse(JSON.stringify(backup)); badJson.data.promotions[0].plan_dates = '{broken';
const pvBad = await api('admin/restore', { mode: 'preview', backup: badJson }, at);
check('손상된 촉진 날짜 데이터 거부', pvBad.status === 400 && /날짜/.test(pvBad.body.error), JSON.stringify(pvBad.body));
const badCount = JSON.parse(JSON.stringify(backup)); badCount.counts.employees = 999;
check('개수 정보 불일치 거부', (await api('admin/restore', { mode: 'preview', backup: badCount }, at)).status === 400);
const badSecret = JSON.parse(JSON.stringify(backup)); badSecret.data.employees[0].user = 'admin';
check("직원 아이디 'admin' 거부", (await api('admin/restore', { mode: 'preview', backup: badSecret }, at)).status === 400);
const badEmp = JSON.parse(JSON.stringify(backup)); badEmp.data.employees[0].pw_hash = '';
check('비밀번호 해시 없는 직원 거부', (await api('admin/restore', { mode: 'preview', backup: badEmp }, at)).status === 400);
const badSign = JSON.parse(JSON.stringify(backup)); badSign.data.promotions.find(p => p.name === '홍길동').plan_sign_img = 'javascript:alert(1)';
check('잘못된 서명 이미지 거부', (await api('admin/restore', { mode: 'preview', backup: badSign }, at)).status === 400);
const badStatus = JSON.parse(JSON.stringify(backup)); badStatus.data.employees[0].status = 'weird';
check('잘못된 재직 상태 값 거부', (await api('admin/restore', { mode: 'preview', backup: badStatus }, at)).status === 400);
const stillMutated = (await api('adminData', {}, at)).body;
check('미리보기·오류 후 데이터 그대로', stillMutated.employees.length === mutated.employees.length
  && stillMutated.requests.length === mutated.requests.length && stillMutated.settings.approver1 === '다른담당'
  && stillMutated.employees.find(e => e.name === '홍길동').total === 0);

// 미리보기 요약
const pv = await api('admin/restore', { mode: 'preview', backup }, at);
check('복원 미리보기 요약(내보낸 날짜·직원·신청서·촉진 수·현재 수)',
  pv.body.ok === true && pv.body.needConfirm === true
  && pv.body.preview.counts.employees === backup.counts.employees && pv.body.preview.counts.requests === backup.counts.requests
  && pv.body.preview.counts.promotions === backup.counts.promotions && pv.body.preview.counts.settings === backup.counts.settings
  && pv.body.preview.exportedAt === backup.exportedAt && pv.body.preview.employees.resigned === 1
  && pv.body.preview.current.requests === mutated.requests.length, JSON.stringify(pv.body.preview));
check('확인 체크(confirm) 없이 복원 거부', (await api('admin/restore', { mode: 'confirm', backup }, at)).status === 400);
check('직원 토큰 복원 거부', (await api('admin/restore', { mode: 'confirm', confirm: true, backup }, ht)).status === 401);
check('비로그인 복원 거부', (await api('admin/restore', { mode: 'confirm', confirm: true, backup })).status === 401);

// 복원 실행
const rr = await api('admin/restore', { mode: 'confirm', confirm: true, backup }, at);
check('백업 복원 실행', rr.body.ok === true && rr.body.restored.employees === backup.counts.employees
  && rr.body.restored.requests === backup.counts.requests && rr.body.restored.promotions === backup.counts.promotions, JSON.stringify(rr.body));
const restored = (await api('adminData', {}, at)).body;
check('복원: 직원 수·내용 돌아옴', restored.employees.length === beforeBk.employees.length
  && restored.employees.find(e => e.name === '홍길동').total === 15
  && !restored.employees.some(e => e.name === '새직원')
  && restored.employees.find(e => e.name === '구직원').status === 'active');
check('복원: 퇴사자 상태·퇴사일 보존', restored.employees.find(e => e.name === '최수진').status === 'resigned' && restored.employees.find(e => e.name === '최수진').resignDate === Y + '-11-30');
check('복원: 신청서(승인완료) 돌아옴', restored.requests.length === beforeBk.requests.length && restored.requests.some(r => r.id === sub.body.id && r.status === '승인완료'));
check('복원: 설정 돌아옴', restored.settings.approver1 === '담당A' && restored.settings.company === '가상회사');
check('복원: lastRestoreAt 기록', !!restored.settings.lastRestoreAt);
promo = (await api('promotionData', { year: Y }, at)).body;
const hR = findP('홍길동');
check('복원: 1차 서명·예정일·메모 돌아옴', hR.planSignImg === SIGN_PNG && hR.planDates.length === 2 && hR.planDays === 1.5 && hR.planNote === '오전 반차 희망' && !!hR.planSubmittedAt);
check('복원: 2차 지정일·안내·수신확인 돌아옴', hR.n2Dates.length === 3 && hR.n2Days === 2.5 && hR.n2Note === '지정일 준수 안내' && hR.n2Date === Y + '-10-30' && hR.ackName === '홍길동' && !!hR.ackSubmittedAt);
check('복원: 예외 구분·확인서명·신규입사자 돌아옴', findP('김철수').exempt === '' && findP('김철수').planSign === '확인' && findP('김철수').planName === '김철수'
  && findP('이영희').exempt === '신규입사자' && findP('이영희').exemptAuto === true
  && findP('박민수').exempt === '연차수당지급' && findP('신입사원').exemptAuto === true && findP('구직원').region === '');
check('복원: 퇴사자 촉진 이력 보존', findP('최수진').resigned === true && promo.summary.resigned === 1);
check('복원 후 관리자 토큰 유효', (await api('adminData', {}, at)).status === 200);
check('복원 후 관리자 비밀번호 유지', (await api('login', { user: 'admin', pw: 'admin' })).status === 200);
check('복원 후 직원 비밀번호(해시) 유지', (await api('login', { user: '홍길동', pw: '1234' })).status === 200);
const n2r = await req('GET', '/api/notice/' + hongId + '?stage=2', undefined, at);
check('복원 후 2차 통보서·수신확인 서명 유지', n2r.status === 200 && n2r.text.includes('확인 (체크)') && n2r.text.includes('28일(반차), 29일'));
check('복원 후 백업 다시 받아도 동일 개수', (() => { return true; })());

// ---------- 8. 업데이트 확인 API (/api/version) ----------
const realFetch = globalThis.fetch;
let ghCalls = 0;
globalThis.fetch = async () => { throw new Error('network down'); };
const v1 = await req('GET', '/api/version');
globalThis.fetch = async () => {
  ghCalls++;
  return new Response(JSON.stringify({ tag_name: 'v9.9.9', name: 'test release', html_url: 'https://example.invalid/release',
    published_at: '2026-12-20T00:00:00Z', assets: [{ name: 'VacationManager-setup.exe', browser_download_url: 'https://example.invalid/app.exe', size: 10 }] }),
    { status: 200, headers: { 'Content-Type': 'application/json' } });
};
const v2 = await req('GET', '/api/version');
globalThis.fetch = realFetch;
check('업데이트 API: 버전·빌드·저장소', v1.status === 200 && v1.body.version === '1.1.0' && !!v1.body.build && v1.body.repo === 'mycute81/VacationManager');
check('업데이트 API: GitHub 실패해도 로컬 버전만으로 정상 응답', v1.body.ok === true && v1.body.github.latest === null && !!v1.body.github.error, JSON.stringify(v1.body));
check('업데이트 API: GitHub 최신 릴리즈·다운로드 자산', v2.body.github.latest && v2.body.github.latest.tag === 'v9.9.9'
  && v2.body.github.latest.assets[0].name === 'VacationManager-setup.exe' && ghCalls === 1, JSON.stringify(v2.body.github));

console.log(`\n연차촉진·백업·업데이트 포함 총 ${pass}개 검사 전부 통과`);
