// 근로자관리(/hr) · 연차관리(/leave) 분리 구축 테스트 (가상 이름만 사용: 홍길동·김영희·박민수 등)
// - 구버전 D1 안전 마이그레이션(기존 데이터 보존)
// - 명부 엑셀 동기화 dryRun/commit (구버전 8열 호환, 동명이인 안전, 사용일수 역산)
// - 근로계약서 저장·목록·A4 인쇄(미로그인 401 / 타인 403 / 본인·관리자 200 / 쿠키)
// - 10월 사용일 랜덤 지정(주말·공휴일·중복 제외, 미리보기→확정)
// - 연차계 미제출 자동 판정 + 노무수령거부통지서 발행·인쇄 보안
// - 이메일(Resend) 미설정 시 가짜 성공 금지, 설정 시 실제 발송 요청·발송 로그
// - 백업 v3(새 테이블 포함) / v2 백업 복원 호환 / 비밀키 비노출
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../src/worker.js';

let pass = 0;
const check = (name, cond, extra = '') => {
  if (!cond) { console.error('FAIL', name, extra); process.exit(1); }
  pass++; console.log('ok', name);
};

function mkDB(sqlite) {
  return {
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
}

// =====================================================================
// A. 구버전 D1(확장 컬럼·새 테이블 없음)에서 자동 마이그레이션 + 기존 데이터 보존
// =====================================================================
{
  const legacy = new DatabaseSync(':memory:');
  legacy.exec(`
CREATE TABLE employees (
  id TEXT PRIMARY KEY, user TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  company TEXT DEFAULT '', dept TEXT DEFAULT '', pos TEXT DEFAULT '',
  total REAL DEFAULT 0, used_base REAL DEFAULT 0,
  pw_hash TEXT NOT NULL, salt TEXT NOT NULL,
  must_change INTEGER DEFAULT 1, active INTEGER DEFAULT 1, is_admin INTEGER DEFAULT 0,
  region TEXT DEFAULT '', building TEXT DEFAULT '', hire_date TEXT DEFAULT '',
  promo_exempt TEXT DEFAULT '', resign_date TEXT DEFAULT '', status TEXT DEFAULT 'active'
);
CREATE TABLE requests (
  id TEXT PRIMARY KEY, emp_id TEXT, user TEXT, name TEXT, company TEXT,
  dept TEXT, pos TEXT, kind TEXT, etc TEXT, start TEXT, end TEXT,
  days REAL, reason TEXT, evidence TEXT, status TEXT DEFAULT '대기',
  reject_reason TEXT DEFAULT '', created_at TEXT, decided_at TEXT DEFAULT '',
  attachment_key TEXT DEFAULT '', attachment_name TEXT DEFAULT '', cancel_of TEXT DEFAULT ''
);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE devices (token TEXT PRIMARY KEY, platform TEXT DEFAULT '', user TEXT, updated_at TEXT, sub TEXT DEFAULT '');
CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user TEXT, role TEXT, expires TEXT);
CREATE TABLE promotions (
  id TEXT PRIMARY KEY, year TEXT NOT NULL, emp_id TEXT NOT NULL,
  user TEXT DEFAULT '', name TEXT DEFAULT '', company TEXT DEFAULT '', dept TEXT DEFAULT '', pos TEXT DEFAULT '',
  region TEXT DEFAULT '', building TEXT DEFAULT '', hire_date TEXT DEFAULT '',
  total REAL DEFAULT 0, used REAL DEFAULT 0, remain REAL DEFAULT 0,
  exempt TEXT DEFAULT '', exempt_auto INTEGER DEFAULT 0, exempt_note TEXT DEFAULT '',
  emp_status TEXT DEFAULT 'active', resign_date TEXT DEFAULT '',
  n1_date TEXT DEFAULT '', n1_deadline TEXT DEFAULT '', n1_note TEXT DEFAULT '', n1_saved_at TEXT DEFAULT '',
  plan_dates TEXT DEFAULT '', plan_note TEXT DEFAULT '', plan_name TEXT DEFAULT '', plan_sign TEXT DEFAULT '',
  plan_sign_img TEXT DEFAULT '', plan_submitted_at TEXT DEFAULT '',
  n2_date TEXT DEFAULT '', n2_dates TEXT DEFAULT '', n2_note TEXT DEFAULT '', n2_saved_at TEXT DEFAULT '',
  ack_name TEXT DEFAULT '', ack_sign TEXT DEFAULT '', ack_sign_img TEXT DEFAULT '', ack_submitted_at TEXT DEFAULT '',
  created_at TEXT DEFAULT '', updated_at TEXT DEFAULT ''
);
INSERT INTO settings(key,value) VALUES
  ('adminSalt','7fc3f4845cde8adcc588a04921a5a51c'),
  ('adminPwHash','86acf6bd9833cac9467994c1453a90538fc809f77cd7abe2c8759da1dcdba7ee'),
  ('approver1','담당'), ('company','');
`);
  legacy.prepare('INSERT INTO employees(id,user,name,company,dept,pos,total,used_base,pw_hash,salt,must_change,active,is_admin,region,building,hire_date,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('legacy1', '홍길동', '홍길동', '(주)우진디엠씨', '가온빌딩', '소장', 15, 2, 'legacy-hash', 'legacy-salt', 0, 1, 0, '정관', '가온빌딩', '2020-01-01', 'active');
  const DB2 = mkDB(legacy);
  const env2 = { DB: DB2, ASSETS: { fetch: async () => new Response('') } };
  const r = await worker.fetch(new Request('http://test/api/adminData', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (await (await worker.fetch(new Request('http://test/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user: 'admin', pw: 'admin' }) }), env2)).json()).token }, body: '{}' }), env2);
  const ad = await r.json();
  check('마이그레이션: 기존 1명 데이터 보존', r.status === 200 && ad.employees.length === 1 && ad.employees[0].name === '홍길동' && ad.employees[0].total === 15 && ad.employees[0].usedBase === 2, JSON.stringify(ad).slice(0, 200));
  const cols = legacy.prepare('PRAGMA table_info(employees)').all().map(c => c.name);
  check('마이그레이션: 확장 컬럼 전부 추가', ['email', 'phone', 'work_type', 'contract_start', 'contract_end', 'work_hours', 'work_hours_label', 'work_days', 'base_pay', 'meal_pay', 'other_pay', 'pay_day', 'address', 'birth_date', 'memo'].every(c => cols.includes(c)));
  const tables = legacy.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(t => t.name);
  check('마이그레이션: 새 테이블 4개 생성', ['contracts', 'refusal_notices', 'mail_logs', 'sync_logs'].every(t => tables.includes(t)));
  check('마이그레이션: 새 컬럼 기본값(빈 문자열/0)', ad.employees[0].email === '' && ad.employees[0].basePay === 0 && ad.employees[0].workType === '');
}

// =====================================================================
// 메인 DB (최신 schema.sql) — 이제부터 schemaDone 은 true (schema.sql에 모든 것이 있음)
// =====================================================================
const sqlite = new DatabaseSync(':memory:');
sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
const DB = mkDB(sqlite);
const env = { DB, ASSETS: { fetch: async () => new Response('') } };

async function raw(path, { method = 'GET', token, cookie, payload, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = 'Bearer ' + token;
  if (cookie) h.Cookie = cookie;
  if (payload !== undefined) h['Content-Type'] = 'application/json';
  const res = await worker.fetch(new Request('http://test' + path, { method, headers: h, body: payload !== undefined ? JSON.stringify(payload) : undefined }), env);
  const text = await res.text();
  let body = null; try { body = JSON.parse(text); } catch (e) {}
  return { status: res.status, body, text, setCookie: res.headers.get('Set-Cookie') || '' };
}
const api = (action, payload = {}, token = '', headers = {}) => raw('/api/' + action, { method: 'POST', token, payload, headers });
const at = (await api('login', { user: 'admin', pw: 'admin' })).body.token;
check('관리자 로그인', !!at);

const Y = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 4);
const T = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
function getFutureWeekday(y) {
  let d = `${y}-11-02`;
  const add = n => { const dt = new Date(d + 'T00:00:00Z'); dt.setUTCDate(dt.getUTCDate() + n); return dt.toISOString().slice(0, 10); };
  let guard = 0;
  while ([0, 6].includes(new Date(d + 'T00:00:00Z').getUTCDay()) && guard++ < 7) d = add(1);
  return d;
}
const HONG = { id: '', user: '', name: '홍길동', company: '(주)우진디엠씨', dept: '가온빌딩', pos: '소장', region: '정관', building: '가온빌딩', hireDate: '2020-01-01', total: 15, usedBase: 0 };
const KIM = { name: '김영희', company: '(주)우진디엠씨', dept: '가온빌딩', pos: '미화', region: '정관', building: '가온빌딩', hireDate: '2021-05-01', total: 15, usedBase: 2, email: 'kim@example.com' };
const PARK = { name: '박민수', company: '(주)강동비엠씨', dept: '라온타워', pos: '경비', region: '양산', building: '라온타워', hireDate: '2019-02-01', total: 3, usedBase: 0 };
const LEE = { name: '이순희', company: '(주)우진디엠씨', dept: '나래프라자', pos: '미화', region: '정관', building: '나래프라자', hireDate: '2022-03-02', total: 2, usedBase: 0.5 };

await api('saveEmployee', { employee: HONG }, at);
await api('saveEmployee', { employee: KIM }, at);
await api('saveEmployee', { employee: PARK }, at);
await api('saveEmployee', { employee: LEE }, at);
// 동명이인 2명 (같은 이름·회사·부서·직책·지역·건물 → 아이디 없이 오면 동명이인 확인 필요)
await api('saveEmployee', { employee: { name: '김철수', company: '(주)우진디엠씨', dept: '다온메디컬', pos: '미화', region: '정관', building: '다온메디컬', hireDate: '2020-02-02', total: 0 } }, at);
await api('saveEmployee', { employee: { name: '김철수', user: '김철수2', company: '(주)우진디엠씨', dept: '다온메디컬', pos: '미화', region: '정관', building: '다온메디컬', hireDate: '2020-02-02', total: 0 } }, at);

let ad = (await api('adminData', {}, at)).body;
const byName = n => ad.employees.filter(e => e.name === n);
const hong = byName('홍길동')[0], kim = byName('김영희')[0], park = byName('박민수')[0], lee = byName('이순희')[0];
check('직원 등록 6명(동명이인 2명 포함)', ad.employees.length === 6 && byName('김철수').length === 2 && byName('김철수').map(e => e.user).join(',') === '김철수,김철수2');

// ---------- B. 확장 항목 저장 검증 ----------
const badEmail = await api('saveEmployee', { employee: { id: hong.id, name: '홍길동', user: '홍길동', email: 'not-an-email' } }, at);
check('이메일 형식 오류 거부', badEmail.status === 400 && badEmail.body.error.includes('이메일'));
const badPeriod = await api('saveEmployee', { employee: { id: hong.id, name: '홍길동', user: '홍길동', contractStart: '2027-07-01', contractEnd: '2027-01-01' } }, at);
check('계약기간 역전 거부', badPeriod.status === 400 && badPeriod.body.error.includes('계약종료일'));
const sv = await api('saveEmployee', { employee: { id: hong.id, name: '홍길동', user: '홍길동', email: 'hong@example.com', phone: '010-0000-0001', workType: '기간제',
  contractStart: `${Y}-01-01`, contractEnd: `${Y}-06-30`, workHours: '08:00~14:00', workDays: '평일', basePay: 1400000, mealPay: 100000, otherPay: 0,
  payDay: '익월 5일', address: '부산시 가상구 예시로 1', birthDate: '1970-01-01', memo: '가상 샘플' } }, at);
check('확장 항목 저장', sv.status === 200);
ad = (await api('adminData', {}, at)).body;
const hong2 = ad.employees.find(e => e.id === hong.id);
check('확장 항목 반환(이메일·급여·계약기간)', hong2.email === 'hong@example.com' && hong2.basePay === 1400000 && hong2.mealPay === 100000 && hong2.contractEnd === `${Y}-06-30` && hong2.workHours === '08:00~14:00' && hong2.birthDate === '1970-01-01', JSON.stringify(hong2));
// 기존 직원 수정이 확장 항목을 지우지 않음 (total만 바꾸는 저장)
await api('saveEmployee', { employee: { id: hong.id, name: '홍길동', user: '홍길동', company: '(주)우진디엠씨', dept: '가온빌딩', pos: '소장', total: 15, usedBase: 0 } }, at);
ad = (await api('adminData', {}, at)).body;
check('확장 항목 유지(부분 수정)', ad.employees.find(e => e.id === hong.id).email === 'hong@example.com');

// =====================================================================
// C. 확장 명부 템플릿 (/api/exportEmployeesTemplate)
// =====================================================================
const tplNoAuth = await raw('/api/exportEmployeesTemplate');
check('템플릿: 미로그인 401', tplNoAuth.status === 401);
const tpl = await raw('/api/exportEmployeesTemplate', { token: at });
const WANT_COLS = ['사업장', '지역', '건물명', '직무', '이름', '생년월일(주민번호 앞자리)', '연락처', '입사일', '퇴사일', '근로시간', '근무시간', '급여', '주소', '이메일', '기타사항', '아이디', '총 연차', '사용', '남은 일수'];
check('템플릿: 관리자 200 · 사용자 명부 순서 19열 일치', tpl.status === 200 && tpl.body.ok && JSON.stringify(tpl.body.columns.slice(0, 19)) === JSON.stringify(WANT_COLS), JSON.stringify(tpl.body.columns));
const tplHong = tpl.body.rows.find(r => r['이름'] === '홍길동');
check('템플릿: 직원 값 포함(사업장·급여·이메일·근로시간·총연차)', tpl.body.rows.length === 6 && tplHong['사업장'] === '(주)우진디엠씨' && tplHong['직무'] === '소장' && tplHong['이메일'] === 'hong@example.com' && tplHong['급여'] === 1400000 && Number(tplHong['총 연차']) === 15 && Number(tplHong['사용']) === 0 && Number(tplHong['남은 일수']) === 15 && tplHong['아이디'] === '홍길동', JSON.stringify(tplHong));

// 동기화 전용 키
const key1 = await api('syncKeyGenerate', {}, at);
check('동기화 키 발급', key1.body.ok && /^vm_sync_[0-9a-f]{48}$/.test(key1.body.syncKey));
const tplKey = await raw('/api/exportEmployeesTemplate', { headers: { 'X-Sync-Key': key1.body.syncKey } });
check('템플릿: 동기화 키 인증 200', tplKey.status === 200 && tplKey.body.rows.length === 6);
const tplBadKey = await raw('/api/exportEmployeesTemplate', { headers: { 'X-Sync-Key': 'vm_sync_wrong' } });
check('템플릿: 잘못된 동기화 키 401', tplBadKey.status === 401);
ad = (await api('adminData', {}, at)).body;
check('동기화 키 설정됨 표시(값은 비노출)', ad.settings.syncKeySet === true && !JSON.stringify(ad).includes(key1.body.syncKey) && !JSON.stringify(ad).includes('syncApiKeyHash'));

// =====================================================================
// D. 명부 엑셀 일괄 동기화 (dryRun / commit, 구버전 8열 호환)
// =====================================================================
// 김영희: 올해 승인 1일 신청 → 사용 = 기초 2 + 승인 1 = 3
const kimTok = (await api('login', { user: '김영희', pw: '1234' })).body.token;
const subKim = await api('submit', { kind: '연차', start: `${Y}-03-02`, end: `${Y}-03-02`, reason: '가상 사정' }, kimTok);
await api('decide', { id: subKim.body.id, action: 'approve1' }, at);
const tpl2 = (await raw('/api/exportEmployeesTemplate', { token: at })).body;
const tplKim = tpl2.rows.find(r => r['이름'] === '김영희');
check('템플릿 사용 = 기초 + 승인분(2+1=3), 남은 12', Number(tplKim['사용']) === 3 && Number(tplKim['남은 일수']) === 12, JSON.stringify(tplKim));

// 구버전 8열 양식 그대로 (아이디·성명·회사명·부서·직책·총 연차·사용·남은 일수)
const oldRows = [
  { '아이디': '김영희', '성명': '김영희', '회사명': '㈜우진', '부서': '가온빌딩', '직책': '미화', '총 연차': 16, '사용': 5, '남은 일수': 11 },
  { '아이디': '홍길동', '성명': '홍길동', '회사명': '(주)우진디엠씨', '부서': '가온빌딩', '직책': '소장', '총 연차': 15, '사용': 0, '남은 일수': 15 },
  { '성명': '신규입사자', '회사명': '㈜강동', '부서': '마루빌딩', '직책': '미화', '총 연차': 15, '사용': 0, '남은 일수': 15 },
];
// 신규행에 이메일(확장 칸) 포함
oldRows[2]['이메일'] = 'newbie@example.com';
oldRows[2]['연락처'] = '010-0000-0003';
oldRows[2]['퇴사일'] = '';
const dry1 = await api('sync/employees', { dryRun: true, source: 'excel', fileName: '직원명단_test.xlsx', rows: oldRows }, at);
check('동기화 dryRun 200', dry1.status === 200 && dry1.body.dryRun === true && dry1.body.committed === false);
check('동기화 dryRun: 신규 1 · 변경 1 · 변경없음 1', dry1.body.summary.added === 1 && dry1.body.summary.changed === 1 && dry1.body.summary.unchanged === 1 && dry1.body.summary.resigned === 0, JSON.stringify(dry1.body.summary));
const chKim = dry1.body.changed[0];
const fTotal = chKim.changes.find(c => c.field === 'total'), fUsed = chKim.changes.find(c => c.field === 'used');
check('동기화 dryRun: 바뀐 칸 diff(총 연차 15→16, 사용 3→5 → 기초 2→4)', chKim.name === '김영희' && fTotal && fTotal.from === 15 && fTotal.to === 16 && fUsed && fUsed.from === 2 && fUsed.to === 4, JSON.stringify(chKim.changes));
check('동기화 dryRun: 확장 칸 없으면 변경 없음(홍길동)', dry1.body.unchanged[0].name === '홍길동');
// dryRun은 DB를 바꾸지 않는다
check('동기화 dryRun: DB 미반영', sqlite.prepare('SELECT total FROM employees WHERE id=?').get(kim.id).total === 15 && sqlite.prepare('SELECT COUNT(*) c FROM employees').get().c === 6);

const noConfirm = await api('sync/employees', { commit: true, rows: oldRows }, at);
check('동기화: commit이라도 confirm 없으면 400', noConfirm.status === 400 && noConfirm.body.error.includes('confirm'));
const cmt1 = await api('sync/employees', { commit: true, confirm: true, source: 'excel', fileName: '직원명단_test.xlsx', rows: oldRows }, at);
check('동기화 commit 반영', cmt1.body.committed === true && cmt1.body.summary.added === 1 && cmt1.body.summary.changed === 1);
ad = (await api('adminData', {}, at)).body;
const kimAfter = ad.employees.find(e => e.id === kim.id);
const hongAfter = ad.employees.find(e => e.id === hong.id);
const newbie = ad.employees.find(e => e.name === '신규입사자');
check('구버전 8열 호환: 총·사용 갱신 & 확장 필드(이메일) 유지', kimAfter.total === 16 && kimAfter.usedBase === 4 && kimAfter.email === 'kim@example.com', JSON.stringify(kimAfter));
check('구버전 8열 호환: 홍길동 확장 필드 전부 유지(이메일·급여·계약기간)', hongAfter.email === 'hong@example.com' && hongAfter.basePay === 1400000 && hongAfter.contractEnd === `${Y}-06-30`);
check('신규 입사자 등록 + 확장 칸 반영 + 아이디 부여', !!newbie && newbie.email === 'newbie@example.com' && newbie.phone === '010-0000-0003' && newbie.user === '신규입사자' && newbie.company === '(주)강동비엠씨' && newbie.status === 'active', JSON.stringify(newbie));
const newbieLogin = await api('login', { user: '신규입사자', pw: '1234' });
check('신규 입사자 초기 비밀번호 1234 로그인', newbieLogin.status === 200 && newbieLogin.body.role === 'employee');
check('동기화 이력 기록(sync_logs)', ad.syncLogs.length >= 1 && ad.syncLogs[0].added === 1 && ad.syncLogs[0].updated === 1 && sqlite.prepare('SELECT COUNT(*) c FROM sync_logs').get().c === 1);

// 사용자 실제 명부 컬럼 구성(사업장·지역·건물명·직무·이름·주민번호·연락처·입사일·근로시간·근무시간·급여·주소·이메일·퇴사일·기타사항)으로 동기화
const realRows = [
  { '사업장': '㈜우진', '지역': '정관', '건물명': '가온빌딩', '직무': '소장', '이름': '실제양식신규', '주민번호': '810303-1234567', '연락처': '010-0000-0021',
    '입사일': '2026-12-01', '근로시간': '월 209시간', '근무시간': '평일 08:00~17:00', '급여': '2,300,000원', '주소': '부산시 가상구 1', '이메일': 'real1@example.com',
    '퇴사일': '', '기타사항': '주민 810303-1234567 확인' },
  { '사업장': '㈜우진', '지역': '정관', '건물명': '가온빌딩', '직무': '소장', '이름': '홍길동', '주민번호': '700101-1234567', '연락처': '010-0000-0001',
    '입사일': '2020-01-01', '근로시간': '월 209시간', '근무시간': '08:00~14:00', '급여': '1,400,000', '주소': '부산시 가상구 예시로 1', '이메일': 'hong2@example.com',
    '퇴사일': '', '기타사항': '확장 동기화' },
];
const dryReal = await api('sync/employees', { dryRun: true, rows: realRows }, at);
check('실제 명부 헤더: 신규 1명 + 홍길동 변경(직무·근로시간·급여·기타사항 등)', dryReal.body.summary.added === 1 && dryReal.body.summary.changed === 1 && dryReal.body.added[0].name === '실제양식신규' && dryReal.body.added[0].company === '(주)우진디엠씨', JSON.stringify(dryReal.body.summary) + ' ' + JSON.stringify(dryReal.body.warnings));
const realAdded = dryReal.body.added[0];
const changedHongReal = dryReal.body.changed.find(c => c.name === '홍길동');
check('실제 명부 헤더: 근로시간·이메일·기타사항 매핑 바뀐 칸 표시', !changedHongReal || changedHongReal.changes.every(c => ['pos', 'workHoursLabel', 'workHours', 'basePay', 'memo', 'birthDate', 'address', 'email', 'phone'].includes(c.field)), JSON.stringify(changedHongReal && changedHongReal.changes));
check('주민번호: 미리보기(행 응답)에 뒷자리 노출 없음', !JSON.stringify(dryReal.body).includes('1234567'));
const cmtReal = await api('sync/employees', { commit: true, confirm: true, rows: realRows }, at);
check('실제 명부 헤더 commit', cmtReal.body.committed === true && cmtReal.body.summary.added === 1);
ad = (await api('adminData', {}, at)).body;
const realEmp = ad.employees.find(e => e.name === '실제양식신규');
check('주민번호 앞 6자리 → 생년월일(1981-03-03)만 저장', realEmp && realEmp.birthDate === '1981-03-03', JSON.stringify(realEmp));
check('근로시간/근무시간/급여/주소/이메일/기타사항 저장', realEmp.workHoursLabel === '월 209시간' && realEmp.workHours === '평일 08:00~17:00' && realEmp.basePay === 2300000 && realEmp.address === '부산시 가상구 1' && realEmp.email === 'real1@example.com' && realEmp.phone === '010-0000-0021' && realEmp.hireDate === '2026-12-01' && realEmp.pos === '소장' && realEmp.building === '가온빌딩' && realEmp.region === '정관', JSON.stringify(realEmp));
check('자유 입력(기타사항)에 섞인 주민번호도 뒷자리 마스킹', realEmp.memo === '주민 810303-******* 확인', realEmp.memo);
// DB 어느 칸에도 주민번호 뒷자리(1234567)가 저장되지 않는다
const allTables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(t => t.name);
let leaks = [];
for (const t of allTables) for (const row of sqlite.prepare(`SELECT * FROM ${t}`).all()) {
  const str = JSON.stringify(row); if (str.includes('1234567')) leaks.push(t + ':' + str.slice(0, 80));
}
check('주민번호 뒷자리 DB 무저장(전 테이블 검사)', leaks.length === 0, leaks.join(' | '));
const bkForRrn = await raw('/api/admin/backup', { token: at });
check('주민번호 뒷자리 백업 JSON에도 없음', bkForRrn.status === 200 && !bkForRrn.text.includes('1234567'));
// 템플릿 왕복에서도 주민번호 뒷자리 없이 생년월일(YYYY-MM-DD)만 내보낸다
const tplReal = (await raw('/api/exportEmployeesTemplate', { token: at })).body;
const realRowOut = tplReal.rows.find(r => r['이름'] === '실제양식신규');
check('템플릿: 생년월일에 YYYY-MM-DD만, 근로시간·기타사항 포함', realRowOut['생년월일(주민번호 앞자리)'] === '1981-03-03' && realRowOut['근로시간'] === '월 209시간' && realRowOut['기타사항'] === '주민 810303-******* 확인' && !JSON.stringify(tplReal).includes('1234567'), JSON.stringify(realRowOut));

// 템플릿 그대로 다시 올리면 변경 없음 (왕복 안정)
const tpl3 = (await raw('/api/exportEmployeesTemplate', { token: at })).body;
const roundtrip = await api('sync/employees', { dryRun: true, rows: tpl3.rows }, at);
check('템플릿 왕복: 전원 변경 없음', roundtrip.body.summary.changed === 0 && roundtrip.body.summary.added === 0 && roundtrip.body.summary.resigned === 0 && roundtrip.body.summary.unchanged === tpl3.rows.length, JSON.stringify(roundtrip.body.summary));

// 확장 행: 이메일·연락처·계약·급여 변경 + 퇴사일 → 퇴사 처리 / 동명이인 확인 필요
await api('saveEmployee', { employee: { name: '퇴사예정자', company: '㈜우진', dept: '가온빌딩', pos: '미화', total: 0 } }, at);
ad = (await api('adminData', {}, at)).body;
const quit = ad.employees.find(e => e.name === '퇴사예정자');
const extRows = [
  { '아이디': '홍길동', '성명': '홍길동', '회사명': '㈜우진', '부서': '가온빌딩', '직책': '소장', '지역': '정관', '건물명': '가온빌딩', '이메일': 'hong2@example.com', '연락처': '010-0000-0009',
    '입사일': '2020-01-01', '퇴사일': '', '고용형태': '무기직', '계약시작일': `${Y}-01-01`, '계약종료일': `${Y}-12-31`, '근무시간': '09:00~18:00', '근무요일': '평일',
    '기본급': '1,500,000', '식대': '100,000', '기타수당': '0', '급여지급일': '익월 5일', '주소': '부산시 가상구 예시로 2', '생년월일': '1970-01-01', '총 연차': 15, '사용': 0, '남은 일수': 15, '비고': '확장 동기화' },
  { '아이디': quit.user, '성명': '퇴사예정자', '회사명': '㈜우진', '부서': '가온빌딩', '직책': '미화', '총 연차': 0, '사용': 0, '남은 일수': 0, '퇴사일': `${Y}-11-30` },
  { '성명': '김철수', '회사명': '㈜우진', '부서': '다온메디컬', '직책': '미화', '총 연차': 0, '사용': 0, '남은 일수': 0 },
];
const dry2 = await api('sync/employees', { dryRun: true, rows: extRows }, at);
const chHong = dry2.body.changed.find(c => c.name === '홍길동');
check('확장 동기화: 바뀐 칸 diff 표시(연락처·고용형태·계약종료일·근무시간·급여·주소)',
  chHong && chHong.changes.some(c => c.field === 'phone') && chHong.changes.some(c => c.field === 'workType' && c.to === '무기직')
  && chHong.changes.some(c => c.field === 'contractEnd' && c.to === `${Y}-12-31`) && chHong.changes.some(c => c.field === 'workHours' && c.to === '09:00~18:00') && chHong.changes.some(c => c.field === 'basePay' && c.from === 1400000 && c.to === 1500000) && chHong.changes.some(c => c.field === 'address'), JSON.stringify(chHong.changes));
check('확장 동기화: 파일 퇴사일 → 퇴사 처리 1명', dry2.body.summary.resigned === 1 && dry2.body.resigned[0].name === '퇴사예정자' && dry2.body.resigned[0].source === 'file' && dry2.body.resigned[0].resignDate === `${Y}-11-30`, JSON.stringify(dry2.body.resigned));
check('동명이인(아이디 없음·같은 회사·같은 부서)은 확인 필요로 보류', dry2.body.summary.ambiguous === 1 && dry2.body.ambiguous[0].name === '김철수' && dry2.body.ambiguous[0].candidates.length === 2, JSON.stringify(dry2.body.ambiguous));
const cmt2 = await api('sync/employees', { commit: true, confirm: true, rows: extRows }, at);
check('확장 동기화 commit', cmt2.body.committed === true);
ad = (await api('adminData', {}, at)).body;
const hong3 = ad.employees.find(e => e.id === hong.id);
const quit2 = ad.employees.find(e => e.id === quit.id);
check('확장 동기화 반영: 홍길동 값 갱신', hong3.email === 'hong2@example.com' && hong3.workType === '무기직' && hong3.basePay === 1500000 && hong3.mealPay === 100000 && hong3.contractEnd === `${Y}-12-31` && hong3.memo === '확장 동기화' && hong3.workHoursLabel === '월 209시간', JSON.stringify(hong3));
check('퇴사 처리 반영(상태 resigned·퇴사일)', quit2.status === 'resigned' && quit2.resignDate === `${Y}-11-30`);
check('동명이인 2명은 그대로(보류)', ad.employees.filter(e => e.name === '김철수').length === 2);

// 동명이인: 아이디를 주면 정확히 매칭
const dry3 = await api('sync/employees', { dryRun: true, rows: [{ '아이디': '김철수2', '성명': '김철수', '회사명': '㈜우진', '부서': '다온메디컬', '직책': '미화', '비고': '둘째' }] }, at);
check('동명이인: 아이디 매칭 시 변경 1건', dry3.body.summary.changed === 1 && dry3.body.changed[0].userId === '김철수2' && dry3.body.changed[0].changes.some(c => c.field === 'memo' && c.to === '둘째'), JSON.stringify(dry3.body.summary));

// 옵션: 파일에 없는 재직 직원 퇴사 처리 (동명이인 보류자는 제외)
const listNow = (await api('adminData', {}, at)).body.employees.filter(e => e.status !== 'resigned').map(e => e.user);
const keepRows = [{ '아이디': '홍길동', '성명': '홍길동', '회사명': '(주)우진디엠씨' }];
const dry4 = await api('sync/employees', { dryRun: true, rows: keepRows, resignMissing: true, resignMissingDate: `${Y}-12-01` }, at);
check('파일 누락 퇴사 옵션: 누락 재직자는 퇴사 목록(홍길동 제외)', dry4.body.summary.resigned >= 1 && !dry4.body.missing.some(m => m.userId === '홍길동') && dry4.body.missing.some(m => m.userId === '김철수' || m.userId === '김철수2'), JSON.stringify(dry4.body.missing));
// 동기화 키(X-Sync-Key)로 같은 API 사용
const syncByKey = await raw('/api/sync/employees', { method: 'POST', headers: { 'X-Sync-Key': key1.body.syncKey }, payload: { dryRun: true, rows: keepRows } });
check('sync/employees: 동기화 키 인증 200', syncByKey.status === 200 && syncByKey.body.ok === true);
const syncNoAuth = await raw('/api/sync/employees', { method: 'POST', payload: { dryRun: true, rows: keepRows } });
check('sync/employees: 미인증 401', syncNoAuth.status === 401);
const syncBadKey = await raw('/api/sync/employees', { method: 'POST', headers: { 'X-Sync-Key': 'vm_sync_bad' }, payload: { dryRun: true, rows: keepRows } });
check('sync/employees: 잘못된 키 401', syncBadKey.status === 401);

// ---------- 부분 업데이트(빈 칸 보존) — 나중에 부족한 정보만 채워 2차 재업로드 ----------
const onlyName = await api('sync/employees', { dryRun: true, rows: [{ '성명': '부분직원', '회사명': '㈜우진' }] }, at);
check('빈 칸 투성이 신규 입사: 에러 없이 신규 1명', onlyName.status === 200 && onlyName.body.keepBlank === true && onlyName.body.summary.added === 1 && onlyName.body.added[0].name === '부분직원', JSON.stringify(onlyName.body.summary));
const onlyNameC = await api('sync/employees', { commit: true, confirm: true, rows: [{ '성명': '부분직원', '회사명': '㈜우진' }] }, at);
check('빈 칸 신규 입사 commit', onlyNameC.body.committed === true);
ad = (await api('adminData', {}, at)).body;
let part = ad.employees.find(e => e.name === '부분직원');
check('빈 칸 신규 입사: 이메일·연락처·급여·근무시간·입사일 모두 비어도 등록됨', !!part && part.email === '' && part.phone === '' && part.basePay === 0 && part.workHours === '' && part.workHoursLabel === '' && part.hireDate === '' && part.birthDate === '' && part.total === 0, JSON.stringify(part));

// 2차 재업로드: 이름+이메일 한 칸만 채워서 → 나머지 기존 값 보존
const p1 = await api('sync/employees', { dryRun: true, rows: [{ '아이디': '부분직원', '이름': '부분직원', '이메일': 'part@example.com', '연락처': '', '근무시간': '', '급여': '', '주소': '', '비고': '', '생년월일': '' }] }, at);
check('부분 1차 재업로드: 빈 칸은 변경 없음 · 새로 채운 이메일 1칸만 diff(미입력→값)', p1.body.summary.changed === 1 && p1.body.summary.unchanged === 0 && p1.body.changed[0].changes.length === 1 && p1.body.changed[0].changes[0].field === 'email' && p1.body.changed[0].changes[0].from === '' && p1.body.changed[0].changes[0].to === 'part@example.com' && p1.body.keepBlank === true, JSON.stringify(p1.body.changed));
const p1c = await api('sync/employees', { commit: true, confirm: true, rows: [{ '아이디': '부분직원', '이름': '부분직원', '이메일': 'part@example.com', '연락처': '', '근무시간': '', '급여': '', '주소': '', '비고': '', '생년월일': '' }] }, at);
check('부분 1차 재업로드 commit', p1c.body.committed === true);
ad = (await api('adminData', {}, at)).body;
part = ad.employees.find(e => e.name === '부분직원');
check('부분 1차 반영: 이메일만 저장되고 나머지는 그대로', part.email === 'part@example.com' && part.phone === '' && part.basePay === 0 && part.workHours === '' && part.hourly === undefined && part.total === 0, JSON.stringify(part));

// 2차 재업로드: 연락처·근무시간만 추가로 채움 (이메일·급여·주소 칸은 비어 있음)
const p2 = await api('sync/employees', { dryRun: true, rows: [{ '사업장': '㈜우진', '이름': '부분직원', '연락처': '010-0000-0088', '근무시간': '평일 09:00~18:00', '이메일': '', '급여': '', '주소': '', '기타사항': '' }] }, at);
const p2ch = p2.body.changed.find(c => c.name === '부분직원');
check('부분 2차 재업로드: 새로 채운 연락처·근무시간만 diff · 빈 이메일/급여/주소는 유지', p2.body.summary.changed === 1 && p2ch && p2ch.changes.length === 2 && p2ch.changes.some(c => c.field === 'phone' && c.from === '' && c.to === '010-0000-0088') && p2ch.changes.some(c => c.field === 'workHours' && c.to === '평일 09:00~18:00'), JSON.stringify(p2ch && p2ch.changes));
const p2c = await api('sync/employees', { commit: true, confirm: true, rows: [{ '사업장': '㈜우진', '이름': '부분직원', '연락처': '010-0000-0088', '근무시간': '평일 09:00~18:00', '이메일': '', '급여': '', '주소': '', '기타사항': '' }] }, at);
check('부분 2차 재업로드 commit', p2c.body.committed === true);
ad = (await api('adminData', {}, at)).body;
part = ad.employees.find(e => e.name === '부분직원');
check('부분 2차 반영: 기존 이메일 보존 + 연락처·근무시간 추가', part.email === 'part@example.com' && part.phone === '010-0000-0088' && part.workHours === '평일 09:00~18:00' && part.basePay === 0 && part.address === '', JSON.stringify(part));

// 3차: 전부 빈 칸으로 다시 올려도 변경 없음(지워지지 않음)
const p3 = await api('sync/employees', { dryRun: true, rows: [{ '아이디': '부분직원', '성명': '부분직원', '회사명': '㈜우진', '부서': '', '직책': '', '지역': '', '건물명': '', '연락처': '', '이메일': '', '급여': '', '근무시간': '', '주소': '', '총 연차': '', '사용': '', '남은 일수': '', '기타사항': '' }] }, at);
check('전부 빈 칸 재업로드: 변경 없음(기존 값 보존)', p3.body.summary.changed === 0 && p3.body.summary.unchanged === 1 && p3.body.summary.added === 0, JSON.stringify(p3.body.summary) + ' ' + JSON.stringify(p3.body.changed));
// 아이디·회사명 없이 이름+이메일만 채운 부분 행도 성명으로 기존 직원과 매칭(신규 중복 등록 금지)
const p3c = await api('sync/employees', { dryRun: true, rows: [{ '이름': '이순희', '회사명': '', '이메일': 'lee2@example.com', '연락처': '' }] }, at);
check('회사명 빈 부분 행: 성명으로 기존 직원 매칭(신규 등록 아님)', p3c.body.summary.added === 0 && p3c.body.summary.changed === 1 && p3c.body.changed[0].name === '이순희' && p3c.body.changed[0].changes.some(c => c.field === 'email' && c.to === 'lee2@example.com'), JSON.stringify(p3c.body.summary) + ' ' + JSON.stringify(p3c.body.changed));
// 주민번호 빈 칸이어도 기존 생년월일 보존
const p3b = await api('sync/employees', { dryRun: true, rows: [{ '아이디': '홍길동', '이름': '홍길동', '주민번호': '', '이메일': 'hong2@example.com' }] }, at);
check('빈 주민번호 칸 → 기존 생년월일 유지(변경 없음)', p3b.body.summary.changed === 0 && p3b.body.summary.unchanged === 1, JSON.stringify(p3b.body.summary) + ' ' + JSON.stringify(p3b.body.changed));
// 의도적으로 지울 때만: keepBlank:false → 빈 연락처 칸이 기존 값을 지운다
const p4 = await api('sync/employees', { dryRun: true, keepBlank: false, rows: [{ '아이디': '부분직원', '이름': '부분직원', '연락처': '' }] }, at);
check('빈 칸 유지 해제(keepBlank:false): 빈 칸은 지워짐으로 표시', p4.body.keepBlank === false && p4.body.summary.changed === 1 && p4.body.changed[0].changes.some(c => c.field === 'phone' && c.from === '010-0000-0088' && c.to === ''), JSON.stringify(p4.body.changed));
const p4c = await api('sync/employees', { commit: true, confirm: true, keepBlank: false, rows: [{ '아이디': '부분직원', '이름': '부분직원', '연락처': '' }] }, at);
check('빈 칸 유지 해제 commit: 연락처만 지워지고 이메일·근무시간은 유지', p4c.body.committed === true);
ad = (await api('adminData', {}, at)).body;
part = ad.employees.find(e => e.name === '부분직원');
check('해제 반영 결과', part.phone === '' && part.email === 'part@example.com' && part.workHours === '평일 09:00~18:00', JSON.stringify(part));

// 템플릿 재다운로드: 지금까지 저장된 최신 값이 담겨 내려온다 → 부족한 칸만 더 채워 다시 올리는 반복 흐름
const tplAfter = (await raw('/api/exportEmployeesTemplate', { token: at })).body;
const partRowOut = tplAfter.rows.find(r => r['이름'] === '부분직원');
check('템플릿 재다운로드: 이전에 채운 값(이메일·근무시간) 포함, 빈 칸은 빈 값', partRowOut && partRowOut['이메일'] === 'part@example.com' && partRowOut['근무시간'] === '평일 09:00~18:00' && partRowOut['연락처'] === '' && partRowOut['주소'] === '' && partRowOut['생년월일(주민번호 앞자리)'] === '', JSON.stringify(partRowOut));
const round2 = await api('sync/employees', { dryRun: true, rows: tplAfter.rows }, at);
check('템플릿 재다운로드 그대로 재업로드: 전원 변경 없음', round2.body.summary.changed === 0 && round2.body.summary.added === 0 && round2.body.summary.resigned === 0 && round2.body.summary.unchanged === tplAfter.rows.length, JSON.stringify(round2.body.summary));

// =====================================================================
// E. 근로계약서 자동 작성·목록·인쇄 보안
// =====================================================================
const contractData = { employerName: '(주)우진디엠씨', ceoName: '홍대표', employerAddr: '부산시 가상구 예시로 10', workerName: '홍길동', birthDate: '1970-01-01',
  workerAddr: '부산시 가상구 예시로 1', workerPhone: '010-0000-0001', contractStart: `${Y}-01-01`, contractEnd: `${Y}-06-30`, workplace: '가온빌딩',
  duties: '① 관리소장 업무 ② 건물 순찰', workRows: [{ day: '평일', time: '08:00~14:00', breakH: '1.0', workH: '5.0', hourly: '10,700', wage: '1,400,000' }],
  totalWage: '1,400,000', payDay: '익월 5일', date: `${Y}-01-01`, note: '' };
const cSave = await api('contractSave', { empId: hong.id, year: Y, templateType: 'fixed', data: contractData }, at);
check('근로계약서 저장', cSave.status === 200 && cSave.body.ok && cSave.body.id && cSave.body.url === '/api/contract/' + cSave.body.id, JSON.stringify(cSave.body));
const cd = await api('contractData', { year: Y }, at);
check('근로계약서 목록(관리자)', cd.body.ok && cd.body.contracts.length === 1 && cd.body.contracts[0].empId === hong.id && cd.body.contracts[0].templateName === '기간제 근로계약서' && cd.body.templates.length === 3);
const cUrl = '/api/contract/' + cSave.body.id;
const cNoAuth = await raw(cUrl);
check('계약서 인쇄: 미로그인 401', cNoAuth.status === 401 && cNoAuth.body.error.includes('권한이 없습니다'));
const cOther = await raw(cUrl, { token: kimTok });
check('계약서 인쇄: 타 직원 403', cOther.status === 403 && cOther.body.error.includes('본인 문서만'));
const cOwner = await raw(cUrl, { token: (await api('login', { user: '홍길동', pw: '1234' })).body.token });
check('계약서 인쇄: 본인 200', cOwner.status === 200 && cOwner.text.includes('근로계약서'));
const cAdmin = await raw(cUrl, { token: at });
check('계약서 인쇄: 관리자 200', cAdmin.status === 200);
for (const t of ['근로계약서', '계약기간', '근로장소', '업무내용', '근무시간', '휴일 및', '퇴직 등', '손해배상', '해지사유', '비밀준수', '인쇄 / PDF로 저장', 'Gulim',
  '홍길동', '홍대표', '가온빌딩', '1,400,000', `${Y}. 01. 01`, `${Y}. 06. 30`, '생년월일', '익월 5일', '포괄임금', '@page{size:A4;margin:0}'])
  check(`계약서 본문: ${t}`, cAdmin.text.includes(t));
check('계약서: 주민등록번호는 수기/인쇄 직전 선택 입력(서버 미저장)', cAdmin.text.includes('주민번호: <span id="rrnCell">수기 기재</span>') && cAdmin.text.includes("location.hash") && cAdmin.text.includes('rrn='));
// 쿠키 인증(브라우저 새 탭·window.open 인쇄)
const hongLogin = await api('login', { user: '홍길동', pw: '1234' });
const cookie = (hongLogin.setCookie || '').split(';')[0];
const cCookie = await raw(cUrl, { cookie });
check('계약서 인쇄: 로그인 쿠키(vm_token) 200', cookie.startsWith('vm_token=') && cCookie.status === 200);
// 직원 me에 본인 계약서 목록
const meHong = await api('me', {}, hongLogin.body.token);
check('직원 me: 본인 계약서 목록 포함', meHong.body.contracts && meHong.body.contracts.length === 1 && meHong.body.contracts[0].url === cUrl);
// 같은 직원·연도·양식 다시 저장 → 새로 만들지 않고 갱신
const cSave2 = await api('contractSave', { empId: hong.id, year: Y, templateType: 'fixed', data: { ...contractData, totalWage: '1,500,000' } }, at);
check('계약서: 같은 직원·연도·양식은 갱신', cSave2.body.id === cSave.body.id && sqlite.prepare('SELECT COUNT(*) c FROM contracts').get().c === 1 && sqlite.prepare('SELECT data_json FROM contracts WHERE id=?').get(cSave.body.id).data_json.includes('1,500,000'));
// 무기직·초단시간 양식
const cOpen = await api('contractSave', { empId: kim.id, year: Y, templateType: 'open', data: { ...contractData, workerName: '김영희', workplace: '가온빌딩', contractEnd: '' } }, at);
const cOpenHtml = await raw('/api/contract/' + cOpen.body.id, { token: at });
check('무기직 양식: 기간의 정함이 없는 근로계약', cOpen.status === 200 && cOpenHtml.text.includes('기간의 정함이 없는 근로계약') && cOpenHtml.text.includes('무기직(정규직) 근로계약서'));
const cShort = await api('contractSave', { empId: lee.id, year: Y, templateType: 'short', data: { ...contractData, workerName: '이순희', workplace: '나래프라자' } }, at);
const cShortHtml = await raw('/api/contract/' + cShort.body.id, { token: at });
check('초단시간 양식: 초단근로자 문구', cShort.status === 200 && cShortHtml.text.includes('초단근로자') && cShortHtml.text.includes('연차휴가 해당 없음'));
// 없는 계약서 404
check('계약서: 없는 번호 404', (await raw('/api/contract/nope', { token: at })).status === 404);
// 데이터 최소화(저장된 data_json에 주민번호 없음)
check('계약서 저장 데이터 최소화(주민번호 미저장)', !sqlite.prepare('SELECT data_json FROM contracts WHERE id=?').get(cSave.body.id).data_json.includes('주민등록') && !sqlite.prepare('SELECT data_json FROM contracts WHERE id=?').get(cSave.body.id).data_json.includes('rrn'));

// =====================================================================
// E-2. v1.2.1 근로계약서 안전 기준(옵션 확장) — 업무내용 7종·연차 5변형·임금표 별도행·고용승계·프리셋·위험 조항 기본 OFF
// =====================================================================
const cdMeta = await api('contractData', { year: Y }, at);
const dutyIds = (cdMeta.body.dutyPresets || []).map(x => x.id);
const dutyOf = id => (cdMeta.body.dutyPresets || []).find(x => x.id === id) || {};
check('v1.2.1: 업무내용 실물 원문 프리셋 7종 제공', dutyIds.length === 7 && ['cleaning', 'manager', 'parking', 'assistant', 'accounting', 'legal', 'guard'].every(id => dutyIds.includes(id))
  && dutyOf('cleaning').duties === '① 건물 청소'
  && dutyOf('manager').duties.includes('① 관리비 부과/징수') && dutyOf('manager').duties.includes('⑥ 기타 건물관리와 관련된 제반 업무')
  && dutyOf('parking').duties === '① 주차관리 및 청소'
  && dutyOf('assistant').duties.includes('① 관리소장 업무보조')
  && dutyOf('accounting').duties === '① 관리비 산출 및 기타 경리업무'
  && dutyOf('legal').duties.includes('① 미납관리비 관련업무') && dutyOf('legal').duties.includes('③소송 및 법원 관련 업무')
  && dutyOf('guard').duties === '① 시설물 경비', JSON.stringify(dutyIds));
check('v1.2.1: 기본 양식 id 3종 유지(기존 호환)', cdMeta.body.templates.length === 3 && cdMeta.body.templates.map(t => t.id).join(',') === 'fixed,open,short');
// 박민수(경비)는 기존 테스트에서 계약서가 없으므로 임시 계약서 1건을 갱신·재사용하고 마지막에 삭제한다(백업 테스트의 계약서 3건 유지).
const { duties: _ctDuties, ...contractDataNoDuties } = contractData;
const parkBase = { ...contractDataNoDuties, workerName: '박민수', workplace: '라온타워' };
const tempContractIds = new Set();
async function savePark(data, tag) {
  const r = await api('contractSave', { empId: park.id, year: Y, templateType: 'fixed', data: { ...parkBase, ...data } }, at);
  check('v1.2.1 저장: ' + tag, r.status === 200 && r.body.ok && !!r.body.id, JSON.stringify(r.body));
  if (r.body && r.body.id) tempContractIds.add(r.body.id);
  return { id: r.body.id, html: await raw('/api/contract/' + r.body.id, { token: at }) };
}
// 1) 기본값 — 위험 조항 2종 기본 OFF, 전자서명 동의 기본 ON, 직무(경비) 자동 추천
const vp1 = await savePark({ dutyPreset: 'guard', dutiesChange: 'standard', dismissType: 'guard' }, '기본값(경비형 해지)');
const vp1json = JSON.parse(sqlite.prepare('SELECT data_json FROM contracts WHERE id=?').get(vp1.id).data_json);
check('v1.2.1 기본값: 위험 조항 2종 기본 OFF', vp1json.includeContractTermination === false && vp1json.includeWageDeduction50 === false, JSON.stringify({ a: vp1json.includeContractTermination, b: vp1json.includeWageDeduction50 }));
check('v1.2.1 기본값: 전자문서·모바일 전자서명 동의 기본 ON', vp1json.eSign === true && vp1.html.text.includes('전자문서 및 사내 시스템의 모바일 전자서명을 서면 교부·서명과 동일한 효력으로 인정한다.'));
check('v1.2.1 직무 자동 추천: 경비 → 업무내용 "① 시설물 경비"', vp1.html.text.includes('① 시설물 경비') && vp1json.dutyPreset === 'guard');
check('v1.2.1 위험 조항 OFF 인쇄: 도급계약 해지 즉시 당연해지·급여 50% 공제·경고 배지 없음', !vp1.html.text.includes('사용자의 발주처와의 도급계약의 해지가 있을 때') && !vp1.html.text.includes('급여의 50%는 지급하지 아니한다') && !vp1.html.text.includes('법적 검토 필요'));
check('v1.2.1 경비형 해지 ③ 변형 문구 + ⑦은 선택 시에만', vp1.html.text.includes('③ 근로자가 근무하는 사용자의 발주처와의 도급계약이 해지가 되는데 중대한 영향을 미쳤을 때.') && !vp1.html.text.includes('⑦ 근로자가 근무하는 사용자의 발주처와의 도급계약이 해지가 되었을 때'));
check('v1.2.1 업무내용 변경권 문구(미화·소장형)', vp1.html.text.includes('“갑”은 필요시 “을”의 업무내용을 변경할 수 있으며'));
// 2) 초단시간 법령 기준 강제 + 모순 방지
const shortForced = await api('contractSave', { empId: park.id, year: Y, templateType: 'short', data: { ...parkBase, leaveType: 'promote', duties: '① 시설물 경비' } }, at);
if (shortForced.body && shortForced.body.id) tempContractIds.add(shortForced.body.id);
const shortJson = JSON.parse(sqlite.prepare('SELECT data_json FROM contracts WHERE id=?').get(shortForced.body.id).data_json);
const shortHtml = await raw('/api/contract/' + shortForced.body.id, { token: at });
check('v1.2.1 초단시간: 연차 법령 기준 강제(leaveType none_short)', shortJson.leaveType === 'none_short' && shortHtml.text.includes('주 15시간 미만 초단근로자인 경우 연차휴가 해당 없음을 확인한다.') && !shortHtml.text.includes('연차사용촉진제도 시행)'));
check('v1.2.1 초단시간: 퇴직금 미지급 문구·DC형 퇴직금 문구 없음', shortHtml.text.includes('주 15시간 미만 초단근로자의 경우 근로기준법에 따른 법령에 따라 지급되지 아니한다.') && !shortHtml.text.includes('DC형 퇴직연금'));
const fixedShortLaw = await savePark({ leaveType: 'none_short', duties: '① 건물 청소', dutyPreset: 'cleaning' }, '초단 법령 기준(기간제·모순 방지)');
check('v1.2.1 초단 법령 기준(기간제): 연차 해당 없음 + 퇴직금 미지급 동시 적용', fixedShortLaw.html.text.includes('연차휴가 해당 없음') && fixedShortLaw.html.text.includes('지급되지 아니한다') && !fixedShortLaw.html.text.includes('DC형 퇴직연금'));
// 3) 고용승계 ※ 문구
const succ = await savePark({ duties: '① 건물 청소', succession: true, successionCompany: '(주)강동비엠씨' }, '고용승계');
check('v1.2.1 고용승계 ※ 문구 삽입', succ.html.text.includes('※ 퇴직금 산정,승급 등 모든 근로관계에 대하여 고용승계에 따른 (주)강동비엠씨 사업장의 근속기간을 적용한다.'));
const noSucc = await savePark({ duties: '① 건물 청소' }, '고용승계 해제');
check('v1.2.1 고용승계 미체크 시 ※ 문구 없음', !noSucc.html.text.includes('고용승계에 따른'));
// 4) 연차수당 3변형(급여 포함 / 상·하반기 분할 / 급여표 별도행) + 일반 부과
const lvInc = await savePark({ leaveType: 'pay_included', duties: '① 건물 청소' }, '연차수당 급여 포함형');
check('v1.2.1 연차 직접: 급여 포함형', lvInc.html.text.includes('연차사용촉진제도를 시행중이나 업무 특성상 연차수당은 급여에 포함하여 지급한다.'));
const lvHalf = await savePark({ leaveType: 'pay_semiannual', duties: '① 건물 청소' }, '연차수당 상/하반기 분할 지급형');
check('v1.2.1 연차 직접: 상/하반기 분할 지급형', lvHalf.html.text.includes('미사용 연차수당은 상/하반기로 나누어 지급한다'));
const lvGen = await savePark({ leaveType: 'general', duties: '① 건물 청소' }, '일반 부과형(촉진문구 없음)');
check('v1.2.1 연차 직접: 일반 부과(촉진문구 없음)', lvGen.html.text.includes('② 연차휴가: 근로기준법에 따른 법령에 따라 부과한다.') && !lvGen.html.text.includes('연차사용촉진제도 시행)') && !lvGen.html.text.includes('연차수당은 급여에 포함'));
const lvRow = await savePark({ leaveType: 'promote', duties: '① 건물 청소', totalWage: '',
  wageComponents: [{ label: '기본급', amount: '1500000' }, { label: '식대', amount: '100000' }, { label: '유류비', amount: '0' }, { label: '연차수당', amount: '50000' }] }, '연차수당 급여표 별도행');
check('v1.2.1 연차수당 별도행: 임금표 행 + 연차 조항은 촉진 유지', lvRow.html.text.includes('<td colspan="5" class="wlbl">연차수당</td><td class="wc">50,000원</td>') && lvRow.html.text.includes('연차사용촉진제도 시행)'));
check('v1.2.1 임금표 별도행: 기본급·식대·연차수당 표시', lvRow.html.text.includes('>기본급</td>') && lvRow.html.text.includes('1,500,000원') && lvRow.html.text.includes('>식대</td>') && lvRow.html.text.includes('100,000원'));
check('v1.2.1 임금표 별도행: 빈 0원 행(유류비)은 인쇄에서 숨김', !lvRow.html.text.includes('>유류비</td>'));
check('v1.2.1 임금표 별도행: 합계 비었으면 별도행 자동 합계(1,650,000원)', lvRow.html.text.includes('<td colspan="5">급&nbsp;&nbsp;여</td><td>1,650,000원</td>'));
// 5) 전자문서·모바일 전자서명 동의 해제
const noSign = await savePark({ duties: '① 건물 청소', eSign: false }, '전자서명 동의 해제');
check('v1.2.1 전자서명 동의 해제 시 문구 없음', !noSign.html.text.includes('전자서명을 서면 교부·서명과 동일한 효력으로 인정한다'));
// 6) 임원·법무팀형 프리셋 — 위험 조항 기본 OFF vs 선택 ON(+경고 배지)
const execSafe = await savePark({ duties: '① 시설물 경비', dismissType: 'exec', wageNoteType: 'exec', junyong: true, workplaceMode: 'company_assigned' }, '임원·법무팀형(위험 조항 기본 OFF)');
check('v1.2.1 임원·법무팀형 기본: 위험 조항 없이 ①~③ 당연해지·6항목', execSafe.html.text.includes('①~③항의 사유에 해당하는 경우 그다음 날로 당연 해지된다.') && !execSafe.html.text.includes('도급계약의 해지가 있을 때') && !execSafe.html.text.includes('급여의 50%') && !execSafe.html.text.includes('법적 검토 필요'));
const riskOn = await savePark({ duties: '① 시설물 경비', dismissType: 'exec', includeContractTermination: true, includeWageDeduction50: true, wageNoteType: 'exec', junyong: true, workplaceMode: 'company_assigned' }, '임원·법무팀형(위험 조항 선택 ON)');
check('v1.2.1 위험 조항 ON: 도급계약 해지 즉시 당연해지 + 급여 50% 공제 + ①~④ 당연해지', riskOn.html.text.includes('① 사용자의 발주처와의 도급계약의 해지가 있을 때.') && riskOn.html.text.includes('급여의 50%는 지급하지 아니한다') && riskOn.html.text.includes('①~④항의 사유에 해당하는 경우 그다음 날로 당연 해지된다.'));
check('v1.2.1 위험 조항 ON 경고 배지', riskOn.html.text.includes('법적 검토 필요: 부당해고·임금전액지급 위반 소지가 있어 노무사 확인 후 사용하세요.'));
check('v1.2.1 임원·법무팀형: 임금 유의 5항(갑근세·주민세, 휴일수당)·준용·근로장소 회사 지정', riskOn.html.text.includes('갑근세 및 주민세') && riskOn.html.text.includes('휴일근로에 대한 수당') && riskOn.html.text.includes('⑤ "을"은 "갑"의 업무 특성상') && riskOn.html.text.includes('본 계약서에서 정하지 아니한 사항은 관계법령') && riskOn.html.text.includes('회사가 지정하는 곳으로 하며 이에 이의제기시 본 계약은 자동 해지되는 것으로 함.'));
// 7) 정산문구·주휴일·근로장소 공란·휴일·휴가 특약·업무내용 변경권 3변형
const misc = await savePark({ duties: '① 주차관리 및 청소', dutyPreset: 'parking', dutiesChange: 'parking', settleNote: true, weeklyHolidayDays: 2, workplaceMode: 'blank',
  specialNote: '인제빌딩은 연차휴가를 월 2일간 오후 근무시간을 조기 퇴근으로 대체하기로 한다.' }, '정산문구·주휴일·근로장소 공란·특약');
check('v1.2.1 정산문구 옵션', misc.html.text.includes('(근로시간 산정이 가능한 경우 수당을 정산)'));
check('v1.2.1 주휴일 일수 변경(매주 2일)', misc.html.text.includes('주휴일(매주 2일)'));
check('v1.2.1 근로장소 공란 모드(건물명 없이 ※ 문단만)', !misc.html.text.includes('근무 장소는 “갑”의 사업장 내') && misc.html.text.includes('※ 위 내용에도 불구하고 “갑”은 사업상 필요하다고 인정할 경우'));
check('v1.2.1 휴일·휴가 특약(인제빌딩 조기퇴근 대체)', misc.html.text.includes('- 인제빌딩은 연차휴가를 월 2일간 오후 근무시간을 조기 퇴근으로 대체하기로 한다.'));
check('v1.2.1 업무내용 변경권 주차형', misc.html.text.includes('근무 장소 및 관리건물을 변경하거나'));
const execDuty = await savePark({ duties: '① 미납관리비 관련업무 ② 법무에 관련한 전반적인 업무 ③소송 및 법원 관련 업무', dutyPreset: 'legal', dutiesChange: 'exec' }, '업무내용 법무·변경권 임원형');
check('v1.2.1 업무내용 변경권 임원·법무형', execDuty.html.text.includes('근무 장소 및 관련업무를 변경하거나'));
// 8) 오타 정리(촉잔·촉지·촉진젠·총진 없음) + 전자서명 없는 구버전 저장분 호환
const typoHtml = [vp1.html.text, lvInc.html.text, execSafe.html.text, misc.html.text].join('\n');
check('v1.2.1 오타 정리: 촉잔·촉지·촉진젠·총진 없음 + 정확한 표기', !/촉잔|촉지|촉진젠|총진/.test(typoHtml) && vp1.html.text.includes('부과한다.(연차사용촉진제도 시행)'));
// 9) 화면(index.html) 정적 확인
const htmlV121 = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
for (const token of ['id="ctPresets"', 'id="ctDutyPreset"', 'id="ctDutiesChange"', 'id="ctWorkplaceMode"', 'id="ctLeaveType"', 'id="ctWeeklyHolidayDays"',
  'id="ctWageComps"', 'id="ctSettleNote"', 'id="ctSuccession"', 'id="ctSuccessionCompany"', 'id="ctDismissType"', 'id="ctJunyong"',
  'id="ctIncludeContractTermination"', 'id="ctIncludeWageDeduction50"', 'id="ctRiskWarn"', 'id="ctESign"', 'id="ctSpecialNote"', 'id="ctShortNotice"', 'id="ctTemplateHint"',
  'function applyContractPreset', 'function setContractPeriod', 'function addWageComp', 'function ctLeaveChanged', 'function ctRiskChanged', 'function ctDutyPresetChanged',
  '법적 검토 필요: 부당해고·임금전액지급 위반 소지가 있어 노무사 확인 후 사용하세요.', '전자문서 및 사내 시스템의 모바일 전자서명을 서면 교부·서명과 동일한 효력으로 인정한다.',
  'setContractPeriod(6)', 'setContractPeriod(12)', 'setContractPeriod(3)', 'setContractPeriod(1)', '초단시간 근로계약서는 주 15시간 미만 근로자 기준으로', '무기직(기간의 정함 없음) 양식이 0건'])
  check(`v1.2.1 화면 요소: ${token}`, htmlV121.includes(token));
check('v1.2.1 화면: 위험 조항 체크박스 기본 미체크', /id="ctIncludeContractTermination" onchange="ctRiskChanged\(\)">/.test(htmlV121) && !/id="ctIncludeContractTermination"[^>]*checked/.test(htmlV121) && !/id="ctIncludeWageDeduction50"[^>]*checked/.test(htmlV121));
check('v1.2.1 화면: 전자문서·전자서명 동의 기본 체크', /id="ctESign"[^>]*checked/.test(htmlV121));
// 임시 계약서 정리 — 이후 백업 테스트가 기대하는 계약서 3건 유지
for (const id of tempContractIds) await api('contractDelete', { id }, at);
check('v1.2.1 임시 계약서 정리 후 계약서 3건 유지', sqlite.prepare('SELECT COUNT(*) c FROM contracts').get().c === 3, String(sqlite.prepare('SELECT COUNT(*) c FROM contracts').get().c));

// =====================================================================
// F. 10월(2차) 사용일 랜덤 지정
// =====================================================================
// 확인완료 직원 하나(이영희)를 추가해 제외 대상 검증
await api('saveEmployee', { employee: { name: '이영희', company: '(주)우진디엠씨', dept: '나래프라자', pos: '기사', region: '정관', building: '나래프라자', hireDate: '2022-03-02', total: 5, usedBase: 0 } }, at);
ad = (await api('adminData', {}, at)).body;
const leeYoung = ad.employees.find(e => e.name === '이영희');
let pd = (await api('promotionData', { year: Y }, at)).body;
const promoOf = (n) => pd.promotions.find(p => p.name === n);
// 이영희: 2차 지정 저장 후 수신 확인까지 완료 → 랜덤 대상 제외
await api('promotionSave', { id: promoOf('이영희').id, stage: '2', date: `${Y}-10-30`, dates: [{ date: getFutureWeekday(Y), days: 1 }] }, at);
const lyTok = (await api('login', { user: '이영희', pw: '1234' })).body.token;
const ackLy = await api('promotionAck', { year: Y, signType: '확인', signName: '이영희' }, lyTok);
check('이영희 2차 수신 확인(랜덤 제외 대상)', ackLy.status === 200);

const holidays = [`${Y}-11-03`, `${Y}-12-25`];
const prev = await api('promotionRandomAssign', { year: Y, startDate: `${Y}-10-31`, endDate: `${Y}-12-31`, holidays, excludeWeekends: true }, at);
check('랜덤 지정 미리보기 200', prev.status === 200 && prev.body.preview === true && prev.body.range.startDate === `${Y}-10-31` && prev.body.range.endDate === `${Y}-12-31`, JSON.stringify(prev.body).slice(0, 300));
const aNames = prev.body.assignments.map(a => a.name).sort();
check('랜덤 대상: 재직·잔여≥1·미확인 (퇴사·예외·확인완료 제외)', aNames.includes('홍길동') && aNames.includes('김영희') && aNames.includes('박민수') && aNames.includes('이순희') && !aNames.includes('이영희') && !aNames.includes('퇴사예정자') && !aNames.some(n => n.startsWith('김철수')), aNames.join(','));
let okShape = true, why = '';
for (const a of prev.body.assignments) {
  if (a.dates.length !== Math.ceil(a.remain)) { okShape = false; why = a.name + ' 개수'; }
  if (Math.abs(a.dates.reduce((s, d) => s + d.days, 0) - a.remain) > 0.001) { okShape = false; why = a.name + ' 합계'; }
  const seen = new Set();
  for (const d of a.dates) {
    const w = new Date(d.date + 'T00:00:00Z').getUTCDay();
    if (w === 0 || w === 6) { okShape = false; why = a.name + ' 주말 ' + d.date; }
    if (holidays.includes(d.date)) { okShape = false; why = a.name + ' 공휴일 ' + d.date; }
    if (d.date < `${Y}-10-31` || d.date > `${Y}-12-31`) { okShape = false; why = a.name + ' 범위 ' + d.date; }
    if (seen.has(d.date)) { okShape = false; why = a.name + ' 중복 ' + d.date; }
    seen.add(d.date);
    if (![0.5, 1].includes(d.days)) { okShape = false; why = a.name + ' 일수'; }
  }
  if (a.dates.map(d => d.date).join(',') !== a.dates.map(d => d.date).slice().sort().join(',')) { okShape = false; why = a.name + ' 정렬'; }
}
check('랜덤 배정: 잔여만큼 · 주말·공휴일·중복·범위 제외', okShape, why);
check('반차(0.5) 직원은 마지막 날짜가 0.5일', (() => { const a = prev.body.assignments.find(x => x.name === '이순희'); return a && a.remain === 1.5 && a.dates.length === 2 && a.dates.filter(d => d.days === 0.5).length === 1; })());
// 미리보기는 DB를 바꾸지 않는다
pd = (await api('promotionData', { year: Y }, at)).body;
check('랜덤 미리보기: DB 미반영(n2_saved_at 없음)', !promoOf('홍길동').n2SavedAt && !promoOf('박민수').n2SavedAt);
// 주말 포함 옵션 → 배정 가능 날짜가 늘어난다
const prevWeekend = await api('promotionRandomAssign', { year: Y, startDate: `${Y}-10-31`, endDate: `${Y}-12-31`, holidays, excludeWeekends: false }, at);
check('주말 제외 해제 시 배정 가능 날짜 증가', prevWeekend.body.poolDays > prev.body.poolDays);
// 미리보기 날짜를 관리자가 수동 조정해 확정
const assignments = prev.body.assignments.map(a => ({ promoId: a.promoId, dates: a.dates.map(d => ({ date: d.date, days: d.days })) }));
const hongAssign = assignments.find(a => a.promoId === promoOf('홍길동').id);
const usedByHong = new Set(hongAssign.dates.map(d => d.date));
let movedDate = '';
for (let i = 0; i < 10 && !movedDate; i++) { const cand = new Date(Date.parse(`${Y}-12-31T00:00:00Z`) - i * 86400000).toISOString().slice(0, 10); if (!usedByHong.has(cand)) movedDate = cand; }
hongAssign.dates[0].date = movedDate;
const commit = await api('promotionRandomAssign', { year: Y, commit: true, date: `${Y}-10-30`, note: '10월 랜덤 지정', assignments }, at);
check('랜덤 지정 확정 저장', commit.status === 200 && commit.body.committed === true && commit.body.saved === prev.body.assignments.length && commit.body.totalDays === prev.body.totalDays, JSON.stringify(commit.body).slice(0, 300));
pd = (await api('promotionData', { year: Y }, at)).body;
const hongP = promoOf('홍길동');
check('확정 후 2차 지정 저장(날짜·일수·통보일)', hongP.n2SavedAt !== '' && hongP.n2Days === 15 && hongP.n2Dates.length === 15 && hongP.n2Dates.some(d => d.date === movedDate) && hongP.n2Note === '10월 랜덤 지정');
const notice2 = await raw('/api/notice/' + hongP.id + '?stage=2', { token: at });
check('확정 후 2차 통보서 인쇄 200', notice2.status === 200 && notice2.text.includes('미사용 연차유급휴가 사용시기 지정 통보서'));
// 확정 검증: 중복 날짜·잔여 초과·다른 연도
const badDup = await api('promotionRandomAssign', { year: Y, commit: true, date: `${Y}-10-30`, assignments: [{ promoId: promoOf('박민수').id, dates: [{ date: `${Y}-12-29`, days: 1 }, { date: `${Y}-12-29`, days: 1 }] }] }, at);
check('확정 검증: 같은 날짜 중복 400', badDup.status === 400 && badDup.body.error.includes('두 번'));
const badOver = await api('promotionRandomAssign', { year: Y, commit: true, date: `${Y}-10-30`, assignments: [{ promoId: promoOf('박민수').id, dates: [{ date: `${Y}-12-29`, days: 1 }, { date: `${Y}-12-30`, days: 1 }, { date: `${Y}-12-31`, days: 1 }, { date: `${Y}-12-28`, days: 1 }] }] }, at);
check('확정 검증: 잔여 초과 400', badOver.status === 400 && badOver.body.error.includes('잔여 연차'));
const badYear = await api('promotionRandomAssign', { year: Y, commit: true, date: `${Y}-10-30`, assignments: [{ promoId: promoOf('박민수').id, dates: [{ date: `${Number(Y) + 1}-01-02`, days: 1 }] }] }, at);
check('확정 검증: 다른 연도 날짜 400', badYear.status === 400 && badYear.body.error.includes('년 날짜'));

// =====================================================================
// G. 연차계 미제출 자동 판정 + 노무수령거부통지서
// =====================================================================
// 지정일을 고정: 홍길동 12-29, 12-30 / 김영희 12-29 / 박민수 12-30 / 이순희 12-30
const D29 = `${Y}-12-29`, D30 = `${Y}-12-30`;
await api('promotionSave', { id: hongP.id, stage: '2', date: `${Y}-12-01`, dates: [{ date: D29, days: 1 }, { date: D30, days: 1 }] }, at);
await api('promotionSave', { id: promoOf('김영희').id, stage: '2', date: `${Y}-12-01`, dates: [{ date: D29, days: 1 }] }, at);
await api('promotionSave', { id: promoOf('박민수').id, stage: '2', date: `${Y}-12-01`, dates: [{ date: D30, days: 1 }] }, at);
await api('promotionSave', { id: promoOf('이순희').id, stage: '2', date: `${Y}-12-01`, dates: [{ date: D30, days: 0.5 }] }, at);
// 홍길동: 12-29 연차계 제출·승인 / 이순희: 12-30 반차 제출·승인 / 김영희·박민수는 미제출
const hTok = (await api('login', { user: '홍길동', pw: '1234' })).body.token;
const sH = await api('submit', { kind: '연차', start: D29, end: D29, reason: '가상' }, hTok);
await api('decide', { id: sH.body.id, action: 'approve1' }, at);
const leeTok = (await api('login', { user: '이순희', pw: '1234' })).body.token;
const sL = await api('submit', { kind: '반차', start: D30, end: D30, reason: '가상' }, leeTok);
await api('decide', { id: sL.body.id, action: 'approve1' }, at);

const rd = await api('refusalData', { year: Y }, at);
const rHong = rd.body.items.find(i => i.name === '홍길동');
const rKim = rd.body.items.find(i => i.name === '김영희');
const rPark = rd.body.items.find(i => i.name === '박민수');
const rLee = rd.body.items.find(i => i.name === '이순희');
check('거부 판정: 지정일별 연차계 대조(홍길동 29일 제출·30일 미제출)', rHong && rHong.dates.find(d => d.date === D29).submitted === true && rHong.dates.find(d => d.date === D29).reqStatus === '승인완료' && rHong.dates.find(d => d.date === D30).submitted === false && rHong.missedDates.join(',') === D30, JSON.stringify(rHong));
check('거부 판정: 미제출 상태·임박 계산', rHong.status === '미제출' && rKim.missedDates.join(',') === D29 && rPark.missedDates.join(',') === D30 && rHong.impending === (D30 <= new Date(Date.parse(T + 'T00:00:00Z') + 7 * 86400000).toISOString().slice(0, 10)));
check('거부 판정: 전부 제출한 이순희는 미제출 없음', rLee && rLee.missedDates.length === 0 && rLee.status === '제출완료');
check('거부 요약(미제출·이메일 누락 집계)', rd.body.summary.missed >= 3 && rd.body.summary.emailMissing >= 1 && rd.body.summary.complete >= 1 && rd.body.summary.total >= 5, JSON.stringify(rd.body.summary));

const issue1 = await api('refusalIssue', { year: Y, promoId: rHong.promoId, note: '가상 추가 안내' }, at);
check('노무수령거부통지서 발행(홍길동)', issue1.status === 200 && issue1.body.issued === 1 && issue1.body.issuedList[0].url.startsWith('/api/refusal/'), JSON.stringify(issue1.body));
const refId = issue1.body.issuedList[0].id;
const issueSkip = await api('refusalIssue', { year: Y, promoId: rLee.promoId }, at);
check('전부 제출한 직원은 발행 대상 아님(건너뜀)', issueSkip.body.issued === 0 && issueSkip.body.skipped[0].reason.includes('미제출 지정일이 없어'));
const bulk = await api('refusalIssue', { year: Y, promoIds: [rKim.promoId, rPark.promoId] }, at);
check('선택 일괄 발행(2명)', bulk.body.issued === 2);
const rd2 = await api('refusalData', { year: Y }, at);
const nHong = rd2.body.items.find(i => i.name === '홍길동').notice;
check('거부 데이터: 발행완료 표시·미제출 지정일 기록', nHong && nHong.status === '발행완료' && nHong.targetDate === D30 && nHong.note === '가상 추가 안내' && rd2.body.summary.issued === 3);
// 인쇄 보안
const rfNo = await raw('/api/refusal/' + refId);
check('거부통지서 인쇄: 미로그인 401', rfNo.status === 401);
const rfOther = await raw('/api/refusal/' + refId, { token: kimTok });
check('거부통지서 인쇄: 타 직원 403', rfOther.status === 403);
const rfOwner = await raw('/api/refusal/' + refId, { token: hTok });
const rfCookie = await raw('/api/refusal/' + refId, { cookie });
check('거부통지서 인쇄: 본인 200(토큰·쿠키)', rfOwner.status === 200 && rfCookie.status === 200, rfOwner.status + '/' + rfCookie.status);
const rfAdmin = await raw('/api/refusal/' + refId, { token: at });
for (const t of ['노무수령거부통지서', '근로기준법 제61조', '미제출', '홍길동', '가온빌딩', `${Y}. 12. 30.`, '인쇄 / PDF로 저장', 'Gulim', '담당자', '근로자 수신',
  '휴대폰', '노란 링크', 'http://test/', '가상 추가 안내', '연차수당이 지급되지 아니할 수 있습니다', '서명 또는 날인'])
  check(`거부통지서 본문: ${t}`, rfAdmin.status === 200 && rfAdmin.text.includes(t), t);
check('거부통지서: QR SVG 포함', rfAdmin.text.includes('<svg') && rfAdmin.text.includes('접속 QR 코드'));
const meHong2 = await api('me', {}, hTok);
check('직원 me: 본인 거부통지서 목록 포함', meHong2.body.refusals && meHong2.body.refusals.some(r => r.id === refId && r.url === '/api/refusal/' + refId));

// =====================================================================
// H. 이메일 발송 관리 (Resend)
// =====================================================================
const mp = await api('mailPreview', { docType: 'refusal', docId: refId, origin: 'https://vacation-manager.mycutelove00.workers.dev' }, at);
check('메일 미리보기(거부통지서): 제목·본문·인쇄 링크', mp.status === 200 && mp.body.subject.includes('노무수령거부통지서') && mp.body.subject.includes('홍길동') && mp.body.to === 'hong2@example.com' && mp.body.text.includes('/api/refusal/' + refId) && mp.body.text.includes('보안 안내') && mp.body.html.includes('https://vacation-manager.mycutelove00.workers.dev/api/refusal/' + refId), JSON.stringify(mp.body).slice(0, 300));
const mp2 = await api('mailPreview', { docType: 'notice2', docId: hongP.id }, at);
const dot = d => d.replace(/-/g, '. ').replace(/\. (\d{2})\. (\d{2})$/, '. $1. $2.');
check('메일 미리보기(2차 지정통보서): 제목·지정일·링크', mp2.status === 200 && mp2.body.subject.includes('사용시기 지정 통보서') && mp2.body.text.includes('stage=2') && mp2.body.text.includes(dot(D29)), JSON.stringify(mp2.body).slice(0, 300));

ad = (await api('adminData', {}, at)).body;
check('관리자 데이터: 메일 미설정 상태 정확히 표시', ad.settings.mailConfigured === false && ad.settings.mailProvider === 'Resend' && ad.settings.mailFrom === '' && !JSON.stringify(ad).includes('RESEND_API_KEY='));
// RESEND_API_KEY 없음 → 가짜 성공 금지
const sendNo = await api('mailSend', { docType: 'refusal', docId: refId }, at);
check('메일 미설정: 400 + 정확한 안내 + 미설정 플래그', sendNo.status === 400 && sendNo.body.ok === false && sendNo.body.configured === false && sendNo.body.code === 'MAIL_NOT_CONFIGURED' && sendNo.body.error === '이메일 발송 설정(RESEND_API_KEY)이 아직 연결되지 않았습니다', JSON.stringify(sendNo.body).slice(0, 200));
check('메일 미설정: 제목·본문 복사용 미리보기 함께 제공', sendNo.body.preview && sendNo.body.preview.subject && sendNo.body.preview.text && sendNo.body.preview.printUrl);
check('메일 미설정: 발송 로그 0건 · 발송완료로 바꾸지 않음', sqlite.prepare('SELECT COUNT(*) c FROM mail_logs').get().c === 0 && sqlite.prepare('SELECT sent_at FROM refusal_notices WHERE id=?').get(refId).sent_at === '');
const bulkNo = await api('mailSendBulk', { docType: 'refusal', docIds: [refId] }, at);
check('메일 일괄 발송도 미설정이면 400(가짜 성공 금지)', bulkNo.status === 400 && bulkNo.body.code === 'MAIL_NOT_CONFIGURED' && bulkNo.body.results.length === 0);

// 발신자 주소 설정
const setFrom = await api('adminSettings', { mailFrom: '연차관리 <noreply@example.com>', employerCeo: '홍대표', employerAddr: '부산시 가상구 예시로 10' }, at);
check('발신자 주소 저장', setFrom.status === 200);
const setFromBad = await api('adminSettings', { mailFrom: 'not an address' }, at);
check('발신자 주소 형식 오류 거부', setFromBad.status === 400);

// RESEND_API_KEY 있는 환경: 실제 Resend 요청을 가짜 fetch로 가로채 검증
const envKey = { ...env, RESEND_API_KEY: 're_test_secret_key_0001', MAIL_FROM: '' };
const sentCalls = [];
const realFetch = globalThis.fetch;
let nextResend = { ok: true, status: 200, body: { id: 'email_abc123' } };
globalThis.fetch = async (url, init = {}) => {
  sentCalls.push({ url: String(url), headers: init.headers || {}, body: JSON.parse(init.body || '{}') });
  return new Response(JSON.stringify(nextResend.body), { status: nextResend.status, headers: { 'Content-Type': 'application/json' } });
};
async function rawEnv(path, { method = 'POST', token, payload } = {}) {
  const h = { 'Content-Type': 'application/json' }; if (token) h.Authorization = 'Bearer ' + token;
  const res = await worker.fetch(new Request('http://test' + path, { method, headers: h, body: payload !== undefined ? JSON.stringify(payload) : undefined }), envKey);
  const text = await res.text(); let body = null; try { body = JSON.parse(text); } catch (e) {}
  return { status: res.status, body };
}
const adKey = (await rawEnv('/api/adminData', { token: at, payload: {} })).body;
check('관리자 데이터: API 키 값 비노출 · 설정됨만 표시', adKey.settings.mailConfigured === true && adKey.settings.mailFrom === '연차관리 <noreply@example.com>' && !JSON.stringify(adKey).includes('re_test_secret_key_0001'));
const sendOk = await rawEnv('/api/mailSend', { token: at, payload: { docType: 'refusal', docId: refId, origin: 'https://vacation-manager.mycutelove00.workers.dev' } });
check('메일 실제 발송 성공(설정 시)', sendOk.status === 200 && sendOk.body.ok === true && sendOk.body.providerId === 'email_abc123' && sendOk.body.to === 'hong2@example.com' && sendOk.body.provider === 'Resend', JSON.stringify(sendOk.body));
const call = sentCalls[0];
check('Resend 요청 형식: URL·Bearer 키·from·to·subject·html', sentCalls.length === 1 && call.url === 'https://api.resend.com/emails' && call.headers.Authorization === 'Bearer re_test_secret_key_0001' && call.body.from === '연차관리 <noreply@example.com>' && call.body.to[0] === 'hong2@example.com' && call.body.subject.includes('노무수령거부통지서') && call.body.html.includes('/api/refusal/' + refId) && call.body.html.includes('보안 안내'), JSON.stringify(call).slice(0, 300));
const log1 = (await rawEnv('/api/mailLogs', { token: at, payload: {} })).body;
check('발송 로그 기록(발송완료·provider id)', log1.logs.length === 1 && log1.logs[0].status === '발송완료' && log1.logs[0].providerId === 'email_abc123' && log1.logs[0].toEmail === 'hong2@example.com' && log1.logs[0].docType === 'refusal' && log1.logs[0].docId === refId);
const rdSent = (await rawEnv('/api/refusalData', { token: at, payload: { year: Y } })).body;
const sentItem = rdSent.items.find(i => i.name === '홍길동');
check('거부 데이터: 발송완료 상태·발송일 반영', sentItem.notice.status === '발송완료' && !!sentItem.notice.sentAt && sentItem.notice.mailStatus === '발송완료' && rdSent.summary.sent === 1);
// 2차 지정통보서 발송
const sendN2 = await rawEnv('/api/mailSend', { token: at, payload: { docType: 'notice2', docId: hongP.id } });
check('2차 지정통보서 메일 발송', sendN2.status === 200 && sendN2.body.ok && sentCalls[1].body.subject.includes('사용시기 지정 통보서') && sentCalls[1].body.html.includes('stage=2'));
// 이메일 없는 직원(박민수) → 발송하지 않고 정확히 안내
const parkNotice = rdSent.items.find(i => i.name === '박민수').notice;
const sendNoEmail = await rawEnv('/api/mailSend', { token: at, payload: { docType: 'refusal', docId: parkNotice.id } });
check('이메일 누락 직원: 발송 안 함·명부 입력 안내', sendNoEmail.status === 400 && sendNoEmail.body.ok === false && sendNoEmail.body.code === 'NO_EMAIL' && sendNoEmail.body.error.includes('이메일') && sentCalls.length === 2, JSON.stringify(sendNoEmail.body).slice(0, 200));
// Resend 실패 응답 → 실패 기록, 발송완료로 바꾸지 않음
nextResend = { ok: false, status: 422, body: { message: 'invalid from domain', name: 'validation_error' } };
const kimNotice = rdSent.items.find(i => i.name === '김영희').notice;
const sendFail = await rawEnv('/api/mailSend', { token: at, payload: { docType: 'refusal', docId: kimNotice.id } });
check('Resend 실패: 502·가짜 성공 없음·실패 로그', sendFail.status === 502 && sendFail.body.ok === false && sendFail.body.code === 'SEND_FAILED' && sendFail.body.error.includes('invalid from domain'), JSON.stringify(sendFail.body).slice(0, 200));
const log2 = (await rawEnv('/api/mailLogs', { token: at, payload: {} })).body;
check('실패 로그 기록 + 거부통지서 mail_status 실패', log2.logs.some(l => l.status === '실패' && l.error.includes('invalid from domain')) && sqlite.prepare('SELECT mail_status FROM refusal_notices WHERE id=?').get(kimNotice.id).mail_status === '실패' && sqlite.prepare('SELECT sent_at FROM refusal_notices WHERE id=?').get(kimNotice.id).sent_at === '');
// 일괄 발송(성공)
nextResend = { ok: true, status: 200, body: { id: 'email_bulk_1' } };
const bulkOk = await rawEnv('/api/mailSendBulk', { token: at, payload: { docType: 'refusal', docIds: [kimNotice.id, parkNotice.id] } });
check('일괄 발송: 성공 1 · 실패(이메일 없음) 1 정확히 보고', bulkOk.status === 200 && bulkOk.body.sent === 1 && bulkOk.body.failed === 1 && bulkOk.body.results.find(r => r.docId === parkNotice.id).code === 'NO_EMAIL' && bulkOk.body.results.find(r => r.docId === kimNotice.id).ok === true, JSON.stringify(bulkOk.body).slice(0, 300));
globalThis.fetch = realFetch;

// =====================================================================
// I. 백업 v3 / 구버전 v2 복원 호환 / 비밀키 비노출
// =====================================================================
const bkRes = await raw('/api/admin/backup', { token: at });
const bk = JSON.parse(bkRes.text);
check('백업 v3: 새 테이블·확장 컬럼 포함', bk.schemaVersion === 3 && bk.data.contracts.length === 3 && bk.data.refusal_notices.length === 3 && bk.data.mail_logs.length >= 3 && bk.data.sync_logs.length >= 2
  && bk.data.employees.some(e => e.email === 'hong2@example.com' && e.base_pay === 1500000) && bk.counts.contracts === 3 && bk.counts.refusal_notices === 3, JSON.stringify(bk.counts));
check('백업: 동기화 키 해시는 제외', !bk.data.settings.syncApiKeyHash && !JSON.stringify(bk).includes('re_test_secret_key_0001'));
const pv = await api('admin/restore', { mode: 'preview', backup: bk }, at);
check('v3 백업 복원 미리보기', pv.status === 200 && pv.body.preview.counts.contracts === 3 && pv.body.preview.counts.refusal_notices === 3 && pv.body.preview.counts.mail_logs === bk.data.mail_logs.length, JSON.stringify(pv.body.preview.counts));
const rs = await api('admin/restore', { mode: 'confirm', confirm: true, backup: bk }, at);
check('v3 백업 복원 실행', rs.status === 200 && rs.body.restored.contracts === 3 && rs.body.restored.refusal_notices === 3);
check('복원 후 계약서·거부통지서·메일로그 유지', sqlite.prepare('SELECT COUNT(*) c FROM contracts').get().c === 3 && sqlite.prepare('SELECT COUNT(*) c FROM refusal_notices').get().c === 3 && sqlite.prepare('SELECT COUNT(*) c FROM mail_logs').get().c === Math.max(1, bk.data.mail_logs.length));
// 구버전 v2 백업(새 키 없음) 복원 호환
const bk2 = JSON.parse(JSON.stringify(bk));
bk2.schemaVersion = 2;
delete bk2.data.contracts; delete bk2.data.refusal_notices; delete bk2.data.mail_logs; delete bk2.data.sync_logs;
delete bk2.counts.contracts; delete bk2.counts.refusal_notices; delete bk2.counts.mail_logs; delete bk2.counts.sync_logs;
const pv2 = await api('admin/restore', { mode: 'preview', backup: bk2 }, at);
check('v2 백업 복원 미리보기 호환', pv2.status === 200 && pv2.body.preview.schemaVersion === 2 && pv2.body.preview.counts.employees === bk.data.employees.length);
const rs2 = await api('admin/restore', { mode: 'confirm', confirm: true, backup: bk2 }, at);
check('v2 백업 복원 실행 (새 테이블은 현재 값 유지)', rs2.status === 200 && sqlite.prepare('SELECT COUNT(*) c FROM contracts').get().c === 3 && sqlite.prepare('SELECT COUNT(*) c FROM employees WHERE active=1').get().c === bk.data.employees.length, JSON.stringify(rs2.body) + ' contracts=' + sqlite.prepare('SELECT COUNT(*) c FROM contracts').get().c + ' emp=' + sqlite.prepare('SELECT COUNT(*) c FROM employees WHERE active=1').get().c + ' exp=' + bk.data.employees.filter(e => (e.status || 'active') !== 'resigned').length);
const badBk = JSON.parse(JSON.stringify(bk)); badBk.data.contracts = 'oops';
check('손상 백업(새 테이블 형식 오류) 거부', (await api('admin/restore', { mode: 'preview', backup: badBk }, at)).status === 400);

// =====================================================================
// J. 버전 · 화면 정적 확인
// =====================================================================
const v = await raw('/api/version');
check('버전 API: v1.2.1 · build cloudflare-2026-12-28b', v.status === 200 && v.body.version === '1.2.1' && v.body.build === 'cloudflare-2026-12-28b');
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
for (const token of ['id="homeMain"', 'id="hrMain"', 'id="cardRandom"', 'id="cardRefusal"', 'id="cardMail"', 'id="cardContracts"',
  'id="contractModal"', 'id="syncBoxHr"', 'id="syncBoxLeave"', 'id="mailPreviewModal"',
  'function goProgram', 'function renderSyncBox', 'function parseRosterRows', 'function openContractModal', 'function saveContractDoc',
  'function loadRandomPreview', 'function commitRandomAssign', 'function loadRefusal', 'function issueRefusal', 'function openMailPreview', 'function sendMailDoc',
  'function syncLoadPreview', 'function syncCommit', 'function exportEmployeesTemplate', 'function renderHR', 'function renderHome',
  'syncKeepBlank_', '빈 칸 유지', '(미입력)', 'id="empMissing"', 'id="empMissingBadges"', 'function empIssueFlags', 'function renderEmpMissingBadges', 'function setEmpMissing',
  '이메일 없음', '연락처 없음', '급여 미입력', '주소 없음', '계약서 미작성',
  '↔ 연차관리로', '↔ 근로자관리로', '🏠 홈', '연차관리 프로그램', '근로자 관리 프로그램',
  "var APP_VERSION = '1.2.1'", '<meta name="app-version" content="1.2.1">'])
  check(`화면 요소: ${token}`, html.includes(token));
check('화면: 연차관리 프로그램 상단 전환 버튼·홈 버튼', html.includes('goProgram(\'hr\')') && html.includes('goProgram(\'leave\')') && html.includes('location.pathname'));
check('화면: 메일 미설정 안내 문구 유지', html.includes('RESEND_API_KEY'));

console.log(`\n근로자관리·연차관리 분리 구축 총 ${pass}개 검사 전부 통과`);
