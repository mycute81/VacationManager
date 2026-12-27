// 기존 D1(구버전 스키마: 지역·입사일·재직상태 없음, promotions 테이블 없음)에서
// ensureSchema의 자동 ALTER TABLE/CREATE TABLE 마이그레이션이 기존 데이터를 그대로 두고 동작하는지 검증
// 가상 이름만 사용한다
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/worker.js';

let pass = 0;
const check = (name, cond, extra = '') => {
  if (!cond) { console.error('FAIL', name, extra); process.exit(1); }
  pass++; console.log('ok', name);
};

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(`
CREATE TABLE employees (
  id TEXT PRIMARY KEY, user TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  company TEXT DEFAULT '', dept TEXT DEFAULT '', pos TEXT DEFAULT '',
  total REAL DEFAULT 0, used_base REAL DEFAULT 0,
  pw_hash TEXT NOT NULL, salt TEXT NOT NULL,
  must_change INTEGER DEFAULT 1, active INTEGER DEFAULT 1, is_admin INTEGER DEFAULT 0
);
CREATE TABLE requests (
  id TEXT PRIMARY KEY, emp_id TEXT, user TEXT, name TEXT, company TEXT,
  dept TEXT, pos TEXT, kind TEXT, etc TEXT, start TEXT, end TEXT,
  days REAL, reason TEXT, evidence TEXT, status TEXT DEFAULT '대기',
  reject_reason TEXT DEFAULT '', created_at TEXT, decided_at TEXT DEFAULT '',
  attachment_key TEXT DEFAULT '', attachment_name TEXT DEFAULT ''
);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE devices (token TEXT PRIMARY KEY, platform TEXT DEFAULT '', user TEXT, updated_at TEXT);
CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user TEXT, role TEXT, expires TEXT);
INSERT INTO settings(key,value) VALUES
  ('adminSalt','7fc3f4845cde8adcc588a04921a5a51c'),
  ('adminPwHash','86acf6bd9833cac9467994c1453a90538fc809f77cd7abe2c8759da1dcdba7ee'),
  ('approver1','담당'), ('company','');
`);
const Y = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 4);
const insEmp = sqlite.prepare('INSERT INTO employees(id,user,name,company,dept,pos,total,used_base,pw_hash,salt,must_change,active,is_admin) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
insEmp.run('e1', '홍길동', '홍길동', '회사A', '가상빌딩A', '소장', 15, 2, 'legacy-hash-1', 'legacy-salt-1', 0, 1, 0);
insEmp.run('e2', '김철수', '김철수', '회사B', '예시빌딩B', '미화', 16, 0, 'legacy-hash-2', 'legacy-salt-2', 0, 1, 0);
sqlite.prepare("INSERT INTO requests(id,emp_id,user,name,company,dept,pos,kind,etc,start,end,days,reason,evidence,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
  .run('r1', 'e1', '홍길동', '홍길동', '회사A', '가상빌딩A', '소장', '연차', '', Y + '-03-02', Y + '-03-02', 1, '개인 사정', '', '승인완료', Y + '-03-01T00:00:00Z');
// 구버전에는 없던 컬럼/테이블 확인용
const colsBefore = sqlite.prepare('PRAGMA table_info(employees)').all().map(c => c.name);
check('구버전 스키마에는 region/hire_date 없음', !colsBefore.includes('region') && !colsBefore.includes('hire_date'));
check('구버전 스키마에는 promotions 테이블 없음', !sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='promotions'").get());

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
};
const env = { DB, ASSETS: { fetch: async () => new Response('') } };
async function req(method, path, payload, token) {
  const res = await worker.fetch(new Request('http://test' + path, {
    method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (token || '') },
    body: payload !== undefined ? JSON.stringify(payload) : undefined,
  }), env);
  const text = await res.text();
  let body = null; try { body = JSON.parse(text); } catch (e) {}
  return { status: res.status, body, text };
}
const api = (action, payload = {}, token = '') => req('POST', '/api/' + action, payload, token);

const at = (await api('login', { user: 'admin', pw: 'admin' })).body.token;
check('구버전 DB에서 관리자 로그인', !!at);
const ad = await api('adminData', {}, at);
check('기존 직원 2명 그대로 로드', ad.body.employees.length === 2 && ad.body.employees.every(e => e.region === '' && e.hireDate === '' && e.status === 'active' && e.resignDate === ''));
check('기존 신청서 그대로 로드', ad.body.requests.length === 1 && ad.body.requests[0].status === '승인완료');

const colsAfter = sqlite.prepare('PRAGMA table_info(employees)').all().map(c => c.name);
check('자동 ALTER TABLE: employees 새 컬럼 6개', ['region', 'building', 'hire_date', 'promo_exempt', 'resign_date', 'status'].every(c => colsAfter.includes(c)));
check('자동 ALTER TABLE: requests.cancel_of', sqlite.prepare('PRAGMA table_info(requests)').all().map(c => c.name).includes('cancel_of'));
check('자동 ALTER TABLE: devices.sub', sqlite.prepare('PRAGMA table_info(devices)').all().map(c => c.name).includes('sub'));
check('자동 CREATE TABLE: promotions', !!sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='promotions'").get());

const pd = await api('promotionData', { year: Y }, at);
check('구버전 데이터로 촉진 대상 자동 생성', pd.body.ok === true && pd.body.promotions.length === 2 && pd.body.summary.target === 2, JSON.stringify(pd.body.summary));
const hong = pd.body.promotions.find(p => p.name === '홍길동');
check('기존 신청서 반영 잔여 연차 계산(15-2-1=12)', hong.total === 15 && hong.used === 3 && hong.remain === 12, JSON.stringify(hong));
check('지역·입사일 빈 직원도 정상 상태', hong.region === '' && hong.hireDate === '' && hong.n1Status === '미통보');

// 고지서 저장·인쇄도 바로 가능
const sv = await api('promotionSave', { id: hong.id, stage: '1', date: Y + '-07-05' }, at);
check('구버전 직원 1차 고지서 저장', sv.body.ok === true);
const notice = await req('GET', '/api/notice/' + hong.id + '?stage=1', undefined, at);
check('구버전 직원 1차 고지서 인쇄 화면', notice.status === 200 && notice.text.includes('연차유급휴가 사용 촉구서') && notice.text.includes('12일'));

// 백업·복원도 새 컬럼 포함해 정상
const bk = await req('GET', '/api/admin/backup', undefined, at);
const backup = JSON.parse(bk.text);
check('구버전 DB 백업: 새 컬럼 포함', bk.status === 200 && backup.counts.employees === 2 && backup.counts.requests === 1 && backup.counts.promotions === 2
  && backup.data.employees.every(e => 'region' in e && 'hire_date' in e && 'resign_date' in e && 'status' in e));
const pv = await api('admin/restore', { mode: 'preview', backup }, at);
check('구버전 DB 백업 미리보기', pv.body.ok === true && pv.body.preview.counts.promotions === 2);
const rr = await api('admin/restore', { mode: 'confirm', confirm: true, backup }, at);
check('구버전 DB 백업 복원', rr.body.ok === true && rr.body.restored.employees === 2);
const after = await api('adminData', {}, at);
check('복원 후 기존 데이터 유지', after.body.employees.length === 2 && after.body.requests.length === 1 && after.body.settings.approver1 === '담당');

console.log(`\n구버전 D1 자동 마이그레이션 ${pass}개 검사 전부 통과`);
