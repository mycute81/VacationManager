// VacationManager Cloudflare Worker: D1(데이터) + R2(증빙 파일) + Firebase 푸쉬
// 실명 명부는 코드에 없다. 관리자 화면 엑셀 가져오기로 D1에만 저장된다.
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const randHex = (n = 16) => hex(crypto.getRandomValues(new Uint8Array(n)).buffer);
// 앱 버전(화면 하단/헤더 표시 및 업데이트 확인용). 기능이 바뀌면 index.html의 APP_VERSION과 함께 올린다.
const APP_VERSION = '1.2.1';
const APP_BUILD = 'cloudflare-2026-12-28b';
const RELEASE_REPO = 'mycute81/VacationManager';
// 한국 시간(KST) 기준 오늘 날짜 YYYY-MM-DD
const kstToday = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
const addDays = (ymd, n) => {
  const d = new Date(String(ymd) + 'T00:00:00Z');
  if (isNaN(d)) return '';
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const isYmd = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const parseArr = raw => { try { const a = JSON.parse(raw || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; } };

async function hashPw(salt, pw) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode(salt), iterations: 100000, hash: 'SHA-256' }, key, 256);
  return hex(bits);
}
async function sha256(s) { return hex(await crypto.subtle.digest('SHA-256', enc.encode(s))); }
const json = (obj, status = 200) => new Response(JSON.stringify(obj),
  { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
const err = (msg, status = 400) => json({ error: msg }, status);

async function settings(db) {
  const { results } = await db.prepare('SELECT key,value FROM settings').all();
  return Object.fromEntries(results.map(r => [r.key, r.value]));
}
async function setSetting(db, key, value) {
  await db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=?')
    .bind(key, value, value).run();
}
async function newSession(db, user, role) {
  const token = randHex(32);
  const expires = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  await db.prepare('INSERT INTO sessions(token_hash,user,role,expires) VALUES(?,?,?,?)')
    .bind(await sha256(token), user, role, expires).run();
  return token;
}
async function auth(req, db, role) {
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) throw new Error('로그인이 필요합니다.');
  const s = await db.prepare('SELECT * FROM sessions WHERE token_hash=?').bind(await sha256(token)).first();
  if (!s || new Date(s.expires) < new Date()) throw new Error('로그인이 만료됐습니다. 다시 로그인해 주세요.');
  if (role && s.role !== role) throw new Error('권한이 없습니다.');
  return s;
}

// ---------- 인쇄·첨부 문서(/api/notice, /api/pdf, /api/attachment) 전용 세션 ----------
// 브라우저 주소창·새 탭·window.open 으로 여는 GET 요청은 Authorization 헤더를 싣지 못한다.
// 그래서 로그인 때 HttpOnly; Secure; SameSite=Lax 쿠키(vm_token)를 심고, 이 세 문서 경로의 GET에서만 쿠키를 세션으로 인정한다.
// 상태를 바꾸는 POST API는 쿠키를 보지 않으므로(Authorization 헤더만) CSRF에 쓰일 수 없다.
const SESSION_COOKIE = 'vm_token';
const SESSION_MAX_AGE = 30 * 24 * 3600; // newSession 만료(30일)와 같은 기간
const bearerToken = req => (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
function cookieValue(req, name) {
  for (const part of (req.headers.get('Cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    const v = part.slice(i + 1).trim();
    try { return decodeURIComponent(v); } catch (e) { return v; }
  }
  return '';
}
const sessionCookieHeader = token => `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${SESSION_MAX_AGE}; HttpOnly; Secure; SameSite=Lax`;
const clearSessionCookieHeader = () => `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
function withSessionCookie(res, cookie) {
  const h = new Headers(res.headers); h.append('Set-Cookie', cookie);
  return new Response(res.body, { status: res.status, headers: h });
}
async function sessionByToken(db, token) {
  if (!token) return null;
  const s = await db.prepare('SELECT * FROM sessions WHERE token_hash=?').bind(await sha256(token)).first();
  if (!s || new Date(s.expires) < new Date()) return null;
  return s;
}
// Authorization: Bearer 우선, 없으면(HttpOnly 쿠키를 JS가 못 읽으므로 항상 그렇다) vm_token 쿠키.
async function docSession(req, db) { return sessionByToken(db, bearerToken(req) || cookieValue(req, SESSION_COOKIE)); }
// 관리자(지정 관리자 포함)는 모든 문서, 그 밖에는 문서 주인(로그인 아이디가 문서의 user와 같음)만.
const canViewDoc = (s, owner) => s.role === 'admin' || (!!owner && String(owner) === String(s.user));

// 회사명 풀네임 매핑: 엑셀 짧은 표기 -> 신청서에 표시할 풀네임
// 강동비엠씨는 (주) 붙은 표기와 안 붙은 표기를 목록대로 구분해 유지
function fullCompany(v) {
  const raw = String(v || '').trim();
  const k = raw.replace(/\s+/g, '').replace(/㈜/g, '(주)');
  const map = {
    '(주)우진': '(주)우진디엠씨', '우진': '(주)우진디엠씨',
    '(주)우진디엠씨': '(주)우진디엠씨', '우진디엠씨': '(주)우진디엠씨',
    '(주)우진경기': '(주)우진디엠씨 경기지점', '우진경기': '(주)우진디엠씨 경기지점',
    '(주)우진디엠씨경기지점': '(주)우진디엠씨 경기지점', '우진디엠씨경기지점': '(주)우진디엠씨 경기지점',
    '(주)강동': '(주)강동비엠씨', '(주)강동비엠씨': '(주)강동비엠씨',
    '강동': '강동비엠씨', '강동비엠씨': '강동비엠씨',
    '선우': '선우종합관리', '선우종합관리': '선우종합관리',
  };
  return map[k] || raw;
}
const empPublic = e => ({ id: e.id, user: e.user, name: e.name, company: fullCompany(e.company), dept: e.dept,
  pos: e.pos, total: e.total, usedBase: e.used_base, mustChange: !!e.must_change, isAdmin: !!e.is_admin,
  region: e.region || '', building: e.building || '', hireDate: e.hire_date || '',
  promoExempt: e.promo_exempt || '', resignDate: e.resign_date || '', status: e.status || 'active',
  email: e.email || '', phone: e.phone || '', workType: e.work_type || '',
  contractStart: e.contract_start || '', contractEnd: e.contract_end || '', workHours: e.work_hours || '',
  workHoursLabel: e.work_hours_label || '', workDays: e.work_days || '', basePay: Number(e.base_pay) || 0, mealPay: Number(e.meal_pay) || 0,
  otherPay: Number(e.other_pay) || 0, payDay: e.pay_day || '', address: e.address || '',
  birthDate: e.birth_date || '', memo: e.memo || '' });
// 직원 명부 확장 컬럼(안전 마이그레이션: 기존 D1에는 없을 수 있어 하나씩 ALTER TABLE)
const EMP_EXTRA_COLS = [
  ['email', "TEXT DEFAULT ''"], ['phone', "TEXT DEFAULT ''"], ['work_type', "TEXT DEFAULT ''"],
  ['contract_start', "TEXT DEFAULT ''"], ['contract_end', "TEXT DEFAULT ''"], ['work_hours', "TEXT DEFAULT ''"],
  ['work_hours_label', "TEXT DEFAULT ''"],
  ['work_days', "TEXT DEFAULT ''"], ['base_pay', 'REAL DEFAULT 0'], ['meal_pay', 'REAL DEFAULT 0'],
  ['other_pay', 'REAL DEFAULT 0'], ['pay_day', "TEXT DEFAULT ''"], ['address', "TEXT DEFAULT ''"],
  ['birth_date', "TEXT DEFAULT ''"], ['memo', "TEXT DEFAULT ''"],
];
const MAIL_NOT_CONFIGURED_MSG = '이메일 발송 설정(RESEND_API_KEY)이 아직 연결되지 않았습니다';
const reqPublic = r => ({ id: r.id, empId: r.emp_id, user: r.user, name: r.name, company: fullCompany(r.company),
  dept: r.dept, pos: r.pos, kind: r.kind, etc: r.etc, start: r.start, end: r.end, days: r.days,
  reason: r.reason, evidence: r.evidence, status: r.status, rejectReason: r.reject_reason,
  cancelOf: r.cancel_of || '', createdAt: r.created_at, decidedAt: r.decided_at || '', pdfUrl: '/api/pdf/' + r.id,
  attachmentUrl: r.attachment_key ? '/api/attachment/' + r.id : '' });

function calcDays(kind, start, end, manual) {
  if (kind === '반차') return 0.5;
  if (kind === '기타') return Number(manual) || 0;
  let d = new Date(start + 'T00:00:00Z'), last = new Date(end + 'T00:00:00Z'), n = 0;
  while (d <= last) { const w = d.getUTCDay(); if (w !== 0 && w !== 6) n++; d.setUTCDate(d.getUTCDate() + 1); }
  return n;
}
async function balance(db, emp, year) {
  const row = await db.prepare(
    "SELECT COALESCE(SUM(days),0) used, COUNT(*) cnt FROM requests WHERE emp_id=? AND status='승인완료' AND kind<>'휴가취소' AND substr(start,1,4)=?")
    .bind(emp.id, String(year)).first();
  const used = (emp.used_base || 0) + (row.used || 0);
  return { total: emp.total, used, remain: emp.total - used, count: row.cnt };
}

// 직원 아이디 = 한글 이름. 동명이인은 이름1, 이름2… / 초기 비밀번호 1234
const INITIAL_PW = '1234';
const normName = v => String(v || '').replace(/\s+/g, '').trim();
const isNameId = (user, name) => {
  const u = normName(user), n = normName(name);
  return u === n || (u.startsWith(n) && /^\d+$/.test(u.slice(n.length)));
};
function makeNameId(name, taken, forceSuffix) {
  const base = normName(name) || '직원';
  if (!forceSuffix && base !== 'admin' && !taken.has(base)) return base;
  let i = 1;
  while (taken.has(base + i)) i++;
  return base + i;
}

// ---------- 연차촉진 (미사용 연차 사용 촉구 · 사용일 지정 통보) ----------
// 예외 구분: '' 자동, '연차수당지급' | '신규입사자' | '해당없음' → 촉진 대상 제외, '포함' → 자동 제외(신규입사자) 무시하고 대상 포함
const PROMO_EXEMPT = ['연차수당지급', '신규입사자', '해당없음', '포함'];
const isExemptVal = v => !!v && v !== '포함';
// 입사 1년 미만(회계연도 기준: 해당 연도에 입사) → 자동으로 신규입사자 구분
const isNewHireForYear = (hireDate, year) => isYmd(hireDate) && String(hireDate) >= String(year) + '-01-01';
const round2 = n => Math.round((Number(n) || 0) * 100) / 100;

// 직원 명부·신청서에서 촉진 대상(잔여 연차 있는 직원)을 자동으로 모아 promotions 행을 만든다.
// 이미 만든 고지서·직원 서명은 보존하고 바뀐 값만 갱신한다.
async function syncPromotions(db, year) {
  const Y = String(year);
  const { results: emps } = await db.prepare('SELECT * FROM employees WHERE active=1').all();
  const { results: existing } = await db.prepare('SELECT * FROM promotions WHERE year=?').bind(Y).all();
  const { results: usedRows } = await db.prepare(
    "SELECT emp_id, COALESCE(SUM(days),0) used FROM requests WHERE status='승인완료' AND kind<>'휴가취소' AND substr(start,1,4)=? GROUP BY emp_id")
    .bind(Y).all();
  const usedMap = {};
  for (const u of usedRows) usedMap[String(u.emp_id)] = Number(u.used) || 0;
  const byEmp = {};
  for (const r of existing) byEmp[String(r.emp_id)] = r;
  const now = new Date().toISOString();
  const writes = [];
  for (const emp of emps) {
    const total = Number(emp.total) || 0;
    const used = round2((Number(emp.used_base) || 0) + (usedMap[String(emp.id)] || 0));
    const remain = round2(total - used);
    const resigned = (emp.status || 'active') === 'resigned';
    const row = byEmp[String(emp.id)];
    const raw = emp.promo_exempt || '';
    let exempt = raw, exemptAuto = 0;
    if (!raw && !resigned && isNewHireForYear(emp.hire_date, Y)) { exempt = '신규입사자'; exemptAuto = 1; }
    if (!row) {
      // 잔여 연차가 있는 직원, 예외 지정 직원, 신규입사자(자동)만 대상 행을 만든다. 퇴사자는 새로 만들지 않는다.
      if (resigned || (!(remain > 0) && !isExemptVal(exempt))) continue;
      writes.push(db.prepare(`INSERT INTO promotions(id,year,emp_id,user,name,company,dept,pos,region,building,hire_date,total,used,remain,exempt,exempt_auto,emp_status,resign_date,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(crypto.randomUUID(), Y, String(emp.id), emp.user || '', emp.name || '', fullCompany(emp.company),
          emp.dept || '', emp.pos || '', emp.region || '', emp.building || '', emp.hire_date || '',
          total, used, remain, exempt, exemptAuto, emp.status || 'active', emp.resign_date || '', now, now));
      continue;
    }
    const snap = {
      user: emp.user || '', name: emp.name || '', company: fullCompany(emp.company), dept: emp.dept || '', pos: emp.pos || '',
      region: emp.region || '', building: emp.building || '', hire_date: emp.hire_date || '',
      total, used, remain, exempt, exempt_auto: exemptAuto,
      emp_status: emp.status || 'active', resign_date: emp.resign_date || '',
    };
    if (resigned) { snap.total = Number(row.total) || 0; snap.used = Number(row.used) || 0; snap.remain = Number(row.remain) || 0; }
    let changed = false;
    for (const k of Object.keys(snap)) if (String(row[k] ?? '') !== String(snap[k] ?? '')) { changed = true; break; }
    if (changed) writes.push(db.prepare(`UPDATE promotions SET user=?,name=?,company=?,dept=?,pos=?,region=?,building=?,hire_date=?,total=?,used=?,remain=?,exempt=?,exempt_auto=?,emp_status=?,resign_date=?,updated_at=? WHERE id=?`)
      .bind(snap.user, snap.name, snap.company, snap.dept, snap.pos, snap.region, snap.building, snap.hire_date, snap.total, snap.used, snap.remain, snap.exempt, snap.exempt_auto, snap.emp_status, snap.resign_date, now, row.id));
  }
  if (writes.length) {
    if (typeof db.batch === 'function') await db.batch(writes);
    else for (const w of writes) await w.run();
  }
}

function promoPublic(r, today) {
  const planDates = parseArr(r.plan_dates).map(d => ({ date: String(d.date || d.start || ''), days: Number(d.days) || 1 })).filter(d => d.date);
  const n2Dates = parseArr(r.n2_dates).map(d => ({ date: String(d.date || ''), days: Number(d.days) || 1 })).filter(d => d.date);
  const planDays = round2(planDates.reduce((s, d) => s + d.days, 0));
  const n2Days = round2(n2Dates.reduce((s, d) => s + d.days, 0));
  const remain = Number(r.remain) || 0;
  const exempt = r.exempt || '';
  const exempted = isExemptVal(exempt);
  const resigned = (r.emp_status || 'active') === 'resigned';
  const n1Saved = !!r.n1_saved_at, planDone = !!r.plan_submitted_at, n2Saved = !!r.n2_saved_at, ackDone = !!r.ack_submitted_at;
  const n1Status = exempted || resigned ? '-' : !n1Saved ? '미통보' : planDone ? '확인완료' : (r.n1_deadline && today > r.n1_deadline ? '기한경과' : '통보완료');
  // 2차 대상: 1차 미응답이거나, 제출한 예정일로도 잔여 연차가 남는 직원 (2차 수신 확인까지 끝나면 대상 아님)
  const secondTarget = !resigned && !exempted && remain > 0 && planDays < remain && !ackDone;
  const secondReason = secondTarget ? (n2Saved ? '2차 통보·확인 대기' : (!planDone ? '1차 미응답' : `예정일 ${planDays}일 / 잔여 ${remain}일`)) : '';
  const n2Status = exempted || resigned ? '-' : ackDone ? '확인완료' : n2Saved ? '통보완료' : (secondTarget ? '2차 대상' : '해당없음');
  let listStatus;
  if (resigned) listStatus = '퇴사';
  else if (exempted) listStatus = '예외(' + exempt + ')';
  else if (n2Saved) listStatus = ackDone ? '2차 확인완료' : '2차 통보·확인대기';
  else if (n1Saved) listStatus = planDone ? '1차 확인완료' : '1차 통보·확인대기';
  else listStatus = '미통보';
  return {
    id: r.id, year: r.year, empId: r.emp_id, user: r.user, name: r.name, company: r.company, dept: r.dept, pos: r.pos,
    region: r.region || '', building: r.building || '', hireDate: r.hire_date || '',
    total: Number(r.total) || 0, used: Number(r.used) || 0, remain,
    exempt, exemptAuto: !!Number(r.exempt_auto), exemptNote: r.exempt_note || '',
    resigned, empStatus: r.emp_status || 'active', resignDate: r.resign_date || '',
    n1Date: r.n1_date || '', n1Deadline: r.n1_deadline || '', n1Note: r.n1_note || '', n1SavedAt: r.n1_saved_at || '',
    planDates, planDays, planNote: r.plan_note || '', planName: r.plan_name || '', planSign: r.plan_sign || '',
    planSignImg: r.plan_sign_img || '', planSubmittedAt: r.plan_submitted_at || '',
    n2Date: r.n2_date || '', n2Dates, n2Days, n2Note: r.n2_note || '', n2SavedAt: r.n2_saved_at || '',
    ackName: r.ack_name || '', ackSign: r.ack_sign || '', ackSignImg: r.ack_sign_img || '', ackSubmittedAt: r.ack_submitted_at || '',
    n1Status, n2Status, secondTarget, secondReason, listStatus,
    notice1Url: r.n1_saved_at ? '/api/notice/' + r.id + '?stage=1' : '',
    notice2Url: r.n2_saved_at ? '/api/notice/' + r.id + '?stage=2' : '',
  };
}

// 법정 기한 안내 배지 (회계연도 1.1~12.31 기준)
// 근로기준법 제61조①1호: 사용기간이 끝나기 6개월 전을 기준으로 10일 이내 서면 촉구(7.1~7.10)
// 근로기준법 제61조①2호: 사용기간이 끝나기 2개월 전까지 사용시기 지정 통보(10.31까지)
function promoDeadlines(year, today) {
  const y = Number(year);
  const expiry = `${y}-12-31`, firstFrom = `${y}-07-01`, firstTo = `${y}-07-10`, secondBy = `${y}-10-31`;
  const ms = Date.parse(expiry + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z');
  const dLeft = Math.round(ms / 86400000);
  let phase, phaseText;
  if (today > expiry) { phase = 'expired'; phaseText = `${y}년 연차 사용기간이 종료되었습니다`; }
  else if (today < firstFrom) { phase = 'before1'; phaseText = `1차 촉구 기간 전 (${y}. 7. 1~7. 10 예정)`; }
  else if (today <= firstTo) { phase = 'first'; phaseText = '1차 사용시기 지정 요청 기간 (7. 1~7. 10)'; }
  else if (today <= secondBy) { phase = 'between'; phaseText = `1차 회신·2차 지정 통보 기간 (2차 통보 마감 ${secondBy}까지)`; }
  else { phase = 'late'; phaseText = '2차 사용지정 통보 기한 경과 — 연차 소멸 임박'; }
  return { year: y, today, expiry, firstFrom, firstTo, secondBy, dLeft, phase, phaseText };
}

async function promoDataFor(db, year, todayArg) {
  const today = todayArg || kstToday();
  const Y = String(year || today.slice(0, 4));
  await syncPromotions(db, Y);
  const { results: rows } = await db.prepare('SELECT * FROM promotions WHERE year=?').bind(Y).all();
  const list = rows.map(r => promoPublic(r, today));
  const by = (a, b) => String(a || '').localeCompare(String(b || ''), 'ko', { numeric: true });
  list.sort((a, b) => by(a.region, b.region) || by(a.building, b.building) || by(a.name, b.name));
  const summary = {
    rows: list.length,
    target: list.filter(p => !p.resigned && !isExemptVal(p.exempt) && p.remain > 0).length,
    exempt: list.filter(p => !p.resigned && isExemptVal(p.exempt)).length,
    resigned: list.filter(p => p.resigned).length,
    n1Saved: list.filter(p => !p.resigned && !isExemptVal(p.exempt) && p.n1SavedAt).length,
    n1Done: list.filter(p => p.planSubmittedAt).length,
    secondTarget: list.filter(p => p.secondTarget && !p.n2SavedAt).length,
    n2Saved: list.filter(p => !p.resigned && !isExemptVal(p.exempt) && p.n2SavedAt).length,
    n2Done: list.filter(p => p.ackSubmittedAt).length,
  };
  const regions = [...new Set(list.map(p => p.region).filter(Boolean))].sort(by);
  const buildings = [...new Set(list.map(p => p.building).filter(Boolean))].sort(by);
  const cy = Number(today.slice(0, 4));
  const years = [String(cy + 1), String(cy), String(cy - 1), String(cy - 2), Y];
  const uniqYears = [...new Set(years)].sort().reverse();
  return { ok: true, year: Y, today, deadlines: promoDeadlines(Y, today), promotions: list, summary, regions, buildings, years: uniqYears };
}

// 직원이 제출한 사용 예정일 검증: [{date:'YYYY-MM-DD', days:0.5|1}]
function normalizePlanDates(raw, year, minDate) {
  const arr = Array.isArray(raw) ? raw : [];
  if (!arr.length) return { error: '사용 예정일을 하나 이상 추가해 주세요.' };
  if (arr.length > 30) return { error: '사용 예정일은 한 번에 30개까지 넣을 수 있습니다.' };
  const out = [], seen = new Set();
  for (const it of arr) {
    const date = String(it && (it.date || it.start) || '').trim();
    if (!isYmd(date) || isNaN(Date.parse(date + 'T00:00:00Z'))) return { error: '날짜 형식이 올바르지 않습니다.' };
    if (date.slice(0, 4) !== String(year)) return { error: `${year}년 안의 날짜만 지정할 수 있습니다.` };
    if (minDate && date < minDate) return { error: `통보일(${minDate}) 이후 날짜만 지정할 수 있습니다.` };
    if (seen.has(date)) return { error: `같은 날짜가 두 번 들어 있습니다: ${date}` };
    seen.add(date);
    const days = it.days === undefined || it.days === '' ? 1 : Number(it.days);
    if (![0.5, 1, 2, 3, 4, 5].includes(days)) return { error: '사용 일수는 반차(0.5) 또는 1일 이상으로 넣어 주세요.' };
    out.push({ date, days });
  }
  out.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  return { dates: out };
}
const SIGN_IMG_RE = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/;
function normalizeSign(p, defaultName, label) {
  const type = p.signType === '확인' ? '확인' : '서명';
  const typed = String(p.signName || '').trim().slice(0, 40);
  if (type === '확인') {
    if (!typed) return { error: '확인하신 분의 이름을 입력해 주세요.' };
    return { sign: { type: '확인', name: typed, img: '' } };
  }
  const img = String(p.signImg || '');
  if (!img) return { error: '서명을 서명란에 그려 주세요. (또는 확인 체크+이름을 선택)' };
  if (img.length > 400000 || !SIGN_IMG_RE.test(img)) return { error: '서명 이미지 형식이 올바르지 않습니다.' };
  return { sign: { type: '서명', name: typed || defaultName || '', img } };
}

// ---------- Firebase 푸쉬 (FCM HTTP v1) ----------
const b64url = (input) => {
  const bytes = typeof input === 'string' ? enc.encode(input) : new Uint8Array(input);
  let s = ''; bytes.forEach(b => s += String.fromCharCode(b));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
async function fcmToken(env) {
  if (!env.FCM_PROJECT_ID || !env.FCM_CLIENT_EMAIL || !env.FCM_PRIVATE_KEY) return null;
  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' +
    b64url(JSON.stringify({ iss: env.FCM_CLIENT_EMAIL,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const pem = env.FCM_PRIVATE_KEY.replace(/\\n/g, '\n')
    .replace(/-----BEGIN PRIVATE KEY-----/, '').replace(/-----END PRIVATE KEY-----/, '').replace(/\s/g, '');
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(unsigned));
  const jwt = unsigned + '.' + b64url(sig);
  const resp = await fetch('https://oauth2.googleapis.com/token', { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=' + jwt });
  const data = await resp.json();
  return data.access_token || null;
}

// ---------- 웹 푸쉬 (VAPID, Firebase 없이 브라우저로 직접 발송) ----------
const b64urlToBytes = (str) => {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - str.length % 4) % 4);
  return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
};
const bytesToB64url = (bytes) => b64url(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
async function hkdf(ikm, salt, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info }, key, len * 8));
}
async function getVapid(db) {
  const set = await settings(db);
  if (set.vapidPriv && set.vapidPub) return { priv: JSON.parse(set.vapidPriv), pub: set.vapidPub };
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const priv = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const pub = bytesToB64url(pubRaw);
  await setSetting(db, 'vapidPriv', JSON.stringify(priv));
  await setSetting(db, 'vapidPub', pub);
  return { priv, pub };
}
async function vapidJwt(vapid, endpoint) {
  const aud = new URL(endpoint).origin;
  const unsigned = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' })) + '.' +
    b64url(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600,
      sub: 'mailto:admin@vacation-manager.invalid' }));
  const key = await crypto.subtle.importKey('jwk', vapid.priv,
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(unsigned));
  return unsigned + '.' + bytesToB64url(new Uint8Array(sig));
}
async function encryptWebPush(sub, payload) {
  const uaPub = b64urlToBytes(sub.keys.p256dh);
  const auth = b64urlToBytes(sub.keys.auth);
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'ECDH', public: uaKey }, pair.privateKey, 256));
  const keyInfo = new Uint8Array([...enc.encode('WebPush: info\0'), ...uaPub, ...asPub]);
  const ikm = await hkdf(shared, auth, keyInfo, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(ikm, salt, enc.encode('Content-Encoding: nonce\0'), 12);
  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const plain = new Uint8Array([...enc.encode(payload), 2]); // 마지막 레코드 구분자
  const cipher = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, plain));
  const header = new Uint8Array(16 + 4 + 1 + 65);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = 65;
  header.set(asPub, 21);
  return new Uint8Array([...header, ...cipher]);
}
async function sendWebPush(db, sub, title, body) {
  const vapid = await getVapid(db);
  const payload = JSON.stringify({ title, body, url: '/' });
  const resp = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      TTL: '86400', Urgency: 'high',
      'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
      Authorization: `vapid t=${await vapidJwt(vapid, sub.endpoint)}, k=${vapid.pub}`,
    },
    body: await encryptWebPush(sub, payload),
  });
  return resp;
}

async function sendPush(env, db, title, body) {
  const { results: devices } = await db.prepare('SELECT token, sub FROM devices').all();
  if (!devices.length) return 0;
  let sent = 0;
  // 웹 푸쉬 기기 (브라우저 등록) — Firebase 없이 바로 발송
  for (const d of devices.filter(x => x.sub)) {
    try {
      const resp = await sendWebPush(db, JSON.parse(d.sub), title, body);
      if (resp.ok || resp.status === 201) sent++;
      else if (resp.status === 404 || resp.status === 410)
        await db.prepare('DELETE FROM devices WHERE token=?').bind(d.token).run();
    } catch (e) { /* 한 기기 실패해도 나머지는 계속 */ }
  }
  const fcmDevices = devices.filter(x => !x.sub);
  if (!fcmDevices.length) return sent;
  const access = await fcmToken(env).catch(() => null);
  if (!access) return sent;
  for (const d of fcmDevices) {
    const resp = await fetch(`https://fcm.googleapis.com/v1/projects/${env.FCM_PROJECT_ID}/messages:send`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { token: d.token,
        notification: { title, body },
        android: { priority: 'high', notification: { channel_id: 'vacation' } },
        webpush: { notification: { title, body } } } }) });
    if (resp.ok) sent++;
    else if (resp.status === 404) await db.prepare('DELETE FROM devices WHERE token=?').bind(d.token).run();
  }
  return sent;
}
const pushConfigured = env => true; // 웹 푸쉬는 항상 가능, FCM은 설정 시 추가

// ---------- 신청서 양식 (인쇄/PDF 저장용) ----------
const escHtml = s => String(s ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function formHtml(r, set, bal) {
  // 사용자가 준 원본 연차계 양식(upload.pdf) 그대로 재현.
  // 바꾼 것은 지시받은 것만: 팀장 결재란 제거(담당 1칸), 관리번호 좌상단, 하단 여백 축소.
  const d = new Date(r.created_at || Date.now());
  const mgmtNo = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') +
    String(d.getDate()).padStart(2, '0') + '-' + String(r.id || '').slice(0, 8).toUpperCase();
  const cancel = r.kind === '휴가취소';
  const title = cancel ? '휴가취소신청서' : '연차계';
  const ap1 = (r.status === '담당승인' || r.status === '승인완료') ? '승인'
    : r.status === '반려' ? '반려' : '';
  const fmt = v => { const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[1]}년 ${Number(m[2])}월 ${Number(m[3])}일` : escHtml(v); };
  const chk = k => (r.kind === k ? '☑' : '□');
  const etcText = r.kind === '기타'
    ? escHtml(r.etc || '') + (r.days ? ` ${escHtml(r.days)}일` : '') : '';
  const company = fullCompany(r.company || set.company || '');
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>
*{box-sizing:border-box}
body{font-family:"Gulim","굴림","Noto Sans KR","NanumGothic","Malgun Gothic","Apple SD Gothic Neo","Noto Sans CJK KR",sans-serif;color:#111;margin:0;background:#eef2f5}
.toolbar{max-width:210mm;margin:14px auto 0;padding:0 14px}
.toolbar button{padding:12px 22px;font-size:16px;font-weight:700;cursor:pointer;border-radius:10px;border:1px solid #0369a1;background:#0369a1;color:#fff;min-height:48px}
.sheet{background:#fff;width:210mm;max-width:calc(100% - 20px);min-height:297mm;margin:14px auto 24px;
  padding:12mm 18mm 10mm;display:flex;flex-direction:column;box-shadow:0 2px 14px rgba(0,0,0,.14)}
.mgmt{align-self:flex-start;font-size:12px;color:#333;margin-bottom:4mm}
/* 제목은 결재란과 무관하게 시트 정가운데, 담당 결재란은 오른쪽 위 제자리(절대 배치). letter-spacing이 끝 글자 뒤에도 붙어 왼쪽으로 치우쳐 보이지 않도록 같은 값의 text-indent로 보정한다. */
.head{position:relative;display:flex;align-items:flex-end;justify-content:center;min-height:23.7mm;margin-bottom:7mm}
h1{font-size:30px;letter-spacing:14px;text-indent:14px;margin:0;font-weight:800;white-space:nowrap;text-align:center}
h1.cancel{font-size:25px;letter-spacing:4px;text-indent:4px}
table{width:100%;border-collapse:collapse;table-layout:fixed}
th,td{border:1px solid #222;padding:2.6mm 3mm;font-size:14.5px;line-height:1.45;font-weight:400}
th{background:#e9ebf7;text-align:center}
td{text-align:center;word-break:break-all}
.approve{position:absolute;right:0;bottom:0;width:24mm}
.approve th{background:#f2f2f2;padding:1.6mm 0;font-size:13px;letter-spacing:6px;text-indent:6px}
.approve td{height:15mm;font-size:16px;font-weight:700}
.who th{width:30mm;letter-spacing:10px;text-indent:10px}
.who th.pos{width:30mm}
.intro{text-align:center;font-size:14.5px;margin:7mm 0 6mm}
.below{text-align:center;font-size:14.5px;letter-spacing:10px;text-indent:10px;margin:0 0 6mm}
.main{flex:1;display:flex}
.main table{height:100%}
.main th{width:30mm;letter-spacing:10px;text-indent:10px;vertical-align:middle}
.main th.no-sp{letter-spacing:0;text-indent:0}
.main tr.kind td{letter-spacing:1px}
.main tr.reason td{height:62mm;vertical-align:middle;white-space:pre-wrap}
.main tr.period td{letter-spacing:2px}
.main tr.evidence td{height:16mm;vertical-align:middle}
.foot{margin-top:9mm;text-align:center}
.foot .date{font-size:15px;margin:0 0 12mm}
.foot .name{font-size:15px;text-align:right;margin:0 0 8mm;letter-spacing:4px}
.foot .name u{text-decoration:none;border-bottom:1px solid #222;padding:0 8mm 1mm;letter-spacing:2px}
.foot .company{font-size:28px;font-weight:800;margin:0;letter-spacing:3px}
@page{size:A4;margin:0}
@media print{
  body{background:#fff}.toolbar{display:none}
  .sheet{width:210mm;height:296mm;overflow:hidden;min-height:0;max-width:none;margin:0;box-shadow:none;
    padding:12mm 18mm 10mm;page-break-after:avoid}
}
@media(max-width:700px){
  .sheet{min-height:0;padding:18px 14px 22px}
  h1{font-size:24px;letter-spacing:8px;text-indent:8px}h1.cancel{font-size:19px;letter-spacing:2px;text-indent:2px}
  .approve{width:20mm}
  th,td{padding:10px 6px;font-size:13.5px}.who th,.main th{width:82px;letter-spacing:4px;text-indent:4px}
  .main tr.reason td{height:120px}
}
/* 아주 좁은 화면(320px대): 제목이 오른쪽 결재란과 겹치지 않게 글자를 줄인다 */
@media(max-width:340px){
  h1{font-size:19px;letter-spacing:5px;text-indent:5px}h1.cancel{font-size:15px;letter-spacing:1px;text-indent:1px}
  .approve{width:18mm}
}
</style></head><body>
<div class="toolbar"><button onclick="window.print()">인쇄 / PDF로 저장</button></div>
<div class="sheet">
<div class="mgmt">관리번호&nbsp; ${escHtml(mgmtNo)}</div>
<div class="head">
<h1${cancel ? ' class="cancel"' : ''}>${cancel ? '휴가취소신청서' : '연 차 계'}</h1>
<table class="approve"><tr><th>담당</th></tr><tr><td>${ap1}</td></tr></table>
</div>
<table class="who">
<tr><th>소속</th><td>${escHtml(r.dept)}</td><th class="pos">직위</th><td>${escHtml(r.pos)}</td></tr>
<tr><th>성명</th><td colspan="3">${escHtml(r.name)}</td></tr>
</table>
<p class="intro">상기 본인은 아래와 같은 사유로 인하여 ${cancel ? '휴가취소를 신청' : '연차계를 제출'}하오니 재가하여 주시기 바랍니다.</p>
<p class="below">- 아 래 -</p>
<div class="main"><table>
<tr class="kind"><th>구분</th><td>${chk('반차')} 반차(0.5일)&emsp;${chk('연차')} 연차(1일)&emsp;${chk('기타')} 기타 ( ${etcText} )</td></tr>
<tr class="reason"><th>사유</th><td>${escHtml(r.reason)}</td></tr>
<tr class="period"><th>기간</th><td>${fmt(r.start)} ~ ${fmt(r.end)}</td></tr>
<tr class="evidence"><th class="no-sp">증빙서류</th><td>${escHtml(r.evidence)}</td></tr>
</table></div>
<div class="foot">
<p class="date">${d.getFullYear()}년&emsp;${d.getMonth() + 1}월&emsp;${d.getDate()}일</p>
<p class="name">성 명 : <u>${escHtml(r.name)}</u>(인)</p>
<p class="company">${escHtml(company)}</p>
</div>
</div></body></html>`;
}
// ---------- 내장 경량 QR 코드 생성 (외부 API 없이 SVG, byte 모드 · 오류정정 M · 버련 1~10) ----------
const QR_ECC_PER_BLOCK_M = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const QR_NUM_BLOCKS_M = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
function qrRawModules(ver) {
  let result = (16 * ver + 128) * ver + 64;
  if (ver >= 2) { const numAlign = Math.floor(ver / 7) + 2; result -= (25 * numAlign - 10) * numAlign - 55; }
  if (ver >= 7) result -= 36;
  return result;
}
function qrGfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11D);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xFF;
}
function qrRsDivisor(degree) {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = qrGfMul(result[j], root);
      if (j + 1 < degree) result[j] ^= result[j + 1];
    }
    root = qrGfMul(root, 0x02);
  }
  return result;
}
function qrRsRemainder(data, divisor) {
  const result = new Uint8Array(divisor.length);
  for (const b of data) {
    const factor = b ^ result[0];
    result.copyWithin(0, 1);
    result[result.length - 1] = 0;
    for (let i = 0; i < divisor.length; i++) result[i] ^= qrGfMul(divisor[i], factor);
  }
  return result;
}
function qrPenalty(modules, size) {
  let score = 0;
  // 규칙1: 가로·세로 5칸 이상 같은 색
  for (let y = 0; y < size; y++) {
    let run = 1;
    for (let x = 1; x <= size; x++) {
      if (x < size && modules[y][x] === modules[y][x - 1]) run++;
      else { if (run >= 5) score += 3 + (run - 5); run = 1; }
    }
  }
  for (let x = 0; x < size; x++) {
    let run = 1;
    for (let y = 1; y <= size; y++) {
      if (y < size && modules[y][x] === modules[y - 1][x]) run++;
      else { if (run >= 5) score += 3 + (run - 5); run = 1; }
    }
  }
  // 규칙2: 2x2 같은 색 블록
  for (let y = 0; y < size - 1; y++) for (let x = 0; x < size - 1; x++) {
    const c = modules[y][x];
    if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) score += 3;
  }
  // 규칙3: 파인더 유사 패턴(1:1:3:1:1 + 흰 4칸)
  const pat1 = [true, false, true, true, true, false, true, false, false, false, false];
  const pat2 = [false, false, false, false, true, false, true, true, true, false, true];
  for (let y = 0; y < size; y++) for (let x = 0; x <= size - 11; x++) {
    let m1 = true, m2 = true;
    for (let k = 0; k < 11; k++) { if (modules[y][x + k] !== pat1[k]) m1 = false; if (modules[y][x + k] !== pat2[k]) m2 = false; }
    if (m1) score += 40; if (m2) score += 40;
  }
  for (let x = 0; x < size; x++) for (let y = 0; y <= size - 11; y++) {
    let m1 = true, m2 = true;
    for (let k = 0; k < 11; k++) { if (modules[y + k][x] !== pat1[k]) m1 = false; if (modules[y + k][x] !== pat2[k]) m2 = false; }
    if (m1) score += 40; if (m2) score += 40;
  }
  // 규칙4: 어두운 칸 비율
  let dark = 0;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (modules[y][x]) dark++;
  const total = size * size;
  score += Math.floor(Math.abs(dark * 20 - total * 10) / total) * 10;
  return score;
}
function qrEncode(text) {
  const bytes = enc.encode(String(text));
  let ver = 0, dataCap = 0;
  for (let v = 1; v <= 10; v++) {
    const rawCap = Math.floor(qrRawModules(v) / 8) - QR_ECC_PER_BLOCK_M[v - 1] * QR_NUM_BLOCKS_M[v - 1];
    const countBits = v <= 9 ? 8 : 16;
    if (4 + countBits + bytes.length * 8 <= rawCap * 8) { ver = v; dataCap = rawCap; break; }
  }
  if (!ver) return null;
  // 비트 스트림 (byte 모드)
  const bits = [];
  const pushBits = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  pushBits(0x4, 4);
  pushBits(bytes.length, ver <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  pushBits(0, Math.min(4, dataCap * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) { let b = 0; for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j]; data.push(b); }
  for (let pad = 0xEC; data.length < dataCap; pad ^= 0xEC ^ 0x11) data.push(pad);
  // 오류정정 부호 + 블록 인터리병
  const rawCodewords = Math.floor(qrRawModules(ver) / 8);
  const numBlocks = QR_NUM_BLOCKS_M[ver - 1];
  const blockEccLen = QR_ECC_PER_BLOCK_M[ver - 1];
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
  const shortBlockLen = Math.floor(rawCodewords / numBlocks);
  const divisor = qrRsDivisor(blockEccLen);
  const blocks = [];
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const dat = data.slice(k, k + shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1));
    k += dat.length;
    const ecc = qrRsRemainder(dat, divisor);
    if (i < numShortBlocks) dat.push(0);
    blocks.push(dat.concat(Array.from(ecc)));
  }
  const codewords = [];
  for (let i = 0; i < blocks[0].length; i++) {
    for (let j = 0; j < numBlocks; j++) {
      if (i !== shortBlockLen - blockEccLen || j >= numShortBlocks) codewords.push(blocks[j][i]);
    }
  }
  // 모듈 배치
  const size = ver * 4 + 17;
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  const isFn = Array.from({ length: size }, () => new Array(size).fill(false));
  const setFn = (x, y, dark) => { if (x >= 0 && x < size && y >= 0 && y < size) { modules[y][x] = dark; isFn[y][x] = true; } };
  // 타이밍 패턴을 먼저 그리고, 파인더 패턴으로 덮어쓴다 (파인더 열·행을 타이밍이 덮지 않도록)
  for (let i = 0; i < size; i++) { setFn(6, i, i % 2 === 0); setFn(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      setFn(cx + dx, cy + dy, d !== 2 && d !== 4);
    }
  }
  if (ver >= 2) {
    const numAlign = Math.floor(ver / 7) + 2;
    const step = Math.ceil((ver * 4 + 4) / (numAlign * 2 - 2)) * 2;
    const align = [6];
    for (let pos = size - 7; align.length < numAlign; pos -= step) align.unshift(pos);
    for (const ay of align) for (const ax of align) {
      if ((ax === 6 && ay === 6) || (ax === 6 && ay === size - 7) || (ax === size - 7 && ay === 6)) continue;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++)
        setFn(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
  const drawFormat = mask => {
    const fdata = mask; // ECC M 의 2비트(00) + 마스크
    let rem = fdata;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const fbits = ((fdata << 10) | rem) ^ 0x5412;
    for (let i = 0; i <= 5; i++) setFn(8, i, ((fbits >>> i) & 1) !== 0);
    setFn(8, 7, ((fbits >>> 6) & 1) !== 0); setFn(8, 8, ((fbits >>> 7) & 1) !== 0); setFn(7, 8, ((fbits >>> 8) & 1) !== 0);
    for (let i = 9; i < 15; i++) setFn(14 - i, 8, ((fbits >>> i) & 1) !== 0);
    for (let i = 0; i < 8; i++) setFn(size - 1 - i, 8, ((fbits >>> i) & 1) !== 0);
    for (let i = 8; i < 15; i++) setFn(8, size - 15 + i, ((fbits >>> i) & 1) !== 0);
    setFn(8, size - 8, true);
  };
  drawFormat(0);
  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
    const vbits = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((vbits >>> i) & 1) !== 0;
      const a = size - 11 + i % 3, b = Math.floor(i / 3);
      setFn(a, b, dark); setFn(b, a, dark);
    }
  }
  let bitIdx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFn[y][x]) {
          let dark = false;
          if (bitIdx < codewords.length * 8) dark = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) !== 0;
          modules[y][x] = dark; bitIdx++;
        }
      }
    }
  }
  const maskFn = (mask, x, y) => {
    switch (mask) {
      case 0: return (x + y) % 2 === 0;
      case 1: return y % 2 === 0;
      case 2: return x % 3 === 0;
      case 3: return (x + y) % 3 === 0;
      case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
      case 5: return (x * y) % 2 + (x * y) % 3 === 0;
      case 6: return ((x * y) % 2 + (x * y) % 3) % 2 === 0;
      default: return ((x + y) % 2 + (x * y) % 3) % 2 === 0;
    }
  };
  const applyMask = mask => {
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++)
      if (!isFn[y][x] && maskFn(mask, x, y)) modules[y][x] = !modules[y][x];
  };
  let bestMask = 0, bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    applyMask(m); drawFormat(m);
    const sc = qrPenalty(modules, size);
    if (sc < bestScore) { bestScore = sc; bestMask = m; }
    applyMask(m);
  }
  applyMask(bestMask); drawFormat(bestMask);
  return { ver, size, modules };
}
// 모듈 행렬을 인라인 SVG 문자열로 (검은 칸을 가로 맨션으로)
function qrSvg(text) {
  let q = null;
  try { q = qrEncode(text); } catch (e) { q = null; }
  if (!q) return '';
  const n = q.size, margin = 4, tot = n + margin * 2;
  let d = '';
  for (let y = 0; y < n; y++) {
    let x = 0;
    while (x < n) {
      if (!q.modules[y][x]) { x++; continue; }
      let x2 = x; while (x2 < n && q.modules[y][x2]) x2++;
      d += `M${x + margin} ${y + margin}h${x2 - x}v1h-${Math.abs(x2 - x)}z`;
      x = x2;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${tot} ${tot}" shape-rendering="crispEdges" role="img" aria-label="접속 QR 코드"><rect width="${tot}" height="${tot}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

// ---------- 연차촉진 고지서 양식 (인쇄/PDF 저장용, A4 1장) ----------
const NOTICE_CSS = `
*{box-sizing:border-box}
html,body{-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{font-family:"Gulim","굴림","Noto Sans KR","NanumGothic","Malgun Gothic","Apple SD Gothic Neo","Noto Sans CJK KR",sans-serif;color:#111;margin:0;background:#eef2f5}
.toolbar{max-width:210mm;margin:14px auto 0;padding:0 14px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.toolbar button{padding:12px 22px;font-size:16px;font-weight:700;cursor:pointer;border-radius:10px;border:1px solid #0369a1;background:#0369a1;color:#fff;min-height:48px}
.toolbar .hint{font-size:12.5px;color:#475569}
.sheet{background:#fff;width:210mm;max-width:calc(100% - 20px);min-height:297mm;margin:14px auto 24px;
  padding:9mm 15mm 7mm;display:flex;flex-direction:column;box-shadow:0 2px 14px rgba(0,0,0,.14);font-size:12.5px;line-height:1.52;color:#111}
.docno{display:flex;justify-content:space-between;gap:10px;font-size:10px;color:#333;margin-bottom:1.8mm;flex-wrap:wrap}
h1{font-size:24px;letter-spacing:1px;text-align:center;margin:0 0 0.8mm;font-weight:800}
.law{text-align:center;font-size:11.5px;margin:0 0 2.2mm;color:#222}
.muted{color:#555;font-weight:400}
table{width:100%;border-collapse:collapse;table-layout:fixed}
th,td{border:1px solid #222;padding:1.25mm 2mm;font-size:12px;line-height:1.38;font-weight:400;word-break:keep-all;overflow-wrap:anywhere}
th{background:#eef1f7;font-weight:700;text-align:center}
td.c{text-align:center}
h2{font-size:14px;margin:2.1mm 0 1mm;font-weight:800}
p{margin:0 0 1.25mm;text-align:justify;word-break:keep-all}
.who th{width:20mm;letter-spacing:4px;text-indent:4px}
.stat th{text-align:center}
.stat td{text-align:center;height:6.8mm;font-size:13px}
.stat.two th{width:42mm;height:6.4mm}.stat.two td{width:auto;height:6.4mm;font-size:12.5px}
.designated td.pick{text-align:left;padding-left:3.5mm}
.plan td,.plan th{height:5.6mm}
.plan tr.sum th,.plan tr.sum td{background:#f5f7fb}
.note{border:1px solid #555;background:#fafafa;padding:1.4mm 2.4mm;margin:1.4mm 0;white-space:pre-wrap;font-size:12px;word-break:break-word}
.spacer{flex:1;min-height:1.5mm}
.foot{text-align:center;margin:1.8mm 0 1.5mm}
.foot .date{font-size:13px;margin-bottom:1.2mm}
.foot .company{font-size:16px;font-weight:800;letter-spacing:1px}
.ack{border-top:1px dashed #888;padding-top:1.6mm;font-size:11.5px}
.ack-t{font-weight:700;margin-bottom:1.2mm}
.ack-row{display:flex;align-items:center;gap:2.2mm;flex-wrap:wrap}
.signbox{display:inline-flex;align-items:center;justify-content:center;border:1px solid #222;border-radius:2px;min-width:46mm;height:11mm;padding:0.8mm 2mm;background:#fff}
.signbox img{max-height:9.5mm;max-width:44mm}
.qrbox{display:flex;gap:3mm;align-items:center;border:1.5px solid #111;border-radius:1.6mm;padding:1.8mm 2.6mm;margin-top:1.8mm;background:#fff;page-break-inside:avoid}
.qrcol{flex:0 0 auto;width:25mm;text-align:center}
.qrcol .qr{width:25mm;height:25mm;border:1px solid #111;padding:0.8mm;background:#fff;margin:0 auto}
.qrcol .qr svg{width:100%;height:100%;display:block}
.qrcol .qrurl{font-size:6.8px;color:#333;margin-top:0.5mm;word-break:break-all;line-height:1.15}
.qrtxt{flex:1;min-width:0;line-height:1.36}
.qrtitle{font-size:12.5px;font-weight:800;margin-bottom:0.7mm;letter-spacing:-0.2px}
.qrwho{font-size:12.5px;font-weight:700;margin-bottom:0.7mm}
.qrwho b{font-size:14px;background:#fff3bf;border:1px solid #f1d26b;border-radius:1mm;padding:0 1.3mm;margin:0 0.4mm}
.qrwho .hint{font-size:10px;font-weight:400;color:#333}
.qrstep{font-size:11.5px;font-weight:700;margin:0.2mm 0}
.qrstep b{color:#0b4f8a}
@page{size:A4;margin:0}
@media print{
  body{background:#fff}
  .toolbar{display:none}
  /* 한 장에 들어가면 1장으로(아래 여백은 flex spacer로 채움), 내용이 많으면 잘리지 않고 다음 장으로 넘어가게 min-height만 준다 */
  .sheet{width:210mm;min-height:295mm;max-width:none;margin:0;box-shadow:none;padding:9mm 15mm 7mm;page-break-after:avoid}
}
@media(max-width:700px){
  .sheet{min-height:0;padding:16px 12px 20px;font-size:12.5px}
  h1{font-size:19px;line-height:1.3}h2{font-size:14px}
  th,td{padding:5px 4px;font-size:12px}
  .docno{font-size:10px}
  .signbox{min-width:36mm}
  .qrbox{gap:10px;padding:10px}
  .qrcol{width:88px}.qrcol .qr{width:88px;height:88px}
  .qrtitle{font-size:13px}.qrwho{font-size:12.5px}.qrstep{font-size:12px}
}
`;
function promoNoticeHtml(p, stage, set, origin) {
  const year = String(p.year || kstToday().slice(0, 4));
  // QR 코드에 넣을 접속 주소: 지금 접속 중인 origin(예: https://vacation-manager.<계정>.workers.dev/)을 그대로 사용
  let appUrl = String(origin || '').trim();
  if (!/^https?:\/\//i.test(appUrl)) appUrl = 'https://vacation-manager.workers.dev';
  appUrl = appUrl.replace(/\/+$/, '') + '/';
  const qrSvgHtml = qrSvg(appUrl);
  const total = Number(p.total) || 0, used = Number(p.used) || 0, remain = Number(p.remain) || 0;
  const fnum = n => String(round2(n)).replace(/\.0+$/, '');
  const fmtKr = v => { const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[1]}년 ${Number(m[2])}월 ${Number(m[3])}일` : ''; };
  const fmtDot = v => { const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[1]}. ${Number(m[2])}. ${Number(m[3])}.` : ''; };
  const shortId = String(p.id || '').slice(0, 8).toUpperCase();
  const company = p.company || set.company || '회사';
  const period = `${year}. 1. 1. ~ ${year}. 12. 31.`;
  const signBoxHtml = (img, name, type, at) => {
    if (img) return `<img src="${escHtml(img)}" alt="서명">`;
    if (at) return escHtml(type === '확인' ? '확인 (체크)' : (name || '서명'));
    return '&nbsp;';
  };
  const ackBlock = (label, name, sign, img, at) => `<div class="ack">
  <div class="ack-t">${label}</div>
  <div class="ack-row"><span>성명: <b>${escHtml(name || p.name || '')}</b></span><span>서명(확인):</span>
  <span class="signbox">${signBoxHtml(img, name, sign, at)}</span>
  <span>일자: ${at ? escHtml(fmtKr(String(at).slice(0, 10))) : '&nbsp;&nbsp;&nbsp;&nbsp;.&nbsp;&nbsp;&nbsp;&nbsp;.&nbsp;&nbsp;&nbsp;&nbsp;.'}</span></div>
</div>`;
  const head = t => `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${t}</title>
<style>${NOTICE_CSS}</style></head><body>
<div class="toolbar"><button onclick="window.print()">인쇄 / PDF로 저장</button><span class="hint">인쇄 창에서 대상을 'PDF로 저장'으로 고르면 파일로 받을 수 있습니다. (A4 1장)</span></div>
<div class="sheet">`;
  const whoAddr = `${escHtml(company)}${p.building ? ' / ' + escHtml(p.building) : ''}${p.region ? ' (' + escHtml(p.region) + ')' : ''}`;
  // A4 하단 QR 접속 안내 박스 (어르신도 휴대폰 카메라로 찍어 바로 접속)
  const qrBox = `<div class="qrbox">
  <div class="qrcol"><div class="qr">${qrSvgHtml}</div><div class="qrurl">${escHtml(appUrl)}</div></div>
  <div class="qrtxt">
    <div class="qrtitle">📱 휴대폰으로 연차촉진 고지서 확인·서명하는 방법</div>
    <div class="qrwho">성명 <b>${escHtml(p.name || '')}</b> &nbsp; 아이디 <b>${escHtml(p.user || p.name || '')}</b> &nbsp; 초기 비밀번호 <b>1234</b> <span class="hint">(본인이 바꾸셨다면 바꾼 비밀번호)</span></div>
    <div class="qrstep">① 휴대폰 <b>카메라</b>로 위 QR 코드를 비추고 <b>노란 링크</b>를 누르세요.</div>
    <div class="qrstep">② <b>아이디 · 비밀번호</b>로 로그인하세요.</div>
    <div class="qrstep">③ 본인 <b>촉진 고지서</b> 확인 후 날짜 선택·서명하고 <b>[제출]</b> 누르세요!</div>
  </div>
</div>`;
  if (Number(stage) === 1) {
    const deadline = p.n1_deadline || addDays(p.n1_date || kstToday(), 10);
    const plan = parseArr(p.plan_dates).map(d => ({ date: String(d.date || ''), days: Number(d.days) || 1 })).filter(d => d.date);
    const planDays = round2(plan.reduce((s, d) => s + d.days, 0));
    const planTable = plan.length
      ? `<table class="plan"><tr><th style="width:44mm">날짜</th><th style="width:30mm">구분</th><th>일수</th></tr>${plan.map(d => `<tr><td class="c">${escHtml(fmtKr(d.date))}</td><td class="c">${d.days === 0.5 ? '반차' : '연차'}</td><td class="c">${fnum(d.days)}일</td></tr>`).join('')}<tr class="sum"><th>합계</th><th colspan="2">${fnum(planDays)}일</th></tr></table>`
      : `<table class="plan"><tr><th style="width:44mm">날짜</th><th style="width:30mm">구분</th><th>일수</th></tr>${'<tr><td>&nbsp;</td><td></td><td></td></tr>'.repeat(3)}</table>`;
    return `${head('연차유급휴가 사용 촉구서')}
<div class="docno"><span>문서번호: 연차촉진-${escHtml(year)}-1-${escHtml(shortId)}</span><span>발송: ${escHtml(company)} → 수신: ${escHtml(p.name || '')}</span></div>
<h1>연차유급휴가 사용 촉구서</h1>
<p class="law">(근로기준법 제61조 제1항 제1호 관련)</p>
<table class="who"><tr><th>소속</th><td colspan="3">${whoAddr}</td></tr>
<tr><th>직위</th><td>${escHtml(p.pos || '')}</td><th>성명</th><td><b>${escHtml(p.name || '')}</b></td></tr></table>
<h2>1. 연차유급휴가 통지 내역</h2>
<table class="info"><tr><th style="width:44mm">연차휴가 발생대상기간</th><td>${period} <span class="muted">(입사일 ${p.hire_date ? escHtml(fmtDot(p.hire_date)) : '-'})</span></td></tr>
<tr><th>연차휴가 사용대상기간</th><td>${period}</td></tr></table>
<table class="stat"><tr><th>최종발생연차 (A)</th><th>사용연차 (B)</th><th>미사용연차 (A-B)</th></tr>
<tr><td>${fnum(total)}일</td><td>${fnum(used)}일</td><td><b>${fnum(remain)}일</b></td></tr></table>
<h2>2. 안내 사항</h2>
<p>「근로기준법」 제61조 제1항 제1호에 따라 귀하께서 사용하지 아니한 연차유급휴가 일수를 아래와 같이 알려드리오니, <b>${escHtml(fmtKr(deadline))}까지</b>(이 촉구서를 받은 날부터 10일 이내) 미사용 연차유급휴가의 사용시기를 정하여 회사에 서면으로 통보하여 주시기 바랍니다.</p>
<table class="stat two"><tr><th>미사용 연차유급휴가</th><td><b>${fnum(remain)}일</b></td><th>사용시기 통보(회신) 기한</th><td><b>${escHtml(fmtKr(deadline))}</b></td></tr></table>
<p>위 기한 내에 사용시기를 통보하지 아니하거나 통보한 사용시기에 연차유급휴가를 사용하지 아니한 경우, 「근로기준법」 제61조 제1항 제2호에 따라 회사가 미사용 연차유급휴가의 사용시기를 지정하여 통보할 수 있으며, 그 지정된 사용시기에도 연차유급휴가를 사용하지 아니하여 연차유급휴가가 소멸된 경우에는 미사용 연차유급휴가에 대한 연차수당이 지급되지 아니할 수 있음을 알려드립니다.</p>
${p.n1_note ? `<div class="note"><b>추가 안내</b><br>${escHtml(p.n1_note)}</div>` : ''}
<h2>3. 미사용 연차휴가 사용 예정일 (근로자 기재란)</h2>
${planTable}
<p class="muted" style="font-size:11.5px;margin-top:1.5mm">※ 직원이 로그인 화면에서 사용 예정일을 제출하고 서명하면 위 표와 아래 수신 확인란에 자동으로 기록됩니다.</p>
<div class="spacer"></div>
<div class="foot"><div class="date">${escHtml(fmtKr(p.n1_date || kstToday()))}</div><div class="company">${escHtml(company)} 대표이사 (직인)</div></div>
${ackBlock('수신 확인 — 본인은 위 연차유급휴가 사용 촉구서의 내용을 확인하였습니다.', p.plan_name || p.name, p.plan_sign, p.plan_sign_img, p.plan_submitted_at)}
${qrBox}
</div></body></html>`;
  }
  // 2차: 미사용 연차유급휴가 사용시기 지정 통보서 (회사 기존 양식 문구 반영)
  const n2 = parseArr(p.n2_dates).map(d => ({ date: String(d.date || ''), days: Number(d.days) || 1 })).filter(d => d.date).sort((a, b) => a.date < b.date ? -1 : 1);
  const groups = [];
  for (const d of n2) {
    const key = d.date.slice(0, 7);
    let g = groups.find(x => x.key === key);
    if (!g) { g = { key, days: [] }; groups.push(g); }
    g.days.push(d);
  }
  const n2Days = round2(n2.reduce((s, d) => s + d.days, 0));
  const dateRows = groups.length
    ? groups.map(g => `<tr><td class="c">${g.key.slice(0, 4)}년 ${Number(g.key.slice(5, 7))}월</td><td class="pick">${g.days.map(d => Number(d.date.slice(8, 10)) + '일' + (d.days === 0.5 ? '(반차)' : '')).join(', ')}</td><td class="c">${fnum(round2(g.days.reduce((s, x) => s + x.days, 0)))}일</td></tr>`).join('')
      + `<tr class="sum"><th colspan="2">합계</th><td class="c"><b>${fnum(n2Days)}일</b></td></tr>`
    : `<tr><td class="c">-</td><td class="pick">지정일 없음</td><td class="c">0일</td></tr>`;
  const n1Text = p.n1_date ? fmtKr(p.n1_date) : '1차 촉구 시';
  return `${head('미사용 연차유급휴가 사용시기 지정 통보서')}
<div class="docno"><span>문서번호: 연차촉진-${escHtml(year)}-2-${escHtml(shortId)}</span><span>발송: ${escHtml(company)} → 수신: ${escHtml(p.name || '')}</span></div>
<h1>미사용 연차유급휴가 사용시기 지정 통보서</h1>
<p class="law">(근로기준법 제61조 제1항 제2호 관련)</p>
<table class="who"><tr><th>소속</th><td>${whoAddr}</td><th style="width:16mm">직위</th><td style="width:24mm">${escHtml(p.pos || '')}</td><th style="width:16mm">성명</th><td style="width:24mm"><b>${escHtml(p.name || '')}</b></td></tr></table>
<h2>1. 연차유급휴가 통지 내역</h2>
<p>○ 연차휴가 발생대상기간: ${period} <span class="muted">(입사일 ${p.hire_date ? escHtml(fmtDot(p.hire_date)) : '-'})</span></p>
<p>○ 발생연차 사용대상기간: ${period}</p>
<table class="stat"><tr><th rowspan="2" style="width:20mm">연차<br>현황</th><th>최종발생연차 (A)</th><th>사용연차 (B)</th><th>미사용연차 (A-B)</th></tr>
<tr><td>${fnum(total)}일</td><td>${fnum(used)}일</td><td><b>${fnum(remain)}일</b></td></tr></table>
<p style="margin-top:2.5mm">「근로기준법」 제60조 및 제61조에 의거 ${escHtml(n1Text)} '미사용 연차휴가 사용현황 통지 및 사용시기 지정 요청'과 '미사용 연차휴가 사용계획서'를 배포하고 접수 완료하였으나, 귀하가 사용계획서를 제출하지 않았거나 부득이 미사용한 연차휴가에 대해 아래와 같이 사용시기를 지정하여 통지하오니, 지정된 날짜에 연차휴가를 반드시 사용하시기 바랍니다.</p>
<p>만약 지정된 날짜에 연차휴가를 사용하지 않은 경우에는 연차휴가가 소멸되더라도 미사용 연차휴가에 대한 수당은 지급되지 않음을 알려드립니다.</p>
<h2>2. 미사용 연차 사용시기 지정 통보</h2>
<table class="designated"><tr><th style="width:30mm">연월</th><th>미사용 연차휴가 사용시기 지정일</th><th style="width:24mm">사용일수</th></tr>
${dateRows}</table>
${p.n2_note ? `<div class="note"><b>추가 안내</b><br>${escHtml(p.n2_note)}</div>` : ''}
<div class="spacer"></div>
<div class="foot"><div class="date">${escHtml(fmtKr(p.n2_date || kstToday()))}</div><div class="company">${escHtml(company)} 대표이사 (직인)</div></div>
${ackBlock('수신 확인 — 본인은 위 미사용 연차유급휴가 사용시기 지정 통보를 확인하였습니다.', p.ack_name || p.name, p.ack_sign, p.ack_sign_img, p.ack_submitted_at)}
${qrBox}
</div></body></html>`;
}

// ---------- 근로계약서 자동 작성 (우진디엠씨 실제 근로계약서 HWP 양식 구조·조항 기반 3종 + v1.2.1 옵션 확장) ----------
// 원본 HWP(실계약 542건 + 마스터 양식)의 항목 구조와 표준 문구만 반영했고, 실제 직원 개인정보는 넣지 않는다(명부의 직원 값으로 자동 채움).
// v1.2.1: 실물 원문 7종 업무내용 프리셋·업무내용 변경권 3변형·연차휴가 5변형(초단 법령 기준 강제)·임금표 별도행·정산문구·고용승계·
//         근로장소 3변형·주휴일 일수·임금 유의사항 2종(표준 6항/임원·법무 5항)·해지사유 3종·준용·휴일·휴가 특약·전자문서/모바일 전자서명 동의.
//         안전 기준: '도급계약 해지 즉시 당연해지'와 '손해배상 급여 50% 공제(미지급)' 조항은 기본 OFF(선택 체크 시에만 포함 + 경고 배지).
const CONTRACT_TEMPLATES = [
  { id: 'fixed', name: '기간제 근로계약서' },
  { id: 'open', name: '무기직(정규직) 근로계약서' },
  { id: 'short', name: '초단시간 근로계약서' },
];
const CONTRACT_PRESETS = [
  { id: 'standard', name: '기본(표준)' },
  { id: 'guard', name: '경비형' },
  { id: 'exec', name: '임원·법무팀형' },
];
const CONTRACT_DUTY_PRESETS = [
  { id: 'cleaning', name: '미화', duties: '① 건물 청소', change: 'standard' },
  { id: 'manager', name: '소장', duties: '① 관리비 부과/징수 ② 미화원 관리 감독 ③ 전기수도 계량기 검침 ④ 시설물 점검 ⑤ 건물 외곽 및 주차장 청소 ⑥ 기타 건물관리와 관련된 제반 업무', change: 'standard' },
  { id: 'parking', name: '주차', duties: '① 주차관리 및 청소', change: 'parking' },
  { id: 'assistant', name: '관리소장 보조', duties: '① 관리소장 업무보조 ② 건물 외곽 및 재활용장 청소 ③ 기타 건물관리와 관련된 제반업무', change: 'standard' },
  { id: 'accounting', name: '경리', duties: '① 관리비 산출 및 기타 경리업무', change: 'standard' },
  { id: 'legal', name: '법무', duties: '① 미납관리비 관련업무 ② 법무에 관련한 전반적인 업무 ③소송 및 법원 관련 업무', change: 'exec' },
  { id: 'guard', name: '경비', duties: '① 시설물 경비', change: 'standard' },
];
const CONTRACT_DUTY_CHANGES = ['standard', 'parking', 'exec'];
const CONTRACT_DUTY_CHANGE_TEXT = {
  standard: '“갑”은 필요시 “을”의 업무내용을 변경할 수 있으며,“을”은 “갑”의 지시에 따라야 한다.',
  parking: '“갑”은 필요시 “을”의 근무 장소 및 관리건물을 변경하거나 상기 이외의 관리와 관련한 제반 업무를 “을”에게 부과할 수 있으며, “을”은 “갑”의 지시에 따라야 한다.',
  exec: '“갑”은 필요시 “을”의 근무 장소 및 관련업무를 변경하거나 상기 이외의 관리와 관련한 제반 업무를 “을”에게 부과할 수 있으며, “을”은 “갑”의 지시에 따라야 한다.',
};
const CONTRACT_LEAVE_TYPES = ['promote', 'general', 'pay_included', 'pay_semiannual', 'none_short'];
const CONTRACT_LEAVE_TEXT = {
  promote: '근로기준법에 따른 법령에 따라 부과한다.(연차사용촉진제도 시행)',
  general: '근로기준법에 따른 법령에 따라 부과한다.',
  pay_included: '근로기준법에 따른 법령에 따라 부과한다. (연차사용촉진제도를 시행중이나 업무 특성상 연차수당은 급여에 포함하여 지급한다.)',
  pay_semiannual: '근로기준법에 따른 법령에 따라 부과한다.(미사용 연차수당은 상/하반기로 나누어 지급한다)',
  none_short: '근로기준법에 따른 법령에 따라 주 15시간 미만 초단근로자인 경우 연차휴가 해당 없음을 확인한다.',
};
const CONTRACT_WORKPLACE_MODES = ['building', 'blank', 'company_assigned'];
const CONTRACT_DISMISS_TYPES = ['standard', 'guard', 'exec'];
const CONTRACT_WAGE_NOTE_TYPES = ['standard', 'exec'];
const CONTRACT_RISK_WARNING = '법적 검토 필요: 부당해고·임금전액지급 위반 소지가 있어 노무사 확인 후 사용하세요.';
const CONTRACT_WORKPLACE_CHANGE_NOTE = '※ 위 내용에도 불구하고 “갑”은 사업상 필요하다고 인정할 경우 “을”의 근무장소를 변경할 수 있고, “을”은 이에 대하여 이의를 제기하지 아니한다.';
const CONTRACT_SETTLE_NOTE = '(근로시간 산정이 가능한 경우 수당을 정산)';
const CONTRACT_ESIGN_TEXT = '본 계약은 전자문서로 작성·교부될 수 있으며, “갑”과 “을”은 전자문서 및 사내 시스템의 모바일 전자서명을 서면 교부·서명과 동일한 효력으로 인정한다.';
const contractTemplateName = id => (CONTRACT_TEMPLATES.find(t => t.id === id) || CONTRACT_TEMPLATES[0]).name;
const dotDate = v => { const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[1]}. ${m[2]}. ${m[3]}.` : ''; };
const money = n => { const v = Math.round(Number(n) || 0); return v ? v.toLocaleString('en-US') : ''; };
const contractBool = v => v === true || v === 'true' || v === 1 || v === '1' || v === 'on';
const contractWageNum = v => Math.round(Number(String(v == null ? '' : v).replace(/[^0-9]/g, '')) || 0);
const contractComma = n => Math.round(Number(n) || 0).toLocaleString('en-US');
function recommendDutyPreset(pos) {
  const p = String(pos || '');
  if (/법무/.test(p)) return 'legal';
  if (/보조/.test(p)) return 'assistant';
  if (/주차/.test(p)) return 'parking';
  if (/경비|단속/.test(p)) return 'guard';
  if (/경리|회계|총무|임원|이사|상무|전무|대표/.test(p)) return 'accounting';
  if (/소장|과장|주임|대리|팀장|관리/.test(p)) return 'manager';
  if (/미화|청소/.test(p)) return 'cleaning';
  return '';
}
const defaultDuties = pos => {
  const preset = CONTRACT_DUTY_PRESETS.find(x => x.id === recommendDutyPreset(pos));
  return preset ? preset.duties : '① 건물 관리 업무';
};
function buildContractData(emp, templateType, set) {
  const totalWage = (Number(emp.base_pay) || 0) + (Number(emp.meal_pay) || 0) + (Number(emp.other_pay) || 0);
  const isShortTpl = templateType === 'short';
  const dutyId = recommendDutyPreset(emp.pos);
  const dutyDef = CONTRACT_DUTY_PRESETS.find(x => x.id === dutyId);
  return {
    employerName: fullCompany(emp.company || set.company || ''),
    ceoName: set.employerCeo || '',
    employerAddr: set.employerAddr || '',
    workerName: emp.name || '',
    birthDate: emp.birth_date || '',
    workerAddr: emp.address || '',
    workerPhone: emp.phone || '',
    contractStart: emp.contract_start || emp.hire_date || '',
    contractEnd: templateType === 'open' ? '' : (emp.contract_end || ''),
    workplace: emp.building || emp.dept || '',
    duties: dutyDef ? dutyDef.duties : '① 건물 관리 업무',
    workRows: [{ day: emp.work_days || '평일', time: emp.work_hours || '', breakH: '', workH: '', hourly: '', wage: money(totalWage) }],
    totalWage: money(totalWage),
    payDay: emp.pay_day || '익월 5일',
    date: kstToday(),
    note: '',
    // v1.2.1 옵션 기본값 — 실계약서 실물 기준, 위험 조항은 언제나 기본 OFF
    dutyPreset: dutyId || 'custom',
    dutiesChange: dutyDef ? dutyDef.change : 'standard',
    leaveType: isShortTpl ? 'none_short' : 'promote',
    wageNoteType: 'standard',
    settleNote: false,
    succession: false,
    successionCompany: '',
    workplaceMode: 'building',
    weeklyHolidayDays: 1,
    dismissType: 'standard',
    includeContractTermination: false,
    includeWageDeduction50: false,
    junyong: false,
    specialNote: '',
    eSign: true,
    wageComponents: [],
  };
}
const CONTRACT_CSS = `
*{box-sizing:border-box}
html,body{-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{font-family:"Gulim","굴림","Noto Sans KR","NanumGothic","Malgun Gothic","Apple SD Gothic Neo","Noto Sans CJK KR",sans-serif;color:#000;margin:0;background:#eef2f5;font-size:11.2px;line-height:1.42}
.toolbar{max-width:210mm;margin:12px auto 0;padding:0 14px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.toolbar button{padding:12px 22px;font-size:16px;font-weight:700;cursor:pointer;border-radius:10px;border:1px solid #0369a1;background:#0369a1;color:#fff;min-height:48px}
.toolbar .hint{font-size:12.5px;color:#475569}
.toolbar .warn{font-size:12.5px;color:#b91c1c;font-weight:700}
.sheet{background:#fff;width:210mm;max-width:calc(100% - 20px);min-height:297mm;margin:12px auto 24px;padding:9mm 12mm 8mm;box-shadow:0 2px 14px rgba(0,0,0,.14);display:flex;flex-direction:column}
h1{font-size:26px;font-weight:800;text-align:center;letter-spacing:10px;text-indent:10px;margin:0 0 3.5mm}
.scroll{width:100%}
table{width:100%;border-collapse:collapse;table-layout:fixed}
th,td{border:1px solid #111;padding:2px 4px;font-size:11px;line-height:1.4;font-weight:400;vertical-align:middle;word-break:keep-all;overflow-wrap:anywhere}
th,td.lbl{background:#f1f3f8;text-align:center;font-weight:700}
.who th,td.lbl{letter-spacing:1px}
.intro{text-align:center;font-size:11.5px;margin:2.8mm 0 2.4mm}
.main td.c{text-align:center}
.notes{font-size:10px;line-height:1.42;text-align:left;padding:2.5px 4px}
.notes p{margin:0 0 1px}
.work td,.work th{text-align:center}
.sum th,.sum td{font-weight:700;text-align:center}
.wcomp td.wlbl{text-align:center;font-weight:700;background:#f8fafc}
.wcomp td.wc{text-align:center;font-weight:700}
.dlaw{text-align:left;padding:2.5px 5px}
.foot{margin-top:auto;padding-top:4mm}
.foot .date{text-align:center;font-size:12px;margin-bottom:3.2mm}
.foot .sign{display:flex;justify-content:space-between;gap:10mm;font-size:12px;padding:0 2mm}
.foot .sign .u{display:inline-block;min-width:34mm;border-bottom:1px solid #111;text-align:center}
.foot .sign .co{font-weight:700}
.foot .note{font-size:10px;color:#333;margin-top:2mm;text-align:center}
@page{size:A4;margin:0}
@media print{
 body{background:#fff}
 .toolbar{display:none}
 .sheet{width:210mm;min-height:283mm;max-width:none;margin:0;box-shadow:none;padding:7mm 11mm 6mm;page-break-after:avoid}
 h1{font-size:24px;margin:0 0 2.4mm}
 th,td{padding:1.6px 4px;font-size:10.5px;line-height:1.34}
 .notes{font-size:9.4px;line-height:1.36}
 .foot{padding-top:2.5mm}
 .foot .date{margin-bottom:2mm}
 tr{page-break-inside:avoid}
}
@media(max-width:700px){
 .sheet{min-height:0;padding:14px 10px 16px}
 h1{font-size:20px;letter-spacing:5px;text-indent:5px}
 .scroll{overflow-x:auto}
 table{min-width:660px}
 .foot .sign{flex-direction:column;gap:4mm}
}
`;
function contractHtml(c, origin) {
  const d = c.data || {};
  const tpl = c.template_type || 'fixed';
  const isOpen = tpl === 'open', isShortTpl = tpl === 'short';
  // --- v1.2.1 옵션 해석: v1.2.0 저장분(필드 없음)은 기존 문구 그대로 나오도록 기본값 처리 ---
  let leaveType = CONTRACT_LEAVE_TYPES.includes(d.leaveType) ? d.leaveType : (isShortTpl ? 'none_short' : 'promote');
  if (isShortTpl) leaveType = 'none_short'; // 초단시간(주 15시간 미만)은 법령 기준 강제 — 연차 부과·촉진 문구와 모순 금지
  const isShortLaw = isShortTpl || leaveType === 'none_short';
  const workplaceMode = CONTRACT_WORKPLACE_MODES.includes(d.workplaceMode) ? d.workplaceMode : 'building';
  const dismissType = CONTRACT_DISMISS_TYPES.includes(d.dismissType) ? d.dismissType : 'standard';
  const wageNoteType = CONTRACT_WAGE_NOTE_TYPES.includes(d.wageNoteType) ? d.wageNoteType : 'standard';
  const dutiesChange = CONTRACT_DUTY_CHANGES.includes(d.dutiesChange) ? d.dutiesChange : 'standard';
  const settleNote = !!d.settleNote;
  const succession = !!d.succession;
  const successionCompany = escHtml(String(d.successionCompany || '').trim());
  const includeContractTermination = !!d.includeContractTermination;
  const includeWageDeduction50 = !!d.includeWageDeduction50;
  const junyong = !!d.junyong;
  const eSign = d.eSign === undefined ? false : !!d.eSign; // 새 계약서는 buildContractData에서 true로 저장(기본 ON), 구버전 저장분은 원문 유지
  const specialNote = String(d.specialNote || '').trim();
  const weeklyHol = Math.min(7, Math.max(1, Math.round(Number(d.weeklyHolidayDays) || 1)));
  const riskIncluded = (includeContractTermination && (dismissType === 'guard' || dismissType === 'exec')) || includeWageDeduction50;
  const startDot = dotDate(d.contractStart), endDot = dotDate(d.contractEnd);
  const dateDot = dotDate(d.date || c.updated_at || kstToday()) || '';
  const rows = (Array.isArray(d.workRows) && d.workRows.length ? d.workRows : [{ day: '', time: '', breakH: '', workH: '', hourly: '', wage: '' }]);
  const workRows = rows.map(w => `<tr><td class="c">${escHtml(w.day || '')}</td><td class="c">${escHtml(w.time || '')}</td><td class="c">${escHtml(w.breakH || '')}</td><td class="c">${escHtml(w.workH || '')}</td><td class="c">${escHtml(w.hourly || '')}</td><td class="c">${escHtml(w.wage || '')}</td></tr>`).join('');
  // 임금표 별도행: 기본급·식대·유류비·연차수당·기타수당 등 — 빈 0원 행은 인쇄에서 숨김
  const comps = (Array.isArray(d.wageComponents) ? d.wageComponents : []).map(x => ({
    label: String((x && x.label) || '').trim(),
    amount: contractWageNum(x && x.amount),
  })).filter(x => x.label && x.amount > 0);
  const compRows = comps.map(x => `<tr class="wcomp"><td colspan="5" class="wlbl">${escHtml(x.label)}</td><td class="wc">${contractComma(x.amount)}원</td></tr>`).join('');
  const compSum = comps.reduce((s, x) => s + x.amount, 0);
  const totalWageHtml = d.totalWage ? (escHtml(d.totalWage) + '원') : (compSum ? (contractComma(compSum) + '원') : '');
  const period = isOpen
    ? '① 기간의 정함이 없는 근로계약으로 한다.<br>② “을”이 사업장의 준수사항을 위반하거나 “갑”의 취업규칙을 위반하여 근로관계를 유지하는 것이 현저히 곤란한 경우 계약을 해지할 수 있다.'
    : `① ${escHtml(startDot)} ~ ${escHtml(endDot)}<br>② 상기의 기간에도 불구 “을”이 사업장의 준수사항을 위반하거나 “갑”의 취업규칙을 위반하여 근로관계를 유지하는 것이 현저히 곤란한 경우 상기 기간에도 불구하고 계약을 해지할 수 있다.`;
  const workplaceHtml = workplaceMode === 'company_assigned'
    ? '회사가 지정하는 곳으로 하며 이에 이의제기시 본 계약은 자동 해지되는 것으로 함.'
    : (workplaceMode === 'blank'
      ? CONTRACT_WORKPLACE_CHANGE_NOTE
      : `근무 장소는 “갑”의 사업장 내 (&nbsp;&nbsp;<b>${escHtml(d.workplace || '')}</b>&nbsp;&nbsp;)에서 하되,<br>${CONTRACT_WORKPLACE_CHANGE_NOTE}`);
  const dutiesHtml = `${escHtml(d.duties || '').replace(/\n/g, '<br>')}<br>${escHtml(CONTRACT_DUTY_CHANGE_TEXT[dutiesChange])}`;
  const weeklyTxt = weeklyHol >= 2 ? `주휴일(매주 ${weeklyHol}일)` : '주휴일(매주 일요일)';
  let holiday = `① 법정유급휴일 : ${weeklyTxt}, 근로자의 날(5월1일)<br>② 연차휴가: ${escHtml(CONTRACT_LEAVE_TEXT[leaveType])}`;
  if (specialNote) holiday += `<br>${/^[-※]/.test(specialNote) ? '' : '- '}${escHtml(specialNote)}`;
  const retire = (isShortLaw
    ? '① 퇴직금은 주 15시간 미만 초단근로자의 경우 근로기준법에 따른 법령에 따라 지급되지 아니한다.'
    : '① 퇴직금은 근속기간 1년 이상인 자에 한하여 취업규칙에 따라 DC형 퇴직연금 가입금액으로 지급한다.') +
    '<br>② “을”이 근로계약 기간 중 사직하고자 하는 경우에는 사직하고자 하는 날 30일 이전에 사직서를 제출하여야 하며, 후임자에게 업무 인수인계를 성실히 이행한다.';
  const payDay = escHtml(d.payDay || '익월 5일');
  const n2 = '&nbsp;'.repeat(4);
  const settleTxt = settleNote ? `&nbsp;${escHtml(CONTRACT_SETTLE_NOTE)}` : '';
  const successionLine = succession
    ? `<p>※ 퇴직금 산정,승급 등 모든 근로관계에 대하여 고용승계에 따른 ${successionCompany} 사업장의 근속기간을 적용한다.</p>`
    : '';
  const notesHtml = wageNoteType === 'exec'
    ? `<p>① 결근, 지각, 조퇴 등으로 정상취업하지 아니한 시간에 대한 임금은 지급하지 아니한다.</p>
<p>② 포괄임금의 취지 : 회사 업무의 특성상 근로 의욕 향상과 임금 계산의 편의를 위하여 "갑"과 "을"은 당사자간의 합의 하에 포괄임금제도를 시행한다.</p>
<p>③ "갑"은 "을"에게 매월 1일부터 말일까지 산정한 근로의 대가를 ${payDay}에 지급하되, 갑근세 및 주민세, 사회보험료 본인부담분 및 근태공제 등의 금액을 원천 공제한 후 직접 지급한다.</p>
<p>④ "을"은 월 급여액에 기본급(월${n2}시간, 주휴수당 포함)과 부득이하게 발생하여 시간 산정의 어려움이 있는 연장근로에 대한 수당 (포괄 월${n2}시간 분) 및 휴일근로에 대한 수당(포괄 월${n2}시간 분) 등이 포함되어 있음을 확인한다.${settleTxt}</p>
${successionLine}
<p>⑤ "을"은 "갑"의 업무 특성상 부득이하게 발생하는 연장·휴일근로에 동의한다. &nbsp;&nbsp;(동의자:${n2}(인))</p>`
    : `<p>① 결근, 지각, 조퇴 등의 시간은 일할 계산하여 급여에서 공제한다.</p>
<p>② “갑”은 업무상 필요시 “을”과 협의하여 휴게시간을 변경할 수 있다.</p>
<p>③ 포괄임금 : "갑"과 "을"은 당사자 간의 합의 하에 포괄 임금제도를 시행한다.</p>
<p>④ "갑"은 "을"에게 매월 1일부터 말일까지 산정한 임금을 ${payDay}에 지급하되, 세금 및 사회보험료 등의 금액을 원천 공제한 후 을의 계좌로 직접 지급한다.</p>
<p>⑤ "을"은 월 급여액에 기본급(월${n2}시간, 주휴수당 포함)과 부득이하게 발생하여 시간 산정의 어려움이 있는 연장 근로에 대한 수당(포괄 월${n2}시간 분)이 포함되어 있음을 확인한다.${settleTxt}</p>
${successionLine}
<p>⑥ "을"은 "갑"의 업무 특성상 부득이하게 발생하는 연장·휴일근로에 동의한다. (이 경우 양 당사자가 합의한 시간만 시간 외 근무로 인정한다.) &nbsp;&nbsp; (동의자:${n2}(인))</p>`;
  const damages = includeWageDeduction50
    ? '① 근로자의 고의 또는 업무상과실로서 회사에 손해를 끼친 경우 실비 변상한다.<br>② 사직서 제출 없이 그리고 업무 인수인계 없이 무단 사직하였을 경우 갑작스러운 인력과 업무의 공백으로 인한 회사손해분으로 산정하여 무단사직일 이전까지 지급하여야 할 급여의 50%는 지급하지 아니한다.'
    : '① 근로자의 고의 또는 업무상과실로서 회사에 손해를 끼친 경우 실비 변상한다.<br>② 사직서 제출 없이 그리고 업무 인수인계 없이 무단 사직하였을 경우 갑작스러운 인력과 업무의 공백으로 인한 회사손해분은 변상하여야 한다.';
  const dismissHead = `“갑”은 “을”이 다음 사항 중 하나에 해당할 경우 사전 통보하고 본 계약을 해지하거나 재계약 체결을 거부할 수 있으며 `;
  const d1 = '① 계약 기간 동안 “갑”의 사전 동의 없이 다른 업무에 직·간접적으로 종사하거나 영업행위 및 거래행위를 했을 경우';
  const d2 = '② 근로자의 근무 태만 및 업무능력 미비로 인해 사용자의 발주처(시행사, 상가관리단, 입점상인, 기타)로부터 교체 요청이 있을 경우';
  const d3std = '③ 사용자의 발주처와의 도급계약 해지에 중대한 영향을 미쳤을 때';
  const d3guard = '③ 근로자가 근무하는 사용자의 발주처와의 도급계약이 해지가 되는데 중대한 영향을 미쳤을 때.';
  const d4 = '④ “을”의 근무 장소 변경 지시에 불응할 경우';
  const d5 = '⑤ 급여, 근무 시간, 식대, 유류비, 담당업무, 기타 사안에 대해 “을”의 선동으로 회사에 분란을 야기한 경우';
  const d6 = '⑥ 기타 취업규칙의 징계사유에 해당할 경우';
  const d7guard = '⑦ 근로자가 근무하는 사용자의 발주처와의 도급계약이 해지가 되었을 때';
  let dismissHtml;
  if (dismissType === 'exec') {
    if (includeContractTermination) {
      dismissHtml = `${dismissHead}①~④항의 사유에 해당하는 경우 그다음 날로 당연 해지된다.<br>① 사용자의 발주처와의 도급계약의 해지가 있을 때.<br>② 계약 기간 동안 “갑”의 사전 동의 없이 다른 업무에 직·간접적으로 종사하거나 영업행위 및 거래행위를 했을 경우<br>③ 근로자의 근무 태만 및 업무능력 미비로 인해 사용자의 발주처(시행사, 상가관리단, 입점상인, 기타)로부터 교체 요청이 있을 경우<br>④ 사용자의 발주처와의 도급계약 해지에 중대한 영향을 미쳤을 때<br>⑤ “을”의 근무 장소 변경 지시에 불응할 경우<br>⑥ 급여, 근무 시간, 식대, 유류비, 담당업무, 기타 사안에 대해 “을”의 선동으로 회사에 분란을 야기한 경우<br>⑦ 기타 취업규칙의 징계사유에 해당할 경우`;
    } else {
      dismissHtml = `${dismissHead}①~③항의 사유에 해당하는 경우 그다음 날로 당연 해지된다.<br>${d1}<br>${d2}<br>${d3std}<br>${d4}<br>${d5}<br>${d6}`;
    }
  } else if (dismissType === 'guard') {
    dismissHtml = `${dismissHead}①~③항의 사유에 해당하는 경우 그다음 날로 당연 해지된다.<br>${d1}<br>${d2}<br>${d3guard}<br>${d4}<br>${d5}<br>${d6}` +
      (includeContractTermination ? `<br>${d7guard}` : '');
  } else {
    dismissHtml = `${dismissHead}①~③항의 사유에 해당하는 경우 그다음 날로 당연 해지된다.<br>${d1}<br>${d2}<br>${d3std}<br>${d4}<br>${d5}<br>${d6}`;
  }
  const footerDate = escHtml(dateDot);
  const riskWarnHtml = riskIncluded ? `<span class="warn">⚠ ${escHtml(CONTRACT_RISK_WARNING)} (위험 조항이 포함된 계약서입니다)</span>` : '';
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>근로계약서</title>
<style>${CONTRACT_CSS}</style></head><body>
<div class="toolbar"><button onclick="window.print()">인쇄 / PDF로 저장</button><span class="hint">인쇄 창에서 대상을 'PDF로 저장'으로 고르면 파일로 받을 수 있습니다. (A4 · ${escHtml(contractTemplateName(tpl))})</span>${riskWarnHtml}</div>
<div class="sheet">
<h1>근로계약서</h1>
<div class="scroll">
<table class="who"><colgroup><col style="width:17mm"><col style="width:22mm"><col><col style="width:22mm"><col style="width:30mm"></colgroup>
<tr><td class="lbl" rowspan="2">사용자<br>(갑)</td><th>사업체명</th><td>${escHtml(d.employerName || '')}</td><th>대표자</th><td class="c">${escHtml(d.ceoName || '')}</td></tr>
<tr><th>주&nbsp;&nbsp;소</th><td colspan="3">${escHtml(d.employerAddr || '')}</td></tr>
<tr><td class="lbl" rowspan="3">근로자<br>(을)</td><th>성&nbsp;&nbsp;명</th><td class="c"><b>${escHtml(d.workerName || '')}</b></td><th>생년월일<br><span style="font-weight:400;font-size:9.5px">(주민등록번호)</span></th><td class="c"><div>${escHtml(dotDate(d.birthDate) || '')}</div><div style="font-size:10px">주민번호: <span id="rrnCell">수기 기재</span></div></td></tr>
<tr><th>주&nbsp;&nbsp;소</th><td colspan="3">${escHtml(d.workerAddr || '')}</td></tr>
<tr><th>전화번호</th><td colspan="3">${escHtml(d.workerPhone || '')}</td></tr>
</table>
<p class="intro">“갑”과 “을”은 근로계약을 성실히 준수할 것을 서약하고 다음과 같이 근로계약을 체결한다.</p>
<table class="main"><colgroup><col style="width:23mm"><col style="width:15mm"><col style="width:24mm"><col style="width:15mm"><col style="width:15mm"><col style="width:19mm"><col></colgroup>
<tr><th>계약기간</th><td colspan="6" class="dlaw">${period}</td></tr>
<tr><th>근로장소</th><td colspan="6" class="dlaw">${workplaceHtml}</td></tr>
<tr><th>업무내용</th><td colspan="6" class="dlaw">${dutiesHtml}</td></tr>
<tr><th rowspan="${rows.length + comps.length + 2}">근무시간<br>임&nbsp;&nbsp;&nbsp;금</th><th>요&nbsp;&nbsp;일</th><th>근무시간</th><th>휴게시간</th><th>일근무<br>시간</th><th>시간당<br>임금</th><th>급&nbsp;&nbsp;여</th></tr>
${workRows}
${compRows}
<tr class="sum"><td colspan="5">급&nbsp;&nbsp;여</td><td>${totalWageHtml}</td></tr>
<tr><td colspan="6" class="notes">
${notesHtml}
</td></tr>
<tr><th>휴일 및<br>휴가</th><td colspan="6" class="dlaw">${holiday}</td></tr>
<tr><th>퇴직 등</th><td colspan="6" class="dlaw">${retire}</td></tr>
<tr><th>손해배상</th><td colspan="6" class="dlaw">${damages}</td></tr>
<tr><th>계&nbsp;&nbsp;&nbsp;약<br>해지사유</th><td colspan="6" class="dlaw">${dismissHtml}</td></tr>
<tr><th>비밀준수<br>의&nbsp;&nbsp;&nbsp;무</th><td colspan="6" class="dlaw">근로자는 입사 및 퇴사 후에도 근무를 통하여 알게 된 어떠한 사실도 타인에게 누설하지 않으며 이를 인지할 수 있는 어떠한 행동도 하지 않을 것을 확약한다.</td></tr>
${junyong ? '<tr><th>준&nbsp;&nbsp;&nbsp;용</th><td colspan="6" class="dlaw">본 계약서에서 정하지 아니한 사항은 관계법령 및 회사의 제 규정 기타 일반 고용관행에 따르기로 한다.</td></tr>' : ''}
${eSign ? `<tr><th>전자문서<br>및&nbsp;서명</th><td colspan="6" class="dlaw">${escHtml(CONTRACT_ESIGN_TEXT)}</td></tr>` : ''}
</table>
</div>
<div class="foot">
<div class="date">${footerDate}</div>
<div class="sign"><span>사용자 : <span class="co">${escHtml(d.employerName || '')}</span> ${escHtml(d.ceoName || '')} (인)</span><span>근로자 : <span class="u">${escHtml(d.workerName || '')}</span> (인)</span></div>
${d.note ? `<div class="note">${escHtml(d.note)}</div>` : ''}
</div>
</div>
<script>(function(){try{var m=String(location.hash||'').match(/rrn=([-0-9*]{6,20})/);if(m){var el=document.getElementById('rrnCell');if(el)el.textContent=decodeURIComponent(m[1]);}}catch(e){}})();</script>
</body></html>`;
}
// ---------- 노무수령거부통지서(근로거부촉구서) 양식 — A4 1장, 굴림체 계열 ----------
const REFUSAL_CSS = NOTICE_CSS + `
.rf th,.rf td{font-size:11.5px}
.rf .miss{color:#991b1b;font-weight:700}
.rf .box{border:1px solid #333;padding:1.8mm 2.4mm;margin:1.6mm 0;background:#fafafa}
.rf .box p{margin:0 0 1.1mm}
.rf ol{margin:0.5mm 0 0 4.6mm;padding:0}
.rf li{margin:0 0 1.1mm;text-align:justify;word-break:keep-all}
.rf .signrow{display:flex;gap:5mm;flex-wrap:wrap;justify-content:center;margin:2mm 0 1mm}
.rf .signcell{border:1px solid #222;min-width:52mm;height:12mm;display:flex;align-items:center;justify-content:center;background:#fff;font-size:11px;padding:0 2mm}
.rf .stamp{font-size:11px;color:#333}
`;
function refusalHtml(r, promo, set, origin, approverName) {
  const dates = String(r.target_date || '').split(',').map(s => s.trim()).filter(Boolean);
  const n2 = promo ? parseArr(promo.n2_dates).map(d => ({ date: String(d.date || ''), days: Number(d.days) || 1 })) : [];
  const dateRows = dates.map(dt => {
    const hit = n2.find(x => x.date === dt);
    return { date: dt, days: hit ? hit.days : 1 };
  }).sort((a, b) => a.date < b.date ? -1 : 1);
  const year = String(r.year || kstToday().slice(0, 4));
  const shortId = String(r.id || '').slice(0, 8).toUpperCase();
  const company = r.company || (promo && promo.company) || set.company || '회사';
  let appUrl = String(origin || '').trim();
  if (!/^https?:\/\//i.test(appUrl)) appUrl = 'https://vacation-manager.workers.dev';
  appUrl = appUrl.replace(/\/+$/, '') + '/';
  const qrSvgHtml = qrSvg(appUrl);
  const issuedKst = r.issued_at ? String(r.issued_at).slice(0, 10) : kstToday();
  const issuedDot = dotDate(issuedKst);
  const issuedKr = (() => { const m = issuedKst.match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[1]}년 ${Number(m[2])}월 ${Number(m[3])}일` : issuedKst; })();
  const n2Dot = promo ? dotDate(promo.n2_date) : '';
  const tableRows = dateRows.length
    ? dateRows.map(d => `<tr><td class="c">${escHtml(dotDate(d.date))}</td><td class="c">${d.days === 0.5 ? '반차(0.5일)' : '연차(1일)'}</td><td class="c miss">미제출</td></tr>`).join('')
    : '<tr><td class="c">-</td><td class="c">-</td><td class="c">-</td></tr>';
  const totalDays = round2(dateRows.reduce((s, d) => s + d.days, 0));
  const fnum = n => String(round2(n)).replace(/\.0+$/, '');
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>노무수령거부통지서</title>
<style>${REFUSAL_CSS}</style></head><body>
<div class="toolbar"><button onclick="window.print()">인쇄 / PDF로 저장</button><span class="hint">인쇄 창에서 대상을 'PDF로 저장'으로 고르면 파일로 받을 수 있습니다. (A4 1장)</span></div>
<div class="sheet rf">
<div class="docno"><span>문서번호: 노무수령거부-${escHtml(year)}-${escHtml(shortId)}</span><span>발송: ${escHtml(company)} → 수신: ${escHtml(r.name || '')}</span></div>
<h1>노무수령거부통지서</h1>
<p class="law">(근로기준법 제61조 · 미사용 연차유급휴가 사용시기 지정 통보에 따른 근로제공 촉구)</p>
<table class="who">
<tr><th>소속</th><td colspan="3">${escHtml(company)}${r.building ? ' / ' + escHtml(r.building) : ''}</td></tr>
<tr><th>직위</th><td>${escHtml((promo && promo.pos) || '')}</td><th>성명</th><td><b>${escHtml(r.name || '')}</b></td></tr>
</table>
<h2>1. 연차 사용 지정일 및 연차계 미제출 내역</h2>
<table>
<tr><th style="width:44mm">지정 사용일</th><th style="width:32mm">구분</th><th>연차계 제출 여부</th></tr>
${tableRows}
<tr><th>합계</th><td class="c">${fnum(totalDays)}일</td><td class="c">미제출 ${dateRows.length}일</td></tr>
</table>
<p class="muted" style="font-size:10.5px;margin-top:1mm">※ 위 날짜는 ${n2Dot ? escHtml(n2Dot) + ' 통보한 ' : ''}「미사용 연차유급휴가 사용시기 지정 통보서」의 지정 사용일입니다. 회사의 연차계 접수 내역에는 위 날짜의 연차계(휴가 신청)가 제출되지 않았습니다.</p>
<h2>2. 통지 내용</h2>
<div class="box">
<ol>
<li>회사는 「근로기준법」 제61조 제1항 제2호에 따라 귀하의 미사용 연차유급휴가 사용시기를 지정하여 통보하고, 지정된 날짜에 연차휴가를 사용하도록 촉구하였습니다.</li>
<li>그러나 위 제1항의 지정일 중 <b>연차계가 제출되지 아니한 날</b>에 대하여는 귀하의 근로제공을 수령할 수 없음을 통지합니다. (노무수령 거부)</li>
<li>지정된 사용일에 연차유급휴가를 사용하지 아니한 경우 「근로기준법」 제61조에 따라 해당 연차유급휴가는 소멸되며, 소멸된 연차유급휴가에 대하여는 연차수당이 지급되지 아니할 수 있습니다.</li>
<li>다만 위 지정일 외의 날짜에 사용하는 연차휴가는 종전과 같이 연차계를 제출하여 사용할 수 있으며, 지정일이 아직 도래하지 않은 경우에는 지정일 전까지 연차계를 제출하시기 바랍니다.</li>
</ol>
</div>
<h2>3. 안내 사항</h2>
<p>본 통지서는 귀하의 연차유급휴가 사용을 촉구하기 위한 것이며, 지정된 날짜에 연차휴가를 사용하거나 연차계를 제출하면 정상적으로 연차가 사용 처리됩니다. 궁금한 사항은 담당자에게 문의하여 주시기 바랍니다.</p>
${r.note ? `<div class="note"><b>추가 안내</b><br>${escHtml(r.note)}</div>` : ''}
<div class="spacer"></div>
<div class="foot"><div class="date">${escHtml(issuedKr)}</div><div class="company">${escHtml(company)} 대표이사 (직인)</div></div>
<div class="signrow"><div class="signcell">담당자: ${escHtml(approverName || '담당')} (서명 또는 날인)</div><div class="signcell">근로자 수신: ${escHtml(r.name || '')} (서명)</div></div>
<div class="qrbox">
  <div class="qrcol"><div class="qr">${qrSvgHtml}</div><div class="qrurl">${escHtml(appUrl)}</div></div>
  <div class="qrtxt">
    <div class="qrtitle">📱 휴대폰으로 지정일 확인·연차계 제출하는 방법</div>
    <div class="qrwho">성명 <b>${escHtml(r.name || '')}</b> &nbsp; 아이디 <b>${escHtml(r.user || r.name || '')}</b> &nbsp; 초기 비밀번호 <b>1234</b> <span class="hint">(본인이 바꿨다면 바꾼 비밀번호)</span></div>
    <div class="qrstep">① 휴대폰 <b>카메라</b>로 위 QR 코드를 비추고 <b>노란 링크</b>를 누르세요.</div>
    <div class="qrstep">② <b>아이디 · 비밀번호</b>로 로그인하세요.</div>
    <div class="qrstep">③ 지정일을 확인하고 <b>연차계를 제출</b>하세요!</div>
  </div>
</div>
</div></body></html>`;
}

// ---------- 마스킹/메일 본문 도우미 ----------
function mailWrapHtml(title, company, inner) {
  return `<!doctype html><html lang="ko"><body style="margin:0;padding:16px;background:#f1f5f9;font-family:'Gulim','굴림','Noto Sans KR','Malgun Gothic',sans-serif;color:#111">
<div style="max-width:640px;margin:0 auto;background:#fff;border:1px solid #cbd5e1;border-radius:12px;padding:20px">
<div style="font-size:12px;color:#475569;margin-bottom:6px">${escHtml(company || '')}</div>
<h2 style="margin:0 0 12px;font-size:19px">${escHtml(title)}</h2>
${inner}
<hr style="border:0;border-top:1px solid #e2e8f0;margin:16px 0">
<p style="font-size:12px;color:#475569;line-height:1.6;margin:0">🔒 보안 안내: 이 메일의 링크는 본인 확인용이며, 로그인한 본인(또는 관리자)만 서류를 열람·인쇄할 수 있습니다. 링크를 타인에게 공유하지 마세요. 링크가 열리지 않으면 위 주소로 접속해 본인 아이디로 로그인한 뒤 확인해 주세요.</p>
<p style="font-size:12px;color:#475569;margin:8px 0 0">본 메일은 발신 전용입니다.</p>
</div></body></html>`;
}

// ---------- 이메일 발송 (Resend API) ----------
async function buildMailDoc(db, env, docType, docId, origin) {
  const set = await settings(db);
  const base = String(origin || 'https://vacation-manager.workers.dev').replace(/\/+$/, '');
  if (docType === 'refusal') {
    const n = await db.prepare('SELECT * FROM refusal_notices WHERE id=?').bind(String(docId || '')).first();
    if (!n) return { status: 404, error: '노무수령거부통지서를 찾을 수 없습니다.' };
    const emp = await db.prepare('SELECT * FROM employees WHERE id=?').bind(n.emp_id).first();
    const promo = await db.prepare('SELECT * FROM promotions WHERE id=?').bind(n.promo_id).first();
    const dates = String(n.target_date || '').split(',').map(s => s.trim()).filter(Boolean);
    const to = (emp && emp.email) || '';
    const company = n.company || set.company || '회사';
    const subject = `[${company}] 노무수령거부통지서(근로제공 촉구) 안내 - ${n.name}님`;
    const printUrl = `${base}/api/refusal/${encodeURIComponent(n.id)}`;
    const list = dates.map(dt => `${dotDate(dt) || dt}`).join(', ');
    const inner = `<p style="font-size:14px;line-height:1.7">${escHtml(n.name)}님께,</p>
<p style="font-size:14px;line-height:1.7">「근로기준법」 제61조에 따라 「미사용 연차유급휴가 사용시기 지정 통보서」로 지정한 아래 날짜에 연차계가 제출되지 않아 <b>노무수령거부통지서</b>를 보내드립니다.</p>
<table style="border-collapse:collapse;width:100%;font-size:13.5px;margin:10px 0"><tr><th style="border:1px solid #94a3b8;background:#f1f5f9;padding:6px;width:32%" align="center">소속</th><td style="border:1px solid #94a3b8;padding:6px">${escHtml(company)}${n.building ? ' / ' + escHtml(n.building) : ''}</td></tr>
<tr><th style="border:1px solid #94a3b8;background:#f1f5f9;padding:6px" align="center">성명</th><td style="border:1px solid #94a3b8;padding:6px"><b>${escHtml(n.name)}</b></td></tr>
<tr><th style="border:1px solid #94a3b8;background:#f1f5f9;padding:6px" align="center">연차계 미제출 지정일</th><td style="border:1px solid #94a3b8;padding:6px"><b>${escHtml(list || '-')}</b></td></tr></table>
<p style="font-size:13.5px;line-height:1.7">지정된 사용일에 연차유급휴가를 사용하지 않으면 「근로기준법」 제61조에 따라 해당 연차유급휴가는 소멸되며 연차수당이 지급되지 않을 수 있습니다. 아직 지정일이 도래하지 않았다면 기한 전에 연차계를 제출해 주세요.</p>
<p style="margin:16px 0"><a href="${escHtml(printUrl)}" style="display:inline-block;background:#0369a1;color:#fff;text-decoration:none;padding:11px 18px;border-radius:8px;font-weight:700;font-size:14px">통지서 보기 · 인쇄 / PDF 저장</a></p>
<p style="font-size:12.5px;color:#475569;line-height:1.6">위 버튼을 누르면 로그인 화면이 나옵니다. 본인 아이디(${escHtml(n.user || n.name || '')})로 로그인하면 통지서를 보고 인쇄하거나 PDF로 저장할 수 있습니다. (서류 링크: ${escHtml(printUrl)})</p>`;
    const html = mailWrapHtml('노무수령거부통지서(근로제공 촉구) 안내', company, inner);
    const text = `[${company}] 노무수령거부통지서(근로제공 촉구) 안내 - ${n.name}님\n\n${n.name}님께,\n\n「근로기준법」 제61조에 따라 「미사용 연차유급휴가 사용시기 지정 통보서」로 지정한 아래 날짜에 연차계가 제출되지 않아 노무수령거부통지서를 보내드립니다.\n\n- 소속: ${company}${n.building ? ' / ' + n.building : ''}\n- 성명: ${n.name}\n- 연차계 미제출 지정일: ${list || '-'}\n\n지정된 사용일에 연차유급휴가를 사용하지 않으면 「근로기준법」 제61조에 따라 해당 연차유급휴가는 소멸되며 연차수당이 지급되지 않을 수 있습니다. 아직 지정일이 도래하지 않았다면 기한 전에 연차계를 제출해 주세요.\n\n▶ 통지서 보기·인쇄/PDF 저장: ${printUrl}\n(로그인 화면에서 본인 아이디 ${n.user || n.name || ''}로 로그인)\n\n🔒 보안 안내: 이 링크는 본인 확인용이며 로그인한 본인(또는 관리자)만 열 수 있습니다. 타인에게 공유하지 마세요.`;
    return { ok: true, docType: 'refusal', docId: n.id, title: '노무수령거부통지서', year: n.year, empId: n.emp_id, name: n.name, to, subject, html, text, printUrl, sentAt: n.sent_at || '', mailStatus: n.mail_status || '' };
  }
  if (docType === 'notice1' || docType === 'notice2') {
    const stage = docType === 'notice2' ? 2 : 1;
    const p = await db.prepare('SELECT * FROM promotions WHERE id=?').bind(String(docId || '')).first();
    if (!p) return { status: 404, error: '연차촉진 고지서를 찾을 수 없습니다.' };
    if (stage === 2 && !p.n2_saved_at) return { status: 404, error: '아직 작성되지 않은 2차 통보서입니다.' };
    if (stage === 1 && !p.n1_saved_at) return { status: 404, error: '아직 작성되지 않은 1차 촉구서입니다.' };
    const emp = await db.prepare('SELECT * FROM employees WHERE id=?').bind(p.emp_id).first();
    const to = (emp && emp.email) || '';
    const company = p.company || set.company || '회사';
    const printUrl = `${base}/api/notice/${encodeURIComponent(p.id)}?stage=${stage}`;
    const title = stage === 2 ? '미사용 연차유급휴가 사용시기 지정 통보서' : '연차유급휴가 사용 촉구서';
    const subject = `[${company}] ${title} 안내 - ${p.name}님`;
    const n2 = parseArr(p.n2_dates).map(d => `${dotDate(d.date)}${Number(d.days) === 0.5 ? '(반차)' : ''}`).join(', ');
    const n2Days = round2(parseArr(p.n2_dates).reduce((s, d) => s + (Number(d.days) || 1), 0));
    const inner = stage === 2
      ? `<p style="font-size:14px;line-height:1.7">${escHtml(p.name)}님께,</p>
<p style="font-size:14px;line-height:1.7">「근로기준법」 제61조 제1항 제2호에 따라 미사용 연차유급휴가의 사용시기를 아래와 같이 지정하여 통보하오니, 지정된 날짜에 연차휴가를 반드시 사용하시기 바랍니다.</p>
<table style="border-collapse:collapse;width:100%;font-size:13.5px;margin:10px 0"><tr><th style="border:1px solid #94a3b8;background:#f1f5f9;padding:6px;width:32%" align="center">소속</th><td style="border:1px solid #94a3b8;padding:6px">${escHtml(company)}${p.building ? ' / ' + escHtml(p.building) : ''}</td></tr>
<tr><th style="border:1px solid #94a3b8;background:#f1f5f9;padding:6px" align="center">성명</th><td style="border:1px solid #94a3b8;padding:6px"><b>${escHtml(p.name)}</b></td></tr>
<tr><th style="border:1px solid #94a3b8;background:#f1f5f9;padding:6px" align="center">지정 사용일</th><td style="border:1px solid #94a3b8;padding:6px"><b>${escHtml(n2 || '-')}</b> (${n2Days}일)</td></tr>
<tr><th style="border:1px solid #94a3b8;background:#f1f5f9;padding:6px" align="center">잔여 연차</th><td style="border:1px solid #94a3b8;padding:6px">${Number(p.remain) || 0}일</td></tr></table>
<p style="font-size:13.5px;line-height:1.7">지정된 날짜에 연차휴가를 사용하지 않은 경우 연차휴가가 소멸되더라도 미사용 연차휴가에 대한 수당은 지급되지 않음을 알려드립니다.</p>
<p style="margin:16px 0"><a href="${escHtml(printUrl)}" style="display:inline-block;background:#0369a1;color:#fff;text-decoration:none;padding:11px 18px;border-radius:8px;font-weight:700;font-size:14px">통보서 보기 · 인쇄 / PDF 저장</a></p>
<p style="font-size:12.5px;color:#475569;line-height:1.6">로그인 화면에서 본인 아이디(${escHtml(p.user || p.name || '')})로 로그인하면 통보서를 보고 인쇄하거나 PDF로 저장할 수 있습니다. (서류 링크: ${escHtml(printUrl)})</p>`
      : `<p style="font-size:14px;line-height:1.7">${escHtml(p.name)}님께,</p>
<p style="font-size:14px;line-height:1.7">「근로기준법」 제61조 제1항 제1호에 따라 미사용 연차유급휴가 일수를 알려드리오니, <b>${escHtml(p.n1_deadline ? dotDate(p.n1_deadline) : '')}까지</b> 사용시기를 정하여 회사에 통보하여 주시기 바랍니다.</p>
<table style="border-collapse:collapse;width:100%;font-size:13.5px;margin:10px 0"><tr><th style="border:1px solid #94a3b8;background:#f1f5f9;padding:6px;width:32%" align="center">미사용 연차</th><td style="border:1px solid #94a3b8;padding:6px"><b>${Number(p.remain) || 0}일</b></td></tr>
<tr><th style="border:1px solid #94a3b8;background:#f1f5f9;padding:6px" align="center">회신 기한</th><td style="border:1px solid #94a3b8;padding:6px">${escHtml(p.n1_deadline ? dotDate(p.n1_deadline) : '-')}</td></tr></table>
<p style="margin:16px 0"><a href="${escHtml(printUrl)}" style="display:inline-block;background:#0369a1;color:#fff;text-decoration:none;padding:11px 18px;border-radius:8px;font-weight:700;font-size:14px">촉구서 보기 · 인쇄 / PDF 저장</a></p>
<p style="font-size:12.5px;color:#475569;line-height:1.6">로그인 화면에서 본인 아이디(${escHtml(p.user || p.name || '')})로 로그인하면 촉구서를 확인하고 사용 예정일을 제출·서명할 수 있습니다.</p>`;
    const html = mailWrapHtml(title + ' 안내', company, inner);
    const plain = stage === 2
      ? `[${company}] ${title} 안내 - ${p.name}님\n\n- 소속: ${company}${p.building ? ' / ' + p.building : ''}\n- 성명: ${p.name}\n- 지정 사용일: ${n2 || '-'} (${n2Days}일)\n- 잔여 연차: ${Number(p.remain) || 0}일\n\n지정된 날짜에 연차휴가를 사용하지 않은 경우 연차휴가가 소멸되더라도 미사용 연차휴가에 대한 수당은 지급되지 않음을 알려드립니다.\n\n▶ 통보서 보기·인쇄/PDF 저장: ${printUrl}\n(본인 아이디 ${p.user || p.name || ''}로 로그인)\n\n🔒 보안 안내: 이 링크는 본인 확인용이며 로그인한 본인(또는 관리자)만 열 수 있습니다. 타인에게 공유하지 마세요.`
      : `[${company}] ${title} 안내 - ${p.name}님\n\n- 미사용 연차: ${Number(p.remain) || 0}일\n- 회신 기한: ${p.n1_deadline ? dotDate(p.n1_deadline) : '-'}\n\n「근로기준법」 제61조 제1항 제1호에 따라 미사용 연차유급휴가 사용시기를 회신 기한까지 통보하여 주시기 바랍니다.\n\n▶ 촉구서 보기·인쇄/PDF 저장: ${printUrl}\n(본인 아이디 ${p.user || p.name || ''}로 로그인)\n\n🔒 보안 안내: 이 링크는 본인 확인용이며 로그인한 본인(또는 관리자)만 열 수 있습니다. 타인에게 공유하지 마세요.`;
    return { ok: true, docType, docId: p.id, title, year: p.year, empId: p.emp_id, name: p.name, to, subject, html, text: plain, printUrl };
  }
  return { status: 400, error: '알 수 없는 문서 종류입니다. (refusal, notice1, notice2)' };
}
async function sendMailDoc(env, db, docType, docId, opts = {}) {
  if (!env.RESEND_API_KEY) return { blocked: true, status: 400, code: 'MAIL_NOT_CONFIGURED', error: MAIL_NOT_CONFIGURED_MSG };
  const doc = await buildMailDoc(db, env, docType, docId, opts.origin);
  if (doc.error) return { status: doc.status || 400, error: doc.error };
  const to = String(opts.to || doc.to || '').trim();
  if (!to) return { status: 400, code: 'NO_EMAIL', error: '직원 이메일에 주소가 없습니다. 명부에서 이메일을 먼저 입력해 주세요.', doc };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return { status: 400, code: 'BAD_EMAIL', error: '이메일 주소 형식이 올바르지 않습니다: ' + to, doc };
  const set = await settings(db);
  const from = env.MAIL_FROM || set.mailFrom || '';
  if (!from) return { status: 400, code: 'MAIL_FROM_MISSING', error: '발신자 주소(MAIL_FROM)가 설정되지 않았습니다. 이메일 발송 탭에서 발신자 주소를 저장하거나 Worker 환경변수 MAIL_FROM을 넣어 주세요.', doc };
  const now = new Date().toISOString();
  const logId = crypto.randomUUID();
  let resp, data = {};
  try {
    resp = await fetch('https://api.resend.com/emails', { method: 'POST',
      headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [to], subject: doc.subject, html: doc.html }) });
    data = await resp.json().catch(() => ({}));
  } catch (e) { resp = { ok: false, status: 0 }; data = { message: e.message || '네트워크 오류' }; }
  if (!resp.ok) {
    const emsg = String(data.message || data.error || ('HTTP ' + resp.status)).slice(0, 300);
    await db.prepare('INSERT INTO mail_logs(id,year,emp_id,to_email,doc_type,doc_id,subject,status,provider,provider_id,error,sent_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(logId, doc.year || '', doc.empId || '', to, docType, docId, doc.subject, '실패', 'Resend', '', emsg, now).run();
    if (docType === 'refusal') await db.prepare("UPDATE refusal_notices SET mail_status='실패',mail_error=? WHERE id=?").bind(emsg, docId).run();
    return { status: 502, code: 'SEND_FAILED', error: '이메일 발송 실패: ' + emsg, doc };
  }
  const pid = String(data.id || '');
  await db.prepare('INSERT INTO mail_logs(id,year,emp_id,to_email,doc_type,doc_id,subject,status,provider,provider_id,error,sent_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(logId, doc.year || '', doc.empId || '', to, docType, docId, doc.subject, '발송완료', 'Resend', pid, '', now).run();
  if (docType === 'refusal') await db.prepare("UPDATE refusal_notices SET sent_at=?,mail_status='발송완료',mail_error='',status='발송완료' WHERE id=?").bind(now, docId).run();
  return { ok: true, id: logId, providerId: pid, to, subject: doc.subject, sentAt: now, doc };
}

// ---------- 명부 엑셀 일괄 동기화 (dryRun 미리보기 / commit 반영, 구버전 8열 호환) ----------
function normDateStr(v) {
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'number' && isFinite(v)) {
    if (v > 1000000) { // 20260101 같은 숫자
      const s = String(Math.round(v)); if (s.length === 8) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
    }
    if (v > 20000 && v < 90000) { // 엑셀 시리얼 날짜
      const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
      return d.toISOString().slice(0, 10);
    }
    return String(v);
  }
  if (v instanceof Date && !isNaN(v)) return v.toISOString().slice(0, 10);
  const s = String(v).trim();
  let m = s.match(/^(\d{4})[.\-\/년]?\s*(\d{1,2})[.\-\/월]?\s*(\d{1,2})일?$/);
  if (m) return `${m[1]}-${('0' + m[2]).slice(-2)}-${('0' + m[3]).slice(-2)}`;
  m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return s;
}
const numFromCell = v => {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(String(v).replace(/[^0-9.\-]/g, ''));
  return isFinite(n) ? Math.round(n * 100) / 100 : 0;
};
// 주민등록번호(뒷자리) 보호: 앞 6자리만 생년월일로 추출하고 뒷자리는 버린다. 13자리 전체는 DB·로그·백업에 남기지 않는다.
function ymdFromYyMmDd(yy, mm, dd) {
  const y2 = Number(yy), m = Number(mm), d = Number(dd);
  if (!(y2 >= 0 && y2 <= 99 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return '';
  const cy = Number(kstToday().slice(2, 4));
  const year = y2 > cy + 1 ? 1900 + y2 : 2000 + y2;
  const ymd = `${year}-${('0' + m).slice(-2)}-${('0' + d).slice(-2)}`;
  const chk = new Date(ymd + 'T00:00:00Z');
  if (isNaN(chk) || chk.toISOString().slice(0, 10) !== ymd) return '';
  return ymd;
}
function normBirthDate(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  // 1) 이미 YYYY-MM-DD / YYYY.MM.DD / YYYYMMDD 등
  const full = normDateStr(s);
  if (isYmd(full)) return full;
  // 2) YYMMDD 또는 YYMMDD-******* / YYMMDD-1234567 (주민번호 앞 6자리 + 뒷자리) → 앞 6자리만 사용
  let m = s.match(/^(\d{2})(\d{2})(\d{2})(?:[- ]?[0-9*]{1,7})?$/);
  if (m) return ymdFromYyMmDd(m[1], m[2], m[3]);
  // 3) 13자리 연속 숫자(YYMMDD1234567) → 앞 6자리만
  m = s.match(/^(\d{6})\d{7}$/);
  if (m) return ymdFromYyMmDd(m[1].slice(0, 2), m[1].slice(2, 4), m[1].slice(4, 6));
  return '';
}
// 자유 입력 칸에 주민등록번호가 섞여 들어오면 뒷자리를 마스킹한다 (뒷자리 저장 금지)
const maskRrnText = v => String(v ?? '').replace(/(\d{2})(\d{2})(\d{2})[- ]?\d{7}/g, '$1$2$3-*******');
const SYNC_FIELDS = [
  { key: 'company', col: 'company', label: '사업장(회사명)', type: 'company' },
  { key: 'dept', col: 'dept', label: '부서', type: 'text' },
  { key: 'pos', col: 'pos', label: '직무(직책)', type: 'text' },
  { key: 'region', col: 'region', label: '지역', type: 'text' },
  { key: 'building', col: 'building', label: '건물명', type: 'text' },
  { key: 'hireDate', col: 'hire_date', label: '입사일', type: 'date' },
  { key: 'email', col: 'email', label: '이메일', type: 'text' },
  { key: 'phone', col: 'phone', label: '연락처', type: 'text' },
  { key: 'workType', col: 'work_type', label: '고용형태', type: 'text' },
  { key: 'contractStart', col: 'contract_start', label: '계약시작일', type: 'date' },
  { key: 'contractEnd', col: 'contract_end', label: '계약종료일', type: 'date' },
  { key: 'workHoursLabel', col: 'work_hours_label', label: '근로시간', type: 'text' },
  { key: 'workHours', col: 'work_hours', label: '근무시간', type: 'text' },
  { key: 'workDays', col: 'work_days', label: '근무요일', type: 'text' },
  { key: 'basePay', col: 'base_pay', label: '급여(기본급)', type: 'num' },
  { key: 'mealPay', col: 'meal_pay', label: '식대', type: 'num' },
  { key: 'otherPay', col: 'other_pay', label: '기타수당', type: 'num' },
  { key: 'payDay', col: 'pay_day', label: '급여지급일', type: 'text' },
  { key: 'address', col: 'address', label: '주소', type: 'text' },
  { key: 'birthDate', col: 'birth_date', label: '생년월일', type: 'date' },
  { key: 'total', col: 'total', label: '총 연차', type: 'num' },
  { key: 'used', col: 'used_base', label: '사용(기초)', type: 'num' },
  { key: 'promoExempt', col: 'promo_exempt', label: '예외 구분', type: 'text' },
  { key: 'memo', col: 'memo', label: '기타사항(비고)', type: 'text' },
];
const SYNC_COL_WHITELIST = new Set([...SYNC_FIELDS.map(f => f.col), 'status', 'resign_date']);
const TEXT_SYNC_KEYS = new Set(SYNC_FIELDS.filter(f => f.type === 'text').map(f => f.key).concat(['name']));
function normSyncRow(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  // 헤더 이름 정규화: 공백 제거 + 괄호 설명 제거 (예: '생년월일(주민번호 앞자리)' → '생년월일')
  const normKey = k => { let s = String(k ?? '').replace(/\s+/g, ''); s = s.replace(/\(.*\)$/, ''); return s; };
  const lookup = {};
  for (const k of Object.keys(r)) { const nk = normKey(k); if (!(nk in lookup) || lookup[nk] === '') lookup[nk] = r[k]; }
  const pick = (...keys) => { for (const k of keys) { const nk = normKey(k); if (lookup[nk] !== undefined && lookup[nk] !== null) return lookup[nk]; } return undefined; };
  const out = {};
  const name = pick('name', '이름', '성명', '근로자명');
  out.name = normName(name || '');
  const uid = pick('userId', 'user', '아이디');
  if (uid !== undefined) out.userId = normName(uid);
  const map = {
    company: ['company', '사업장', '회사명', '소속'], dept: ['dept', '부서'], pos: ['pos', '직무', '직책', '직위', '직급'],
    region: ['region', '지역'], building: ['building', '건물명'],
    hireDate: ['hireDate', 'hire_date', '입사일', '입사일자'], resignDate: ['resignDate', 'resign_date', '퇴사일', '퇴사일자'],
    email: ['email', '이메일', '이메일주소', '메일'], phone: ['phone', '연락처', '전화번호', '휴대폰', '휴대전화'],
    workType: ['workType', 'work_type', '고용형태'], contractStart: ['contractStart', '계약시작일'], contractEnd: ['contractEnd', '계약종료일'],
    workHoursLabel: ['workHoursLabel', 'work_hours_label', '근로시간'], workHours: ['workHours', 'work_hours', '근무시간'], workDays: ['workDays', '근무요일'],
    basePay: ['basePay', '급여', '기본급', '월급여'], mealPay: ['mealPay', '식대'], otherPay: ['otherPay', '기타수당'], payDay: ['payDay', '급여지급일'],
    address: ['address', '주소'], birthDate: ['birthDate', '생년월일'],
    total: ['total', '총 연차', '총연차', '발생연차', '총 발생연차', '총일수'],
    used: ['used', 'usedBase', '사용', '사용연차', '사용일수'], memo: ['memo', '기타사항', '비고', '메모'], promoExempt: ['promoExempt', '예외', '예외구분'],
  };
  for (const [key, aliases] of Object.entries(map)) {
    const v = pick(...aliases);
    if (v === undefined) continue;
    if (key === 'birthDate') {
      // 생년월일 칸에 주민등록번호(13자리)가 들어 있어도 앞 6자리만 생년월일로 남기고 뒷자리는 버린다
      out.birthDate = normBirthDate(v);
    } else if (TEXT_SYNC_KEYS.has(key)) {
      out[key] = maskRrnText(String(v ?? '').trim());
    } else {
      out[key] = v;
    }
  }
  // 주민번호 열: 앞 6자리만 생년월일로 추출, 뒷자리는 즉시 폐기(반환 객체에 남기지 않음)
  const rrnCol = pick('rrn', '주민번호', '주민등록번호', 'residentNo');
  if (rrnCol !== undefined && rrnCol !== null && String(rrnCol).trim() !== '' && !out.birthDate) {
    const nb = normBirthDate(rrnCol);
    if (nb) out.birthDate = nb;
  }
  return out;
}
async function runEmployeeSync(db, p, actor) {
  const dryRun = !(p.commit === true || p.dryRun === false);
  // 빈 칸 유지(기본 ON): 엑셀에서 비어 있는 셀은 기존 DB 값을 지우지 않는다. 의도적으로 지울 때만 keepBlank:false
  const keepBlank = p.keepBlank !== false;
  const year = String(p.year || kstToday().slice(0, 4));
  if (!Array.isArray(p.rows) || !p.rows.length) return { status: 400, error: '동기화할 엑셀 행(rows)이 없습니다.' };
  if (p.rows.length > 5000) return { status: 400, error: '한 번에 5000행까지 동기화할 수 있습니다.' };
  const rawRows = p.rows.map(normSyncRow);
  const { results: all } = await db.prepare('SELECT * FROM employees WHERE active=1').all();
  const { results: usedRows } = await db.prepare("SELECT emp_id, COALESCE(SUM(days),0) used FROM requests WHERE status='승인완료' AND kind<>'휴가취소' AND substr(start,1,4)=? GROUP BY emp_id").bind(year).all();
  const approvedMap = {};
  for (const u of usedRows) approvedMap[String(u.emp_id)] = round2(u.used);
  const byUser = {}, byNameComp = {}, byName = {};
  for (const e of all) {
    byUser[e.user] = e;
    const k = normName(e.name) + '|' + fullCompany(e.company);
    (byNameComp[k] = byNameComp[k] || []).push(e);
    (byName[normName(e.name)] = byName[normName(e.name)] || []).push(e);
  }
  const matchedIds = new Set();
  const added = [], changed = [], resigned = [], unchanged = [], ambiguous = [], warnings = [];
  const ops = [];
  const takenUsers = new Set(all.map(e => e.user)); takenUsers.add('admin');
  const nameCounts = {};
  for (const r of rawRows) if (r.name) nameCounts[r.name] = (nameCounts[r.name] || 0) + 1;
  let idx = 0;
  for (const r of rawRows) {
    idx++;
    if (!r.name) { warnings.push(`${idx}번 행: 성명이 비어 있어 건너뜁니다.`); continue; }
    let emp = null;
    if (r.userId && byUser[r.userId] && !matchedIds.has(byUser[r.userId].id)) emp = byUser[r.userId];
    if (!emp) {
      // 성명+회사명 매칭. 회사명이 빈 칸(부분 업데이트)이거나 일치하는 회사가 없으면 성명으로 찾는다(동명이인은 아래에서 확인 필요로 보류)
      let cands;
      const compGiven = r.company !== undefined && String(r.company).trim() !== '';
      if (compGiven) {
        cands = (byNameComp[r.name + '|' + fullCompany(r.company)] || []).filter(e => !matchedIds.has(e.id));
        if (!cands.length) {
          const byN = (byName[r.name] || []).filter(e => !matchedIds.has(e.id));
          if (byN.length === 1) cands = byN;
        }
      } else {
        cands = (byName[r.name] || []).filter(e => !matchedIds.has(e.id));
      }
      if (cands.length > 1) {
        const sc = e => ((e.dept || '') === String(r.dept ?? '') && r.dept !== undefined ? 2 : 0) + ((e.pos || '') === String(r.pos ?? '') && r.pos !== undefined ? 1 : 0) + ((e.region || '') === String(r.region ?? '') && r.region !== undefined ? 1 : 0) + ((e.building || '') === String(r.building ?? '') && r.building !== undefined ? 1 : 0);
        const ranked = cands.map(e => ({ e, s: sc(e) })).sort((a, b) => b.s - a.s);
        const top = ranked.filter(x => x.s === ranked[0].s);
        if (top.length === 1 && ranked[0].s > 0) cands = [top[0].e];
        else { ambiguous.push({ row: idx, name: r.name, company: fullCompany(r.company || ''), candidates: cands.map(e => e.user) }); continue; }
      }
      if (cands.length === 1) emp = cands[0];
    }
    if (emp) {
      if (matchedIds.has(emp.id)) { warnings.push(`${emp.name}(${emp.user}) 중복 행(${idx}번 행)은 건너뜁니다.`); continue; }
      matchedIds.add(emp.id);
      const changes = [], apply = {};
      for (const f of SYNC_FIELDS) {
        const v = r[f.key];
        if (v === undefined) continue;
        const blank = v === null || String(v).trim() === '';
        // 부분 업데이트: 빈 칸은 기존 값을 그대로 둔다 (기본). keepBlank:false 일 때만 빈 값으로 지운다.
        if (blank && keepBlank) continue;
        let nv;
        if (f.type === 'company') nv = blank ? '' : fullCompany(v);
        else if (f.type === 'date') nv = blank ? '' : (f.key === 'birthDate' ? normBirthDate(v) : normDateStr(v));
        else if (f.type === 'num') nv = blank ? 0 : (f.key === 'used' ? Math.max(0, round2(numFromCell(v) - (approvedMap[String(emp.id)] || 0))) : numFromCell(v));
        else if (f.key === 'promoExempt') nv = PROMO_EXEMPT.includes(String(v).trim()) ? String(v).trim() : '';
        else nv = String(v ?? '').trim();
        if (f.type === 'date' && nv && !isYmd(nv)) { warnings.push(`${emp.name}: ${f.label} 값 '${v}'은 날짜 형식이 아니라 건너뜁니다.`); continue; }
        if (f.key === 'email' && nv && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nv)) { warnings.push(`${emp.name}: 이메일 '${nv}' 형식이 올바르지 않아 건너뜁니다.`); continue; }
        const ov = f.type === 'num' ? (Number(emp[f.col]) || 0) : String(emp[f.col] ?? '');
        const cmpNv = f.type === 'num' ? (Number(nv) || 0) : String(nv);
        if (String(ov) !== String(cmpNv)) {
          changes.push({ field: f.key, col: f.col, label: f.label, from: f.type === 'num' ? (Number(emp[f.col]) || 0) : ov, to: cmpNv });
          apply[f.col] = cmpNv;
        }
      }
      if (r.resignDate !== undefined && String(r.resignDate).trim() !== '') {
        const rd = normDateStr(r.resignDate);
        if (!isYmd(rd)) warnings.push(`${emp.name}: 퇴사일 값 '${r.resignDate}'은 날짜 형식이 아니라 건너뜁니다.`);
        else if (emp.status !== 'resigned' || String(emp.resign_date || '') !== rd) {
          changes.push({ field: 'resignDate', col: 'resign_date', label: '퇴사 처리', from: emp.status === 'resigned' ? (emp.resign_date || '') : '재직', to: rd + ' (퇴사)' });
          apply.resign_date = rd; apply.status = 'resigned';
        }
      }
      if (!changes.length) { unchanged.push({ id: emp.id, userId: emp.user, name: emp.name }); continue; }
      if (apply.status === 'resigned') resigned.push({ id: emp.id, userId: emp.user, name: emp.name, company: fullCompany(emp.company), source: 'file', resignDate: apply.resign_date, changes });
      else changed.push({ id: emp.id, userId: emp.user, name: emp.name, company: fullCompany(emp.company), changes });
      ops.push({ type: 'update', id: emp.id, apply });
    } else {
      let user = r.userId || '';
      if (!user || takenUsers.has(user)) user = makeNameId(r.name, takenUsers, nameCounts[r.name] > 1);
      takenUsers.add(user);
      const rec = {
        name: r.name, user, company: fullCompany(r.company || ''),
        dept: r.dept !== undefined ? String(r.dept).trim() : '', pos: r.pos !== undefined ? String(r.pos).trim() : '',
        region: r.region !== undefined ? String(r.region).trim() : '', building: r.building !== undefined ? String(r.building).trim() : '',
        hire_date: r.hireDate !== undefined && isYmd(normDateStr(r.hireDate)) ? normDateStr(r.hireDate) : '',
        resign_date: r.resignDate !== undefined && isYmd(normDateStr(r.resignDate)) ? normDateStr(r.resignDate) : '',
        status: r.resignDate !== undefined && isYmd(normDateStr(r.resignDate)) ? 'resigned' : 'active',
        email: r.email !== undefined && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(r.email).trim()) ? String(r.email).trim() : '',
        phone: r.phone !== undefined ? String(r.phone).trim() : '',
        work_type: r.workType !== undefined ? String(r.workType).trim() : '',
        contract_start: r.contractStart !== undefined && isYmd(normDateStr(r.contractStart)) ? normDateStr(r.contractStart) : '',
        contract_end: r.contractEnd !== undefined && isYmd(normDateStr(r.contractEnd)) ? normDateStr(r.contractEnd) : '',
        work_hours: r.workHours !== undefined ? String(r.workHours).trim() : '',
        work_hours_label: r.workHoursLabel !== undefined ? String(r.workHoursLabel).trim() : '',
        work_days: r.workDays !== undefined ? String(r.workDays).trim() : '',
        base_pay: r.basePay !== undefined ? numFromCell(r.basePay) : 0,
        meal_pay: r.mealPay !== undefined ? numFromCell(r.mealPay) : 0,
        other_pay: r.otherPay !== undefined ? numFromCell(r.otherPay) : 0,
        pay_day: r.payDay !== undefined ? String(r.payDay).trim() : '',
        address: r.address !== undefined ? String(r.address).trim() : '',
        birth_date: r.birthDate !== undefined ? (normBirthDate(r.birthDate) || '') : '',
        memo: r.memo !== undefined ? String(r.memo).trim() : '',
        total: r.total !== undefined ? numFromCell(r.total) : 0,
        used_base: r.used !== undefined ? Math.max(0, numFromCell(r.used)) : 0,
        promo_exempt: r.promoExempt !== undefined && PROMO_EXEMPT.includes(String(r.promoExempt).trim()) ? String(r.promoExempt).trim() : '',
      };
      added.push({ name: rec.name, userId: rec.user, company: rec.company, dept: rec.dept, pos: rec.pos, email: rec.email, hireDate: rec.hire_date, total: rec.total });
      ops.push({ type: 'insert', rec });
    }
  }
  // 옵션: 파일에 없는 재직 직원을 퇴사 처리 (동명이인으로 확인이 필요한 직원은 제외)
  const missing = [];
  if (p.resignMissing) {
    const ambIds = new Set();
    for (const a of ambiguous) for (const u of a.candidates) { const e = byUser[u]; if (e) ambIds.add(e.id); }
    const rd = isYmd(normDateStr(p.resignMissingDate)) ? normDateStr(p.resignMissingDate) : kstToday();
    for (const e of all) {
      if ((e.status || 'active') === 'resigned' || matchedIds.has(e.id) || ambIds.has(e.id)) continue;
      missing.push({ id: e.id, userId: e.user, name: e.name, company: fullCompany(e.company) });
      resigned.push({ id: e.id, userId: e.user, name: e.name, company: fullCompany(e.company), source: 'missing', resignDate: rd, changes: [{ field: 'resignDate', col: 'resign_date', label: '퇴사 처리', from: '재직', to: rd + ' (퇴사 · 파일에 없음)' }] });
      ops.push({ type: 'update', id: e.id, apply: { resign_date: rd, status: 'resigned' } });
    }
  }
  const summary = { total: rawRows.length, added: added.length, changed: changed.length, resigned: resigned.length, unchanged: unchanged.length, ambiguous: ambiguous.length, missing: missing.length, keepBlank, warnings: warnings.slice(0, 30) };
  let committed = false;
  if (!dryRun) {
    if (p.confirm !== true && p.dryRun !== false) return { status: 400, error: '반영하려면 confirm:true 를 함께 보내 주세요.' };
    const stmts = [];
    let batchSalt = '', batchHash = '';
    for (const op of ops) {
      if (op.type === 'update') {
        const cols = Object.keys(op.apply).filter(c => SYNC_COL_WHITELIST.has(c));
        if (!cols.length) continue;
        stmts.push(db.prepare(`UPDATE employees SET ${cols.map(c => c + '=?').join(',')} WHERE id=?`).bind(...cols.map(c => op.apply[c]), op.id));
      } else if (op.type === 'insert') {
        if (!batchHash) { batchSalt = randHex(); batchHash = await hashPw(batchSalt, INITIAL_PW); }
        const rec = op.rec;
        stmts.push(db.prepare(`INSERT INTO employees(id,user,name,company,dept,pos,total,used_base,pw_hash,salt,must_change,active,is_admin,region,building,hire_date,promo_exempt,resign_date,status,
          email,phone,work_type,contract_start,contract_end,work_hours,work_hours_label,work_days,base_pay,meal_pay,other_pay,pay_day,address,birth_date,memo)
          VALUES(?,?,?,?,?,?,?,?,?,?,1,1,0,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .bind(crypto.randomUUID(), rec.user, rec.name, rec.company, rec.dept, rec.pos, rec.total, rec.used_base, batchHash, batchSalt,
            rec.region, rec.building, rec.hire_date, rec.promo_exempt, rec.resign_date, rec.status,
            rec.email, rec.phone, rec.work_type, rec.contract_start, rec.contract_end, rec.work_hours, rec.work_hours_label, rec.work_days, rec.base_pay, rec.meal_pay, rec.other_pay, rec.pay_day, rec.address, rec.birth_date, rec.memo));
      }
    }
    const now = new Date().toISOString();
    stmts.push(db.prepare('INSERT INTO sync_logs(id,at,source,actor,added,updated,resigned,unchanged,detail) VALUES(?,?,?,?,?,?,?,?,?)')
      .bind(crypto.randomUUID(), now, String(p.source || 'excel').slice(0, 20), String(actor || '').slice(0, 60), added.length, changed.length, resigned.length, unchanged.length,
        JSON.stringify({ fileName: String(p.fileName || '').slice(0, 200), year, dryRun: false }).slice(0, 500)));
    if (typeof db.batch === 'function') await db.batch(stmts);
    else for (const s of stmts) await s.run();
    committed = true;
    const yrs = new Set([year, kstToday().slice(0, 4)]);
    for (const r of resigned) if (r.resignDate) yrs.add(String(r.resignDate).slice(0, 4));
    for (const y of yrs) await syncPromotions(db, y);
  }
  const hist = await db.prepare('SELECT * FROM sync_logs ORDER BY at DESC LIMIT 15').all();
  return { ok: true, dryRun, committed, year, keepBlank, summary, added, changed, resigned, unchanged, ambiguous, missing,
    warnings: warnings.slice(0, 30), history: hist.results || [], at: new Date().toISOString() };
}

// ---------- 10월(2차) 사용일 랜덤 자동 지정 도우미 ----------
function cryptoShuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
    const t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a;
}
function normalizeAssignRange(p, year) {
  const Y = String(year);
  const startDate = isYmd(p.startDate) ? p.startDate : `${Y}-10-31`;
  const endDate = isYmd(p.endDate) ? p.endDate : `${Y}-12-31`;
  if (startDate > endDate) return { error: '지정 기간의 시작일이 종료일보다 늦습니다.' };
  if (startDate.slice(0, 4) !== Y || endDate.slice(0, 4) !== Y) return { error: `지정 기간은 대상 연도(${Y}) 안의 날짜여야 합니다.` };
  const rawH = Array.isArray(p.holidays) ? p.holidays : (typeof p.holidays === 'string' ? p.holidays.split(/[\n,]/) : []);
  const holidays = [];
  for (const h of rawH) {
    const m = String(h || '').trim().match(/(\d{4})?[-./]?(\d{1,2})[-./](\d{1,2})/);
    if (!m) continue;
    const y = m[1] || Y; const ymd = `${y}-${('0' + m[2]).slice(-2)}-${('0' + m[3]).slice(-2)}`;
    if (isYmd(ymd) && !holidays.includes(ymd)) holidays.push(ymd);
  }
  return { startDate, endDate, holidays, excludeWeekends: p.excludeWeekends !== false };
}
function assignableWeekdays(range) {
  const hset = new Set(range.holidays);
  const out = [];
  let d = range.startDate, guard = 0;
  while (d <= range.endDate && guard < 4000) {
    const w = new Date(d + 'T00:00:00Z').getUTCDay();
    if (!(range.excludeWeekends && (w === 0 || w === 6)) && !hset.has(d)) out.push(d);
    d = addDays(d, 1); guard++;
  }
  return out;
}

// ---------- 노무수령거부통지서 대상 자동 판정 (지정일에 연차계가 없으면 미제출) ----------
async function refusalDataFor(db, year, todayArg) {
  const today = todayArg || kstToday();
  const Y = String(year || today.slice(0, 4));
  await syncPromotions(db, Y);
  const { results: rows } = await db.prepare('SELECT * FROM promotions WHERE year=?').bind(Y).all();
  const { results: reqs } = await db.prepare("SELECT * FROM requests WHERE status IN ('대기','승인완료','담당승인') AND kind<>'휴가취소' AND substr(start,1,4)=?").bind(Y).all();
  const { results: notices } = await db.prepare('SELECT * FROM refusal_notices WHERE year=?').bind(Y).all();
  const { results: emps } = await db.prepare('SELECT id, email FROM employees WHERE active=1').all();
  const emailByEmp = {};
  for (const e of emps) emailByEmp[String(e.id)] = e.email || '';
  const byPromo = {};
  for (const n of notices) byPromo[String(n.promo_id)] = n;
  const items = [];
  for (const r of rows) {
    const p = promoPublic(r, today);
    if (p.resigned || isExemptVal(p.exempt) || !p.n2SavedAt) continue;
    const dates = p.n2Dates.map(d => {
      const req = reqs.find(q => String(q.emp_id) === String(r.emp_id) && q.start <= d.date && d.date <= q.end);
      return { date: d.date, days: d.days, submitted: !!req, reqStatus: req ? req.status : '', reqId: req ? req.id : '' };
    });
    const missed = dates.filter(d => !d.submitted);
    const submitted = dates.filter(d => d.submitted);
    const n = byPromo[String(r.id)] || null;
    const notice = n ? { id: n.id, status: n.status || '발행완료', issuedAt: n.issued_at || '', sentAt: n.sent_at || '', mailStatus: n.mail_status || '', mailError: n.mail_error || '', targetDate: n.target_date || '', note: n.note || '', url: '/api/refusal/' + n.id } : null;
    const status = notice ? (notice.sentAt ? '발송완료' : (notice.status || '발행완료')) : (missed.length ? '미제출' : '제출완료');
    const impendingDates = missed.filter(d => d.date <= addDays(today, 7));
    items.push({
      promoId: r.id, empId: r.emp_id, user: p.user, name: p.name, company: p.company, dept: p.dept, pos: p.pos, region: p.region, building: p.building,
      remain: p.remain, n2Date: p.n2Date, n2SavedAt: p.n2SavedAt,
      dates, missedDates: missed.map(d => d.date), submittedDates: submitted.map(d => d.date), missedDays: round2(missed.reduce((s, d) => s + d.days, 0)),
      notice, status, impending: impendingDates.length > 0, impendingDates: impendingDates.map(d => d.date),
      email: emailByEmp[String(r.emp_id)] || '', emailMissing: !emailByEmp[String(r.emp_id)],
    });
  }
  items.sort((a, b) => String(a.region).localeCompare(String(b.region), 'ko') || String(a.building).localeCompare(String(b.building), 'ko') || String(a.name).localeCompare(String(b.name), 'ko'));
  const summary = {
    total: items.length,
    complete: items.filter(i => !i.missedDates.length).length,
    missed: items.filter(i => i.missedDates.length > 0).length,
    impending: items.filter(i => i.impending).length,
    issued: items.filter(i => i.notice && !i.notice.sentAt).length,
    sent: items.filter(i => i.notice && i.notice.sentAt).length,
    emailMissing: items.filter(i => i.emailMissing && i.missedDates.length > 0).length,
  };
  const cy = Number(today.slice(0, 4));
  const years = [...new Set([String(cy + 1), String(cy), String(cy - 1), Y])].sort().reverse();
  return { ok: true, year: Y, today, items, summary, years };
}

// 확장 명부 템플릿 내려받기: 현재 DB 직원(재직·퇴사)을 확장 컬럼으로 내보낸다.
// '사용' 칸 = 기초 사용일수 + 그 해 승인완료 사용일수 (화면의 사용 연차와 같음)
// 표준 확장 명부 템플릿: 사용자가 실제로 쓰는 명부 엑셀 열 순서를 따른다.
// (사업장·지역·건물명·직무·이름·생년월일(주민번호 앞자리)·연락처·입사일·퇴사일·근로시간·근무시간·급여·주소·이메일·기타사항 + 아이디·총 연차·사용·남은 일수)
// 뒤쪽 추가 열은 근로계약서 자동 작성에 쓰는 관리 항목이다.
const TEMPLATE_COLUMNS = ['사업장', '지역', '건물명', '직무', '이름', '생년월일(주민번호 앞자리)', '연락처', '입사일', '퇴사일', '근로시간', '근무시간', '급여',
  '주소', '이메일', '기타사항', '아이디', '총 연차', '사용', '남은 일수',
  '고용형태', '계약시작일', '계약종료일', '근무요일', '식대', '기타수당', '급여지급일', '부서'];
async function buildEmployeesTemplate(db, yearArg) {
  const year = String(yearArg || kstToday().slice(0, 4));
  const { results: emps } = await db.prepare('SELECT * FROM employees WHERE active=1 ORDER BY user').all();
  const { results: usedRows } = await db.prepare("SELECT emp_id, COALESCE(SUM(days),0) used FROM requests WHERE status='승인완료' AND kind<>'휴가취소' AND substr(start,1,4)=? GROUP BY emp_id").bind(year).all();
  const approved = {};
  for (const u of usedRows) approved[String(u.emp_id)] = round2(u.used);
  const rows = emps.map(e => {
    const base = Number(e.used_base) || 0;
    const usedTotal = round2(base + (approved[String(e.id)] || 0));
    const total = Number(e.total) || 0;
    return { '사업장': fullCompany(e.company), '지역': e.region || '', '건물명': e.building || '', '직무': e.pos || '', '이름': e.name || '',
      '생년월일(주민번호 앞자리)': e.birth_date || '', '연락처': e.phone || '', '입사일': e.hire_date || '', '퇴사일': e.resign_date || '',
      '근로시간': e.work_hours_label || '', '근무시간': e.work_hours || '', '급여': Number(e.base_pay) || 0,
      '주소': e.address || '', '이메일': e.email || '', '기타사항': e.memo || '',
      '아이디': e.user || '', '총 연차': total, '사용': usedTotal, '남은 일수': round2(total - usedTotal),
      '고용형태': e.work_type || '', '계약시작일': e.contract_start || '', '계약종료일': e.contract_end || '', '근무요일': e.work_days || '',
      '식대': Number(e.meal_pay) || 0, '기타수당': Number(e.other_pay) || 0, '급여지급일': e.pay_day || '', '부서': e.dept || '' };
  });
  return { ok: true, year, columns: TEMPLATE_COLUMNS, rows };
}

// ---------- 관리자 전체 백업 / 복원 ----------
const BACKUP_FORMAT = 'vacation-manager-backup';
const BACKUP_VERSION = 3;
// 비밀 인증정보·임시 값: 백업에 넣지 않고 복원해도 현재 값을 유지한다.
const BACKUP_EXCLUDED_SETTINGS = ['adminSalt', 'adminPwHash', 'vapidPriv', 'vapidPub', 'lastBackupAt', 'lastRestoreAt', 'syncApiKeyHash'];
const BACKUP_EXCLUDED_TABLES = ['devices', 'sessions'];
const BACKUP_COLUMNS = {
  employees: ['id', 'user', 'name', 'company', 'dept', 'pos', 'total', 'used_base', 'pw_hash', 'salt', 'must_change', 'active', 'is_admin', 'region', 'building', 'hire_date', 'promo_exempt', 'resign_date', 'status',
    'email', 'phone', 'work_type', 'contract_start', 'contract_end', 'work_hours', 'work_hours_label', 'work_days', 'base_pay', 'meal_pay', 'other_pay', 'pay_day', 'address', 'birth_date', 'memo'],
  requests: ['id', 'emp_id', 'user', 'name', 'company', 'dept', 'pos', 'kind', 'etc', 'start', 'end', 'days', 'reason', 'evidence', 'status', 'reject_reason', 'created_at', 'decided_at', 'attachment_key', 'attachment_name', 'cancel_of'],
  promotions: ['id', 'year', 'emp_id', 'user', 'name', 'company', 'dept', 'pos', 'region', 'building', 'hire_date', 'total', 'used', 'remain', 'exempt', 'exempt_auto', 'exempt_note', 'emp_status', 'resign_date', 'n1_date', 'n1_deadline', 'n1_note', 'n1_saved_at', 'plan_dates', 'plan_note', 'plan_name', 'plan_sign', 'plan_sign_img', 'plan_submitted_at', 'n2_date', 'n2_dates', 'n2_note', 'n2_saved_at', 'ack_name', 'ack_sign', 'ack_sign_img', 'ack_submitted_at', 'created_at', 'updated_at'],
  contracts: ['id', 'emp_id', 'year', 'template_type', 'data_json', 'status', 'created_at', 'updated_at'],
  refusal_notices: ['id', 'year', 'promo_id', 'emp_id', 'user', 'name', 'company', 'dept', 'building', 'target_date', 'status', 'issued_at', 'sent_at', 'mail_status', 'mail_error', 'ack_at', 'note'],
  mail_logs: ['id', 'year', 'emp_id', 'to_email', 'doc_type', 'doc_id', 'subject', 'status', 'provider', 'provider_id', 'error', 'sent_at'],
  sync_logs: ['id', 'at', 'source', 'actor', 'added', 'updated', 'resigned', 'unchanged', 'detail'],
};
const BACKUP_NUM_COLS = { employees: ['total', 'used_base', 'must_change', 'active', 'is_admin', 'base_pay', 'meal_pay', 'other_pay'], requests: ['days'], promotions: ['total', 'used', 'remain', 'exempt_auto'], sync_logs: ['added', 'updated', 'resigned', 'unchanged'] };
async function buildBackup(db) {
  const employees = (await db.prepare('SELECT * FROM employees ORDER BY user').all()).results;
  const requests = (await db.prepare('SELECT * FROM requests ORDER BY created_at').all()).results;
  const promotions = (await db.prepare('SELECT * FROM promotions ORDER BY year, emp_id').all()).results;
  const contracts = (await db.prepare('SELECT * FROM contracts ORDER BY created_at').all()).results;
  const refusalNotices = (await db.prepare('SELECT * FROM refusal_notices ORDER BY issued_at').all()).results;
  const mailLogs = (await db.prepare('SELECT * FROM mail_logs ORDER BY sent_at').all()).results;
  const syncLogs = (await db.prepare('SELECT * FROM sync_logs ORDER BY at').all()).results;
  const settingRows = (await db.prepare('SELECT key,value FROM settings').all()).results;
  const settings = {};
  for (const s of settingRows) if (!BACKUP_EXCLUDED_SETTINGS.includes(s.key)) settings[s.key] = s.value;
  return {
    format: BACKUP_FORMAT, schemaVersion: BACKUP_VERSION, app: 'VacationManager (Cloudflare)',
    exportedAt: new Date().toISOString(),
    counts: { employees: employees.length, requests: requests.length, promotions: promotions.length, contracts: contracts.length,
      refusal_notices: refusalNotices.length, mail_logs: mailLogs.length, sync_logs: syncLogs.length, settings: Object.keys(settings).length },
    excluded: { tables: BACKUP_EXCLUDED_TABLES, settings: BACKUP_EXCLUDED_SETTINGS },
    note: '직원 비밀번호(해시)는 복원 후 기존 비밀번호로 로그인할 수 있도록 포함됩니다. 관리자 비밀번호·기기 푸쉬 구독·로그인 세션·동기화 API 키는 포함되지 않으며, 복원해도 현재 값이 유지됩니다.',
    data: { employees, requests, promotions, contracts, refusal_notices: refusalNotices, mail_logs: mailLogs, sync_logs: syncLogs, settings },
  };
}
function validateBackup(b) {
  const fail = error => ({ error });
  if (!b || typeof b !== 'object' || Array.isArray(b)) return fail('백업 파일 내용이 비어 있거나 형식이 올바르지 않습니다.');
  if (b.format !== BACKUP_FORMAT) return fail('VacationManager 클라우드 백업 파일(.json)이 아닙니다.');
  const ver = Number(b.schemaVersion);
  if (!(ver >= 1)) return fail('백업 파일 버전(schemaVersion)이 없습니다.');
  if (ver > BACKUP_VERSION) return fail(`이 백업은 더 최신 형식(v${ver})입니다. 앱을 업데이트한 뒤 복원해 주세요.`);
  const d = b.data;
  if (!d || typeof d !== 'object' || Array.isArray(d)) return fail('백업 데이터(data)가 손상되었습니다.');
  const { employees, requests, promotions } = d;
  if (!Array.isArray(employees) || !Array.isArray(requests) || !Array.isArray(promotions))
    return fail('직원·신청서·연차촉진 데이터가 모두 들어 있지 않습니다.');
  // v3에서 추가된 테이블(선택): 구버전(v2) 백업에는 없으므로 없으면 현재 값을 그대로 둔다.
  const opt = {};
  for (const t of ['contracts', 'refusal_notices', 'mail_logs', 'sync_logs']) {
    const v = d[t];
    if (v === undefined || v === null) { opt[t] = null; continue; }
    if (!Array.isArray(v)) return fail(`백업의 ${t} 데이터 형식이 올바르지 않습니다.`);
    if (v.length > 200000) return fail('백업 데이터가 너무 커서 복원할 수 없습니다.');
    for (const row of v) {
      if (!row || typeof row !== 'object' || !String(row.id || '').trim()) return fail(`백업의 ${t} 데이터에 번호(id)가 없는 항목이 있습니다.`);
    }
    opt[t] = v;
  }
  if (!d.settings || typeof d.settings !== 'object' || Array.isArray(d.settings)) return fail('설정(settings) 데이터 형식이 올바르지 않습니다.');
  if (employees.length > 5000 || requests.length > 100000 || promotions.length > 20000) return fail('백업 데이터가 너무 커서 복원할 수 없습니다.');
  const eIds = new Set(), eUsers = new Set();
  for (const e of employees) {
    if (!e || typeof e !== 'object' || !String(e.id || '').trim() || !String(e.user || '').trim() || !String(e.name || '').trim())
      return fail('직원 정보에 필수 항목(아이디·성명)이 빠져 있습니다.');
    if (String(e.user).trim() === 'admin') return fail("직원 아이디로 'admin'은 쓸 수 없습니다.");
    if (!String(e.pw_hash || '') || !String(e.salt || '')) return fail(`직원 ${e.name}님의 로그인 정보(비밀번호 해시)가 없어 복원할 수 없습니다.`);
    if (eIds.has(String(e.id))) return fail('직원 번호(id)가 중복됩니다.');
    if (eUsers.has(String(e.user))) return fail(`직원 아이디가 중복됩니다: ${e.user}`);
    if (e.status && !['active', 'resigned'].includes(e.status)) return fail('직원 재직 상태 값이 올바르지 않습니다: ' + e.status);
    if (e.promo_exempt && !PROMO_EXEMPT.includes(e.promo_exempt)) return fail('직원 예외 구분 값이 올바르지 않습니다: ' + e.promo_exempt);
    if (e.hire_date && !isYmd(e.hire_date)) return fail('입사일 형식이 올바르지 않습니다: ' + e.hire_date);
    if (e.resign_date && !isYmd(e.resign_date)) return fail('퇴사일 형식이 올바르지 않습니다: ' + e.resign_date);
    eIds.add(String(e.id)); eUsers.add(String(e.user));
  }
  const rIds = new Set();
  for (const r of requests) {
    if (!r || typeof r !== 'object' || !String(r.id || '').trim()) return fail('신청서에 번호(id)가 없습니다.');
    if (rIds.has(String(r.id))) return fail('신청서 번호(id)가 중복됩니다.');
    rIds.add(String(r.id));
  }
  const pIds = new Set(), pKeys = new Set(), warnings = [];
  for (const p of promotions) {
    if (!p || typeof p !== 'object' || !String(p.id || '').trim() || !String(p.year || '').trim() || !String(p.emp_id || '').trim())
      return fail('연차촉진 데이터에 필수 항목(번호·연도·직원)이 빠져 있습니다.');
    if (pIds.has(String(p.id))) return fail('연차촉진 번호(id)가 중복됩니다.');
    const key = String(p.year) + '|' + String(p.emp_id);
    if (pKeys.has(key)) return fail('같은 직원의 같은 연도 연차촉진 데이터가 중복됩니다.');
    pIds.add(String(p.id)); pKeys.add(key);
    if (p.exempt && !PROMO_EXEMPT.includes(p.exempt)) return fail('연차촉진 예외 구분 값이 올바르지 않습니다: ' + p.exempt);
    for (const col of ['plan_dates', 'n2_dates']) {
      if (!p[col]) continue;
      try { if (!Array.isArray(JSON.parse(p[col]))) return fail('연차촉진 날짜 데이터 형식이 올바르지 않습니다.'); }
      catch (e) { return fail('연차촉진 날짜 데이터가 손상되었습니다.'); }
    }
    for (const col of ['plan_sign_img', 'ack_sign_img']) {
      if (p[col] && !SIGN_IMG_RE.test(String(p[col]))) return fail('서명 이미지 형식이 올바르지 않습니다.');
      if (p[col] && String(p[col]).length > 400000) return fail('서명 이미지가 너무 큽니다.');
    }
    if (p.emp_id && !eIds.has(String(p.emp_id))) warnings.push(`연차촉진 데이터의 직원 번호(${p.emp_id})를 직원 명부에서 찾지 못했습니다. 이력은 그대로 복원됩니다.`);
  }
  const settings = {}, ignoredSettings = [];
  for (const [k, v] of Object.entries(d.settings)) {
    if (BACKUP_EXCLUDED_SETTINGS.includes(k)) { ignoredSettings.push(k); continue; }
    if (v !== null && typeof v !== 'string' && typeof v !== 'number') return fail('설정 값 형식이 올바르지 않습니다: ' + k);
    settings[k] = String(v ?? '');
  }
  if (b.counts && typeof b.counts === 'object') {
    if ((Number(b.counts.employees) || 0) !== employees.length || (Number(b.counts.requests) || 0) !== requests.length || (Number(b.counts.promotions) || 0) !== promotions.length)
      return fail('백업 파일의 개수 정보가 실제 데이터와 다릅니다. 파일이 일부 손상되었을 수 있습니다.');
    for (const t of ['contracts', 'refusal_notices', 'mail_logs', 'sync_logs']) {
      if (opt[t] && b.counts[t] !== undefined && (Number(b.counts[t]) || 0) !== opt[t].length)
        return fail(`백업 파일의 개수 정보가 실제 데이터와 다릅니다(${t}). 파일이 일부 손상되었을 수 있습니다.`);
    }
  }
  return { data: { employees, requests, promotions, settings, contracts: opt.contracts, refusal_notices: opt.refusal_notices, mail_logs: opt.mail_logs, sync_logs: opt.sync_logs },
    warnings, ignoredSettings, schemaVersion: ver, exportedAt: b.exportedAt || '' };
}
function backupInsert(db, table, row) {
  const cols = BACKUP_COLUMNS[table].filter(c => row[c] !== undefined && row[c] !== null);
  const nums = BACKUP_NUM_COLS[table] || [];
  const sql = `INSERT INTO ${table}(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`;
  return db.prepare(sql).bind(...cols.map(c => nums.includes(c) ? (Number(row[c]) || 0) : String(row[c])));
}
async function applyRestore(db, data, keepUser) {
  const now = new Date().toISOString();
  const stmts = [];
  stmts.push(db.prepare('DELETE FROM requests'));
  stmts.push(db.prepare('DELETE FROM promotions'));
  stmts.push(db.prepare('DELETE FROM employees'));
  for (const e of data.employees) stmts.push(backupInsert(db, 'employees', e));
  for (const r of data.requests) stmts.push(backupInsert(db, 'requests', r));
  for (const p of data.promotions) stmts.push(backupInsert(db, 'promotions', p));
  // v3 새 테이블: 백업에 들어 있을 때만 갈아 끼운다 (v2 백업 복원 시 현재 값 유지)
  for (const t of ['contracts', 'refusal_notices', 'mail_logs', 'sync_logs']) {
    const rows = data[t];
    if (!Array.isArray(rows)) continue;
    stmts.push(db.prepare(`DELETE FROM ${t}`));
    for (const row of rows) stmts.push(backupInsert(db, t, row));
  }
  for (const [k, v] of Object.entries(data.settings)) {
    if (BACKUP_EXCLUDED_SETTINGS.includes(k)) continue;
    stmts.push(db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=?').bind(k, v, v));
  }
  // 복원 후 직원 세션은 정리 (관리자·지금 복원하는 세션은 유지)
  stmts.push(db.prepare("DELETE FROM sessions WHERE user NOT IN ('admin', ?)").bind(String(keepUser || 'admin')));
  if (typeof db.batch === 'function') await db.batch(stmts);
  else for (const s of stmts) await s.run();
  await setSetting(db, 'lastRestoreAt', now);
  return { restoredAt: now };
}

// ---------- 업데이트 확인 (GitHub 최신 릴리즈) ----------
let ghReleaseCache = { at: 0, data: null };
async function latestGithubRelease() {
  const now = Date.now();
  if (ghReleaseCache.data && now - ghReleaseCache.at < 10 * 60 * 1000) return ghReleaseCache.data;
  try {
    const resp = await fetch(`https://api.github.com/repos/${RELEASE_REPO}/releases/latest`, {
      headers: { 'User-Agent': 'VacationManager-Cloudflare', 'Accept': 'application/vnd.github+json' } });
    if (resp.status === 404) { const d = { repo: RELEASE_REPO, latest: null }; ghReleaseCache = { at: now, data: d }; return d; }
    if (!resp.ok) return { repo: RELEASE_REPO, latest: null, error: 'GitHub 응답 ' + resp.status };
    const j = await resp.json();
    const d = { repo: RELEASE_REPO, latest: { tag: j.tag_name || '', name: j.name || '', url: j.html_url || '', publishedAt: j.published_at || '', prerelease: !!j.prerelease,
      assets: (Array.isArray(j.assets) ? j.assets : []).map(a => ({ name: a.name || '', url: a.browser_download_url || '', size: a.size || 0 })) } };
    ghReleaseCache = { at: now, data: d };
    return d;
  } catch (e) {
    return { repo: RELEASE_REPO, latest: null, error: 'GitHub 릴리즈 정보를 지금은 불러올 수 없습니다.' };
  }
}

// ---------- 첫 실행 시 데이터베이스 자동 준비 (schema.sql 수동 실행 불필요) ----------
// Promise를 전역에 저장하면 다른 요청에서 재사용돼 Cloudflare cross-request 오류가 난다.
// 완료 여부(boolean)만 기억하고, 초기화는 각 요청 안에서 실행한다.
let schemaDone = false;
async function ensureSchema(db) {
  if (schemaDone) return;
  {
      const stmts = [
        `CREATE TABLE IF NOT EXISTS employees (
          id TEXT PRIMARY KEY, user TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
          company TEXT DEFAULT '', dept TEXT DEFAULT '', pos TEXT DEFAULT '',
          total REAL DEFAULT 0, used_base REAL DEFAULT 0,
          pw_hash TEXT NOT NULL, salt TEXT NOT NULL,
          must_change INTEGER DEFAULT 1, active INTEGER DEFAULT 1, is_admin INTEGER DEFAULT 0)`,
        `CREATE TABLE IF NOT EXISTS requests (
          id TEXT PRIMARY KEY, emp_id TEXT, user TEXT, name TEXT, company TEXT,
          dept TEXT, pos TEXT, kind TEXT, etc TEXT, start TEXT, end TEXT,
          days REAL, reason TEXT, evidence TEXT, status TEXT DEFAULT '대기',
          reject_reason TEXT DEFAULT '', created_at TEXT, decided_at TEXT DEFAULT '',
          attachment_key TEXT DEFAULT '', attachment_name TEXT DEFAULT '', cancel_of TEXT DEFAULT '')`,
        `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`,
        `CREATE TABLE IF NOT EXISTS devices (
          token TEXT PRIMARY KEY, platform TEXT DEFAULT '', user TEXT, updated_at TEXT)`,
        `CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY, user TEXT, role TEXT, expires TEXT)`,
        // 연차촉진(미사용 연차 사용 촉구·사용기한 지정 통보) — 직원 1명 × 연도 1행
        `CREATE TABLE IF NOT EXISTS promotions (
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
          created_at TEXT DEFAULT '', updated_at TEXT DEFAULT '')`,
        `CREATE INDEX IF NOT EXISTS idx_promotions_year_emp ON promotions(year, emp_id)`,
        // 근로계약서 자동 작성 — 직원 1명 × 연도 × 양식
        `CREATE TABLE IF NOT EXISTS contracts (
          id TEXT PRIMARY KEY, emp_id TEXT NOT NULL, year TEXT DEFAULT '', template_type TEXT DEFAULT 'fixed',
          data_json TEXT DEFAULT '', status TEXT DEFAULT '작성완료', created_at TEXT DEFAULT '', updated_at TEXT DEFAULT '')`,
        `CREATE INDEX IF NOT EXISTS idx_contracts_emp ON contracts(emp_id, year)`,
        // 노무수령거부통지서(근로거부촉구서) — 연차 지정일 미제출 직원 1명 × 연도 1건
        `CREATE TABLE IF NOT EXISTS refusal_notices (
          id TEXT PRIMARY KEY, year TEXT DEFAULT '', promo_id TEXT DEFAULT '', emp_id TEXT DEFAULT '',
          user TEXT DEFAULT '', name TEXT DEFAULT '', company TEXT DEFAULT '', dept TEXT DEFAULT '', building TEXT DEFAULT '',
          target_date TEXT DEFAULT '', status TEXT DEFAULT '발행완료', issued_at TEXT DEFAULT '', sent_at TEXT DEFAULT '',
          mail_status TEXT DEFAULT '', mail_error TEXT DEFAULT '', ack_at TEXT DEFAULT '', note TEXT DEFAULT '')`,
        `CREATE INDEX IF NOT EXISTS idx_refusal_year_emp ON refusal_notices(year, emp_id)`,
        // 이메일 발송 로그(Resend)
        `CREATE TABLE IF NOT EXISTS mail_logs (
          id TEXT PRIMARY KEY, year TEXT DEFAULT '', emp_id TEXT DEFAULT '', to_email TEXT DEFAULT '',
          doc_type TEXT DEFAULT '', doc_id TEXT DEFAULT '', subject TEXT DEFAULT '', status TEXT DEFAULT '',
          provider TEXT DEFAULT '', provider_id TEXT DEFAULT '', error TEXT DEFAULT '', sent_at TEXT DEFAULT '')`,
        // 명부 엑셀 일괄 동기화 이력
        `CREATE TABLE IF NOT EXISTS sync_logs (
          id TEXT PRIMARY KEY, at TEXT DEFAULT '', source TEXT DEFAULT '', actor TEXT DEFAULT '',
          added INTEGER DEFAULT 0, updated INTEGER DEFAULT 0, resigned INTEGER DEFAULT 0, unchanged INTEGER DEFAULT 0, detail TEXT DEFAULT '')`,
        // 관리자 초기 로그인 admin / admin (로그인 후 꼭 변경)
        `INSERT OR IGNORE INTO settings(key,value) VALUES
          ('adminSalt','7fc3f4845cde8adcc588a04921a5a51c'),
          ('adminPwHash','86acf6bd9833cac9467994c1453a90538fc809f77cd7abe2c8759da1dcdba7ee'),
          ('approver1','담당'), ('company','')`,
      ];
      for (const sql of stmts) await db.prepare(sql).run();
      try { await db.prepare("ALTER TABLE requests ADD COLUMN cancel_of TEXT DEFAULT ''").run(); } catch (e) {}
      try { await db.prepare("ALTER TABLE employees ADD COLUMN is_admin INTEGER DEFAULT 0").run(); } catch (e) {}
      try { await db.prepare("ALTER TABLE devices ADD COLUMN sub TEXT DEFAULT ''").run(); } catch (e) {}
      // 기존 D1 호환: 지역·건물명·입사일·예외 구분·퇴사일·재직 상태 (이미 있으면 오류는 무시)
      for (const [col, ddl] of [
        ['region', "TEXT DEFAULT ''"], ['building', "TEXT DEFAULT ''"], ['hire_date', "TEXT DEFAULT ''"],
        ['promo_exempt', "TEXT DEFAULT ''"], ['resign_date', "TEXT DEFAULT ''"], ['status', "TEXT DEFAULT 'active'"],
        ...EMP_EXTRA_COLS,
      ]) {
        try { await db.prepare(`ALTER TABLE employees ADD COLUMN ${col} ${ddl}`).run(); } catch (e) {}
      }
      // 결재는 담당 1칸만: 예전에 담당 승인까지 된 건은 승인완료로 마무리한다
      await db.prepare("UPDATE requests SET status='승인완료' WHERE status='담당승인'").run();
      await db.prepare(`UPDATE requests SET status='취소완료' WHERE status='승인완료' AND kind<>'휴가취소'
        AND id IN (SELECT cancel_of FROM requests WHERE kind='휴가취소' AND status='승인완료')`).run();
    schemaDone = true;
  }
}

// ---------- API ----------
async function handleApi(req, env, action) {
  const db = env.DB;
  const p = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  switch (action) {
    case 'login': {
      const user = normName(p.user), pw = String(p.pw || '');
      if (user === 'admin') {
        const set = await settings(db);
        if (await hashPw(set.adminSalt, pw) !== set.adminPwHash) return err('관리자 비밀번호가 틀렸습니다.', 401);
        const token = await newSession(db, 'admin', 'admin');
        return withSessionCookie(json({ token, role: 'admin' }), sessionCookieHeader(token));
      }
      const emp = await db.prepare('SELECT * FROM employees WHERE user=? AND active=1').bind(user).first();
      if (!emp || await hashPw(emp.salt, pw) !== emp.pw_hash) return err('아이디 또는 비밀번호가 틀렸습니다.', 401);
      // 퇴사 처리된 직원은 로그인·신청 불가 (기록·이력은 그대로 보존)
      if ((emp.status || 'active') === 'resigned') return err('퇴사 처리된 계정입니다. 관리자에게 문의해 주세요.', 403);
      // 관리자로 지정된 직원은 자기 아이디로 로그인해도 관리자 권한 (직원 화면도 함께 사용)
      const role = emp.is_admin ? 'admin' : 'employee';
      const token = await newSession(db, user, role);
      return withSessionCookie(json({ token, role, isEmployee: true, employee: empPublic(emp) }), sessionCookieHeader(token));
    }
    case 'logout': {
      // 서버 세션 삭제 + 인쇄용 쿠키 만료. 토큰이 없거나 이미 만료됐어도 조용히 성공으로 응답한다.
      const token = bearerToken(req) || cookieValue(req, SESSION_COOKIE);
      if (token) await db.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await sha256(token)).run();
      return withSessionCookie(json({ ok: true }), clearSessionCookieHeader());
    }
    case 'sessionCookie': {
      // 예전에 로그인해 쿠키가 없는 브라우저(localStorage 토큰만 있음)가 화면을 열 때 쿠키를 다시 심는다.
      const token = bearerToken(req);
      const s = await sessionByToken(db, token);
      if (!s) return err('로그인이 만료됐습니다. 다시 로그인해 주세요.', 401);
      return withSessionCookie(json({ ok: true, user: s.user, role: s.role }), sessionCookieHeader(token));
    }
    case 'me': {
      const s = await auth(req, db);
      if (s.role === 'admin' && s.user === 'admin') return json({ role: 'admin' });
      const emp = await db.prepare('SELECT * FROM employees WHERE user=?').bind(s.user).first();
      if (!emp) return err('직원 정보를 찾을 수 없습니다.', 404);
      const { results } = await db.prepare('SELECT * FROM requests WHERE user=? ORDER BY created_at DESC').bind(s.user).all();
      const today = kstToday(), year = today.slice(0, 4);
      // 연차촉진 대상이면 고지서·직원 제출 현황을 함께 보여 준다 (관리자가 아직 아무것도 안 했어도 자동 생성)
      await syncPromotions(db, year);
      const promo = await db.prepare('SELECT * FROM promotions WHERE year=? AND emp_id=?').bind(year, String(emp.id)).first();
      // 본인 근로계약서·노무수령거부통지서 링크 (로그인한 본인 또는 관리자만 열 수 있음)
      const cRes = await db.prepare('SELECT id,year,template_type,status,created_at,updated_at FROM contracts WHERE emp_id=? ORDER BY year DESC, updated_at DESC').bind(String(emp.id)).all();
      const rRes = await db.prepare('SELECT id,year,status,issued_at,target_date FROM refusal_notices WHERE user=? ORDER BY issued_at DESC').bind(s.user).all();
      return json({ role: s.role, isEmployee: true, employee: empPublic(emp), today, version: APP_VERSION,
        balance: await balance(db, emp, Number(year)), requests: results.map(reqPublic),
        promotion: promo ? promoPublic(promo, today) : null,
        contracts: (cRes.results || []).map(c => ({ id: c.id, year: c.year, templateType: c.template_type, templateName: contractTemplateName(c.template_type), status: c.status, createdAt: c.created_at, url: '/api/contract/' + c.id })),
        refusals: (rRes.results || []).map(r => ({ id: r.id, year: r.year, status: r.status, issuedAt: r.issued_at, targetDate: r.target_date, url: '/api/refusal/' + r.id })) });
    }
    case 'submit': {
      const s = await auth(req, db);
      if (s.user === 'admin') return err('권한이 없습니다.');
      const emp = await db.prepare('SELECT * FROM employees WHERE user=?').bind(s.user).first();
      if (!emp) return err('직원 정보를 찾을 수 없습니다.', 404);
      if ((emp.status || 'active') === 'resigned') return err('퇴사 처리된 직원은 연차 신청을 할 수 없습니다.', 403);
      if (p.cancelOf) {
        const orig = await db.prepare('SELECT * FROM requests WHERE id=?').bind(p.cancelOf).first();
        if (!orig || orig.user !== emp.user) return err('취소할 신청서를 찾을 수 없습니다.', 404);
        if (!['승인완료','대기'].includes(orig.status) || orig.kind === '휴가취소')
          return err('대기·승인완료된 휴가만 취소 신청할 수 있습니다.');
        const dup = await db.prepare(
          "SELECT id FROM requests WHERE cancel_of=? AND status='대기'").bind(orig.id).first();
        if (dup) return err('이미 취소 신청이 결재 대기 중입니다.');
        const cid = crypto.randomUUID();
        await db.prepare(`INSERT INTO requests(id,emp_id,user,name,company,dept,pos,kind,etc,start,end,days,reason,evidence,status,created_at,attachment_key,attachment_name,cancel_of)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?, '대기', ?,'','',?)`)
          .bind(cid, emp.id, emp.user, emp.name, fullCompany(emp.company), emp.dept, emp.pos,
            '휴가취소', orig.kind, orig.start, orig.end, orig.days,
            p.reason || '휴가 취소 신청', '', new Date().toISOString(), orig.id).run();
        const pushSent = await sendPush(env, db, '새 휴가 취소 신청',
          `${emp.name}님 ${orig.start} ~ ${orig.end} (${orig.days}일) 취소 신청이 들어왔습니다.`).catch(() => 0);
        return json({ ok: true, id: cid, pushSent });
      }
      if (!p.start || !p.end || p.end < p.start) return err('날짜를 확인해 주세요.');
      const days = calcDays(p.kind, p.start, p.end, p.days);
      if (!(days > 0)) return err('사용 일수가 0입니다. 날짜를 확인해 주세요.');
      const id = crypto.randomUUID();
      let attKey = '', attName = '';
      if (p.fileBase64 && p.fileName && env.FILES) {
        attKey = 'attachments/' + id + '/' + p.fileName; attName = p.fileName;
        const bytes = Uint8Array.from(atob(p.fileBase64), c => c.charCodeAt(0));
        await env.FILES.put(attKey, bytes, { httpMetadata: { contentType: p.fileType || 'application/octet-stream' } });
      }
      await db.prepare(`INSERT INTO requests(id,emp_id,user,name,company,dept,pos,kind,etc,start,end,days,reason,evidence,status,created_at,attachment_key,attachment_name)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?, '대기', ?,?,?)`)
        .bind(id, emp.id, emp.user, emp.name, fullCompany(emp.company), emp.dept, emp.pos, p.kind, p.etc || '',
          p.start, p.end, days, p.reason || '', p.evidence || '', new Date().toISOString(), attKey, attName).run();
      const pushSent = await sendPush(env, db, '새 연차 신청',
        `${emp.name}님 ${p.start} ~ ${p.end} (${days}일) 신청이 들어왔습니다.`).catch(() => 0);
      return json({ ok: true, id, pushSent });
    }
    case 'changePassword': {
      const s = await auth(req, db);
      if (!p.newPw || String(p.newPw).length < 4) return err('새 비밀번호는 4자 이상으로 해 주세요.');
      const salt = randHex();
      if (s.role === 'admin' && s.user === 'admin') {
        const set = await settings(db);
        if (await hashPw(set.adminSalt, p.currentPw) !== set.adminPwHash) return err('지금 비밀번호가 틀렸습니다.', 401);
        await setSetting(db, 'adminSalt', salt);
        await setSetting(db, 'adminPwHash', await hashPw(salt, p.newPw));
      } else {
        const emp = await db.prepare('SELECT * FROM employees WHERE user=?').bind(s.user).first();
        if (!emp || await hashPw(emp.salt, p.currentPw) !== emp.pw_hash) return err('지금 비밀번호가 틀렸습니다.', 401);
        if (p.newPw === emp.user || p.newPw === INITIAL_PW) return err('초기 비밀번호(1234)와 다른 비밀번호로 해 주세요.');
        await db.prepare('UPDATE employees SET salt=?,pw_hash=?,must_change=0 WHERE id=?')
          .bind(salt, await hashPw(salt, p.newPw), emp.id).run();
      }
      return json({ ok: true });
    }
    case 'adminData': {
      await auth(req, db, 'admin');
      const set = await settings(db);
      const emps = await db.prepare('SELECT * FROM employees WHERE active=1 ORDER BY user').all();
      const reqs = await db.prepare('SELECT * FROM requests ORDER BY created_at DESC').all();
      const dev = await db.prepare('SELECT COUNT(*) c FROM devices').first();
      const cts = await db.prepare('SELECT id,emp_id,year,template_type,data_json,status,created_at,updated_at FROM contracts ORDER BY updated_at DESC').all();
      const parseCt = s => { try { return JSON.parse(s || '{}') || {}; } catch (e) { return {}; } };
      const syncs = await db.prepare('SELECT * FROM sync_logs ORDER BY at DESC LIMIT 15').all();
      return json({ employees: emps.results.map(empPublic), requests: reqs.results.map(reqPublic),
        contractPresets: CONTRACT_PRESETS, contractDutyPresets: CONTRACT_DUTY_PRESETS, contractRiskWarning: CONTRACT_RISK_WARNING,
        contracts: (cts.results || []).map(c => ({ id: c.id, empId: c.emp_id, year: c.year, templateType: c.template_type,
          templateName: contractTemplateName(c.template_type), status: c.status, createdAt: c.created_at, updatedAt: c.updated_at, url: '/api/contract/' + c.id, data: parseCt(c.data_json) })),
        syncLogs: syncs.results || [],
        settings: { approver1: set.approver1 || '담당', company: set.company || '',
          lastBackupAt: set.lastBackupAt || '', lastRestoreAt: set.lastRestoreAt || '',
          mailFrom: env.MAIL_FROM || set.mailFrom || '', mailFromEnv: !!env.MAIL_FROM,
          mailConfigured: !!env.RESEND_API_KEY, mailProvider: 'Resend',
          employerCeo: set.employerCeo || '', employerAddr: set.employerAddr || '',
          syncKeySet: !!set.syncApiKeyHash },
        version: APP_VERSION,
        push: { configured: pushConfigured(env), devices: dev.c } });
    }
    case 'decide': {
      await auth(req, db, 'admin');
      const r = await db.prepare('SELECT * FROM requests WHERE id=?').bind(p.id).first();
      if (!r) return err('신청서를 찾을 수 없습니다.', 404);
      if (p.action === 'delete') {
        await db.prepare('DELETE FROM requests WHERE id=?').bind(p.id).run();
        return json({ ok: true });
      }
      let status = r.status;
      // 담당 승인 한 번으로 승인완료 (approve2는 예전 화면 호환용)
      if ((p.action === 'approve1' || p.action === 'approve2') && (status === '대기' || status === '담당승인')) status = '승인완료';
      else if (p.action === 'reject') status = '반려';
      else return err('지금 상태에서는 할 수 없는 결재입니다.');
      await db.prepare('UPDATE requests SET status=?,reject_reason=?,decided_at=? WHERE id=?')
        .bind(status, p.reason || r.reject_reason || '', new Date().toISOString(), p.id).run();
      if (status === '승인완료' && r.kind === '휴가취소' && r.cancel_of) {
        // 취소 승인: 원래 휴가를 취소완료로 바꿔 연차 카운터에서 빠지게 한다
        await db.prepare("UPDATE requests SET status='취소완료',decided_at=? WHERE id=?")
          .bind(new Date().toISOString(), r.cancel_of).run();
      }
      return json({ ok: true, status });
    }
    case 'saveEmployee': {
      await auth(req, db, 'admin');
      const e = p.employee || {};
      e.name = String(e.name || '').trim();
      e.company = fullCompany(e.company);
      e.user = normName(e.user);
      if (!e.name) return err('성명을 입력해 주세요.');
      const { results: all } = await db.prepare('SELECT * FROM employees').all();
      const existing = e.id ? all.find(x => String(x.id) === String(e.id)) : null;
      if (e.id && !existing) return err('직원 정보를 찾을 수 없습니다.', 404);
      if (!e.user) {
        // 아이디를 비우면 성명 그대로, 동명이인이 있으면 이름1, 이름2…
        const taken = new Set(all.filter(x => !existing || x.id !== existing.id).map(x => x.user));
        taken.add('admin');
        const sameName = all.some(x => (!existing || x.id !== existing.id) && normName(x.name) === normName(e.name));
        e.user = makeNameId(e.name, taken, sameName);
      }
      const clash = all.find(x => x.user === e.user && (!existing || x.id !== existing.id));
      if (clash || e.user === 'admin') return err('이미 쓰는 아이디입니다. 동명이인은 이름1, 이름2처럼 숫자를 붙여 주세요.');
      // 지역·건물명·입사일·예외 구분: 보내지 않은 값(undefined)은 기존 값을 유지한다.
      const keepCol = (val, col) => val !== undefined ? String(val ?? '').trim() : (existing ? (existing[col] || '') : '');
      const region = keepCol(e.region, 'region'), building = keepCol(e.building, 'building');
      const hireDate = keepCol(e.hireDate, 'hire_date');
      if (hireDate && !isYmd(hireDate)) return err('입사일은 2026-01-31 같은 날짜 형식으로 넣어 주세요.');
      const promoExempt = keepCol(e.promoExempt, 'promo_exempt');
      if (promoExempt && !PROMO_EXEMPT.includes(promoExempt)) return err('예외 구분 값이 올바르지 않습니다.');
      // 확장 명부 항목 (이메일·연락처·고용조건·급여 등) — 보내지 않은 항목은 기존 값 유지
      const email = keepCol(e.email, 'email');
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return err('이메일 주소 형식이 올바르지 않습니다.');
      const memoRaw = keepCol(e.memo, 'memo');
      const phone = keepCol(e.phone, 'phone');
      const workType = keepCol(e.workType, 'work_type');
      const contractStart = keepCol(e.contractStart, 'contract_start');
      const contractEnd = keepCol(e.contractEnd, 'contract_end');
      if (contractStart && !isYmd(contractStart)) return err('계약시작일은 2026-01-01 같은 날짜 형식으로 넣어 주세요.');
      if (contractEnd && !isYmd(contractEnd)) return err('계약종료일은 2026-06-30 같은 날짜 형식으로 넣어 주세요.');
      if (contractStart && contractEnd && contractEnd < contractStart) return err('계약종료일은 계약시작일보다 빠를 수 없습니다.');
      const workHours = keepCol(e.workHours, 'work_hours');
      const workHoursLabel = keepCol(e.workHoursLabel, 'work_hours_label');
      const workDays = keepCol(e.workDays, 'work_days');
      const numCol = (val, col) => {
        if (val !== undefined && val !== null && String(val).trim() !== '')
          return Math.max(0, Math.round((Number(String(val).replace(/[^0-9.\-]/g, '')) || 0) * 100) / 100);
        return existing ? (Number(existing[col]) || 0) : 0;
      };
      const basePay = numCol(e.basePay, 'base_pay'), mealPay = numCol(e.mealPay, 'meal_pay'), otherPay = numCol(e.otherPay, 'other_pay');
      const payDay = keepCol(e.payDay, 'pay_day');
      const address = keepCol(e.address, 'address');
      const birthDateRaw = keepCol(e.birthDate, 'birth_date');
      const birthDate = birthDateRaw ? (normBirthDate(birthDateRaw) || birthDateRaw) : '';
      if (birthDate && !isYmd(birthDate)) return err('생년월일은 1980-01-01 같은 날짜 형식으로 넣어 주세요. (주민등록번호 뒷자리는 저장하지 않습니다)');
      const memo = maskRrnText(memoRaw);
      if (existing) {
        await db.prepare(`UPDATE employees SET name=?,user=?,company=?,dept=?,pos=?,total=?,used_base=?,region=?,building=?,hire_date=?,promo_exempt=?,
          email=?,phone=?,work_type=?,contract_start=?,contract_end=?,work_hours=?,work_hours_label=?,work_days=?,base_pay=?,meal_pay=?,other_pay=?,pay_day=?,address=?,birth_date=?,memo=?,active=1 WHERE id=?`)
          .bind(e.name, e.user, e.company || '', e.dept || '', e.pos || '',
            Number(e.total) || 0, Number(e.usedBase) || 0, region, building, hireDate, promoExempt,
            email, phone, workType, contractStart, contractEnd, workHours, workHoursLabel, workDays, basePay, mealPay, otherPay, payDay, address, birthDate, memo, existing.id).run();
        if (e.pw) {
          const salt = randHex();
          await db.prepare('UPDATE employees SET salt=?,pw_hash=?,must_change=1 WHERE id=?')
            .bind(salt, await hashPw(salt, e.pw), existing.id).run();
        }
      } else {
        const salt = randHex(), pw = e.pw || INITIAL_PW;
        await db.prepare(`INSERT INTO employees(id,user,name,company,dept,pos,total,used_base,pw_hash,salt,must_change,active,region,building,hire_date,promo_exempt,resign_date,status,
          email,phone,work_type,contract_start,contract_end,work_hours,work_hours_label,work_days,base_pay,meal_pay,other_pay,pay_day,address,birth_date,memo)
          VALUES(?,?,?,?,?,?,?,?,?,?,1,1,?,?,?,?,'','active',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .bind(crypto.randomUUID(), e.user, e.name, e.company || '', e.dept || '', e.pos || '',
            Number(e.total) || 0, Number(e.usedBase) || 0, await hashPw(salt, pw), salt,
            region, building, hireDate, promoExempt,
            email, phone, workType, contractStart, contractEnd, workHours, workHoursLabel, workDays, basePay, mealPay, otherPay, payDay, address, birthDate, memo).run();
      }
      return json({ ok: true, user: e.user });
    }
    case 'deleteEmployee': {
      await auth(req, db, 'admin');
      await db.prepare('UPDATE employees SET active=0 WHERE id=?').bind(p.id).run();
      return json({ ok: true });
    }
    case 'setEmployeeAdmin': {
      await auth(req, db, 'admin');
      const emp = await db.prepare('SELECT * FROM employees WHERE id=? AND active=1').bind(p.id).first();
      if (!emp) return err('직원 정보를 찾을 수 없습니다.', 404);
      const on = p.isAdmin ? 1 : 0;
      await db.prepare('UPDATE employees SET is_admin=? WHERE id=?').bind(on, emp.id).run();
      // 지정된 직원이 담당 결재자. 알림은 그 직원이 자기 기기에서 등록하면 그 기기로 간다.
      if (on) await setSetting(db, 'approver1', emp.name);
      return json({ ok: true, isAdmin: !!on, name: emp.name });
    }
    case 'importEmployees': {
      await auth(req, db, 'admin');
      const list = (p.employees || []).filter(item => normName(item.name));
      if (!list.length) return err('가져올 직원 행이 없습니다.');
      // 155명을 한 번에 보내면 비밀번호 해싱(100000회 반복) 때문에 Worker 시간제한에 끊긴다.
      // 화면에서 10명씩 나눠 보내도록 하고, 서버도 큰 묶음은 받지 않는다.
      if (list.length > 25) return err('한 번에 너무 많습니다. 10명씩 나눠 가져와 주세요.');
      const { results: existing } = await db.prepare('SELECT * FROM employees').all();
      const taken = new Set(existing.map(e => e.user));
      taken.add('admin');
      // 엑셀 전체 기준 동명이인 수 (나눠 보내도 이름1·이름2 규칙이 유지되도록 화면이 전체 수를 함께 보낸다)
      const nameCounts = {};
      if (p.nameCounts && typeof p.nameCounts === 'object') {
        for (const [k, v] of Object.entries(p.nameCounts)) {
          const n = normName(k), c = Number(v) || 0;
          if (n && c > 0) nameCounts[n] = c;
        }
      }
      list.forEach(item => {
        const n = normName(item.name);
        nameCounts[n] = Math.max(nameCounts[n] || 0,
          list.filter(x => normName(x.name) === n).length);
      });
      // 초기 비밀번호 해싱은 병렬로 미리 계산 (순차로 하면 묶음 안에서도 느리다)
      const preHash = await Promise.all(list.map(async () => {
        const salt = randHex();
        return { salt, hash: await hashPw(salt, INITIAL_PW) };
      }));
      const matchedIds = new Set();
      const writes = [];
      let added = 0, updated = 0;
      for (let idx = 0; idx < list.length; idx++) {
        const item = list[idx];
        item.name = String(item.name).trim();
        item.company = fullCompany(item.company);
        // 이전 묶음에서 이미 처리한 동명이인(nameSeen)은 건너뛴다.
        // 안 그러면 다음 묶음의 동명이인이 앞사람을 갱신해 버려 인원이 줄어든다.
        const seenBefore = Math.max(0, Number((p.nameSeen || {})[normName(item.name)]) || 0);
        const sameName = existing
          .filter(e => normName(e.name) === normName(item.name))
          .sort((a, b) => String(a.user).localeCompare(String(b.user), 'ko', { numeric: true }))
          .slice(seenBefore)
          .filter(e => !matchedIds.has(e.id));
        // 같은 이름 중 회사·부서·직책이 가장 많이 맞는 사람을 같은 직원으로 본다 (재가져오기 시 아이디·비밀번호 유지)
        const score = e => (fullCompany(e.company) === item.company ? 4 : 0) +
          ((e.dept || '') === (item.dept || '') ? 2 : 0) + ((e.pos || '') === (item.pos || '') ? 1 : 0);
        sameName.sort((a, b) => score(b) - score(a));
        const found = sameName[0] || null;
        if (found) {
          matchedIds.add(found.id);
          let user = found.user;
          if (!isNameId(user, item.name)) {
            // 예전 user01식 아이디는 한글 이름 아이디로 바꾼다
            taken.delete(user);
            user = makeNameId(item.name, taken, nameCounts[normName(item.name)] > 1);
            taken.add(user);
            if (found.must_change) {
              writes.push(db.prepare('UPDATE employees SET user=?,salt=?,pw_hash=?,must_change=1 WHERE id=?')
                .bind(user, preHash[idx].salt, preHash[idx].hash, found.id));
            } else {
              writes.push(db.prepare('UPDATE employees SET user=? WHERE id=?').bind(user, found.id));
            }
            found.user = user;
          }
          // 엑셀에 칸이 있는 항목만 갱신하고, 없으면 기존 값 유지 (지역·건물명·입사일·예외 구분)
          const pick = (val, old) => val !== undefined ? String(val ?? '').trim() : (old || '');
          let ex = pick(item.promoExempt, found.promo_exempt); if (ex && !PROMO_EXEMPT.includes(ex)) ex = '';
          let hire = pick(item.hireDate, found.hire_date); if (hire && !isYmd(hire)) hire = '';
          writes.push(db.prepare('UPDATE employees SET company=?,dept=?,pos=?,total=?,used_base=?,region=?,building=?,hire_date=?,promo_exempt=?,active=1 WHERE id=?')
            .bind(item.company || '', item.dept || '', item.pos || '',
              Number(item.total) || 0, Number(item.usedBase) || 0,
              pick(item.region, found.region), pick(item.building, found.building), hire, ex, found.id));
          updated++;
        } else {
          const user = makeNameId(item.name, taken, nameCounts[normName(item.name)] > 1);
          taken.add(user);
          const reg = String(item.region ?? '').trim(), bld = String(item.building ?? '').trim();
          const ex = PROMO_EXEMPT.includes(String(item.promoExempt ?? '').trim()) ? String(item.promoExempt).trim() : '';
          const hire = isYmd(item.hireDate) ? String(item.hireDate) : '';
          const emp = { id: crypto.randomUUID(), user, name: item.name, company: item.company || '',
            dept: item.dept || '', pos: item.pos || '', region: reg, building: bld, hire_date: hire, promo_exempt: ex, user_status: 'active' };
          writes.push(db.prepare(`INSERT INTO employees(id,user,name,company,dept,pos,total,used_base,pw_hash,salt,must_change,active,region,building,hire_date,promo_exempt,resign_date,status)
            VALUES(?,?,?,?,?,?,?,?,?,?,1,1,?,?,?,?,'','active')`)
            .bind(emp.id, user, item.name, item.company || '', item.dept || '', item.pos || '',
              Number(item.total) || 0, Number(item.usedBase) || 0, preHash[idx].hash, preHash[idx].salt,
              reg, bld, hire, ex));
          existing.push(emp);
          matchedIds.add(emp.id);
          added++;
        }
      }
      // D1 일괄 실행 (테스트용 가짜 DB처럼 batch가 없으면 하나씩)
      if (typeof db.batch === 'function') await db.batch(writes);
      else for (const stmt of writes) await stmt.run();
      return json({ added, updated });
    }
    case 'adminSettings': {
      await auth(req, db, 'admin');
      if (p.approver1) await setSetting(db, 'approver1', p.approver1);
      if (p.company !== undefined) await setSetting(db, 'company', p.company);
      if (p.mailFrom !== undefined) {
        const mf = String(p.mailFrom || '').trim();
        if (mf && !/^.+(<[^\s@]+@[^\s@]+\.[^\s@]+>)$/.test(mf) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mf))
          return err('발신자 주소 형식이 올바르지 않습니다. 예: 연차관리 <noreply@example.com> 또는 noreply@example.com');
        await setSetting(db, 'mailFrom', mf);
      }
      if (p.employerCeo !== undefined) await setSetting(db, 'employerCeo', String(p.employerCeo || '').trim().slice(0, 40));
      if (p.employerAddr !== undefined) await setSetting(db, 'employerAddr', String(p.employerAddr || '').trim().slice(0, 200));
      return json({ ok: true });
    }
    case 'vapidKey': {
      await auth(req, db, 'admin');
      const vapid = await getVapid(db);
      return json({ publicKey: vapid.pub });
    }
    case 'registerDevice': {
      const s = await auth(req, db, 'admin');
      const now = new Date().toISOString();
      if (p.subscription && p.subscription.endpoint && p.subscription.keys) {
        // 브라우저 웹 푸쉬 구독
        await db.prepare(`INSERT INTO devices(token,platform,user,updated_at,sub) VALUES(?,?,?,?,?)
          ON CONFLICT(token) DO UPDATE SET platform=?,user=?,updated_at=?,sub=?`)
          .bind(p.subscription.endpoint, p.platform || 'web', s.user, now, JSON.stringify(p.subscription),
            p.platform || 'web', s.user, now, JSON.stringify(p.subscription)).run();
        const dev = await db.prepare('SELECT COUNT(*) c FROM devices').first();
        return json({ ok: true, devices: dev.c });
      }
      if (!p.deviceToken) return err('기기 토큰이 없습니다.');
      await db.prepare(`INSERT INTO devices(token,platform,user,updated_at) VALUES(?,?,?,?)
        ON CONFLICT(token) DO UPDATE SET platform=?,user=?,updated_at=?`)
        .bind(p.deviceToken, p.platform || '', s.user, now,
          p.platform || '', s.user, now).run();
      return json({ ok: true });
    }
    case 'testPush': {
      await auth(req, db, 'admin');
      return json({ sent: await sendPush(env, db, '연차관리 알림 시험', '담당자 기기로 알림이 도착했습니다.') });
    }
    // ---------- 연차촉진 ----------
    case 'promotionData': {
      await auth(req, db, 'admin');
      return json(await promoDataFor(db, p.year));
    }
    case 'promotionSave': {
      await auth(req, db, 'admin');
      const row = await db.prepare('SELECT * FROM promotions WHERE id=?').bind(String(p.id || '')).first();
      if (!row) return err('연차촉진 대상자를 찾을 수 없습니다.', 404);
      const now = new Date().toISOString();
      const stage = String(p.stage) === '2' ? 2 : 1;
      const date = String(p.date || '').trim() || kstToday();
      if (!isYmd(date)) return err('통보일(작성일)을 날짜로 넣어 주세요.');
      if (date.slice(0, 4) !== String(row.year)) return err(`통보일은 대상 연도(${row.year}) 안의 날짜여야 합니다.`);
      const note = String(p.note ?? '').slice(0, 1000);
      // 자동 입력된 직원 정보 중 관리자가 고친 부분을 직원 명부·대상 행에 저장
      const prof = p.profile && typeof p.profile === 'object' ? p.profile : null;
      let region = row.region || '', building = row.building || '', pos = row.pos || '', hireDate = row.hire_date || '';
      if (prof) {
        if (prof.region !== undefined) region = String(prof.region || '').trim();
        if (prof.building !== undefined) building = String(prof.building || '').trim();
        if (prof.pos !== undefined) pos = String(prof.pos || '').trim();
        if (prof.hireDate !== undefined) hireDate = String(prof.hireDate || '').trim();
        if (hireDate && !isYmd(hireDate)) return err('입사일은 날짜 형식으로 넣어 주세요.');
        await db.prepare('UPDATE employees SET region=?,building=?,pos=?,hire_date=? WHERE id=?')
          .bind(region, building, pos, hireDate, row.emp_id).run();
      }
      if (stage === 1) {
        const deadline = String(p.deadline || '').trim() || addDays(date, 10);
        if (!isYmd(deadline)) return err('회신 기한을 날짜로 넣어 주세요.');
        if (deadline < date) return err('회신 기한은 통보일과 같거나 그 이후여야 합니다.');
        const savedAt = row.n1_saved_at || now;
        await db.prepare('UPDATE promotions SET region=?,building=?,pos=?,hire_date=?,n1_date=?,n1_deadline=?,n1_note=?,n1_saved_at=?,updated_at=? WHERE id=?')
          .bind(region, building, pos, hireDate, date, deadline, note, savedAt, now, row.id).run();
        return json({ ok: true, id: row.id, stage: 1, savedAt, noticeUrl: '/api/notice/' + row.id + '?stage=1' });
      }
      // 2차: 미사용 연차 사용 지정일
      const nd = normalizePlanDates(p.dates, String(row.year), date);
      if (nd.error) return err(nd.error);
      const sum = round2(nd.dates.reduce((s, d) => s + d.days, 0));
      const remain = Number(row.remain) || 0;
      if (sum > remain) return err(`잔여 연차(${remain}일)보다 많은 날짜를 지정할 수 없습니다. (현재 ${sum}일)`);
      const savedAt = row.n2_saved_at || now;
      await db.prepare('UPDATE promotions SET region=?,building=?,pos=?,hire_date=?,n2_date=?,n2_dates=?,n2_note=?,n2_saved_at=?,updated_at=? WHERE id=?')
        .bind(region, building, pos, hireDate, date, JSON.stringify(nd.dates), note, savedAt, now, row.id).run();
      return json({ ok: true, id: row.id, stage: 2, savedAt, days: sum, remain, shortfall: round2(remain - sum), noticeUrl: '/api/notice/' + row.id + '?stage=2' });
    }
    case 'promotionSetExempt': {
      await auth(req, db, 'admin');
      const row = await db.prepare('SELECT * FROM promotions WHERE id=?').bind(String(p.id || '')).first();
      if (!row) return err('연차촉진 대상자를 찾을 수 없습니다.', 404);
      const exempt = String(p.exempt || '').trim();
      if (exempt && !PROMO_EXEMPT.includes(exempt)) return err('예외 구분 값이 올바르지 않습니다.');
      await db.prepare('UPDATE employees SET promo_exempt=? WHERE id=?').bind(exempt, row.emp_id).run();
      await db.prepare('UPDATE promotions SET exempt=?,exempt_auto=0,exempt_note=?,updated_at=? WHERE id=?')
        .bind(exempt, exempt ? String(p.note || '').slice(0, 200) : '', new Date().toISOString(), row.id).run();
      return json(await promoDataFor(db, p.year || row.year));
    }
    case 'promotionPlan': {
      const s = await auth(req, db);
      if (s.user === 'admin') return err('권한이 없습니다.');
      const emp = await db.prepare('SELECT * FROM employees WHERE user=?').bind(s.user).first();
      if (!emp) return err('직원 정보를 찾을 수 없습니다.', 404);
      if ((emp.status || 'active') === 'resigned') return err('퇴사 처리된 직원은 제출할 수 없습니다.', 403);
      const today = kstToday();
      const year = String(p.year || today.slice(0, 4));
      await syncPromotions(db, year);
      const row = await db.prepare('SELECT * FROM promotions WHERE year=? AND emp_id=?').bind(year, String(emp.id)).first();
      if (!row) return err('연차촉진 대상이 아닙니다.', 404);
      if (isExemptVal(row.exempt)) return err('연차촉진 제외 대상으로 등록되어 있습니다.');
      if (!row.n1_saved_at) return err('아직 통보된 연차촉진 고지서가 없습니다. 관리자에게 문의해 주세요.');
      const nd = normalizePlanDates(p.dates, year, row.n1_date || '');
      if (nd.error) return err(nd.error);
      const planDays = round2(nd.dates.reduce((a, d) => a + d.days, 0));
      const remain = Number(row.remain) || 0;
      if (planDays > remain) return err(`잔여 연차(${remain}일)보다 많은 날짜를 제출할 수 없습니다. (현재 ${planDays}일)`);
      const sg = normalizeSign(p, emp.name);
      if (sg.error) return err(sg.error);
      const now = new Date().toISOString();
      await db.prepare('UPDATE promotions SET plan_dates=?,plan_note=?,plan_name=?,plan_sign=?,plan_sign_img=?,plan_submitted_at=?,updated_at=? WHERE id=?')
        .bind(JSON.stringify(nd.dates), String(p.note || '').slice(0, 500), sg.sign.name, sg.sign.type, sg.sign.img, now, now, row.id).run();
      return json({ ok: true, planDays, remain, submittedAt: now, dates: nd.dates });
    }
    case 'promotionAck': {
      const s = await auth(req, db);
      if (s.user === 'admin') return err('권한이 없습니다.');
      const emp = await db.prepare('SELECT * FROM employees WHERE user=?').bind(s.user).first();
      if (!emp) return err('직원 정보를 찾을 수 없습니다.', 404);
      if ((emp.status || 'active') === 'resigned') return err('퇴사 처리된 직원은 제출할 수 없습니다.', 403);
      const today = kstToday();
      const year = String(p.year || today.slice(0, 4));
      await syncPromotions(db, year);
      const row = await db.prepare('SELECT * FROM promotions WHERE year=? AND emp_id=?').bind(year, String(emp.id)).first();
      if (!row) return err('연차촉진 대상이 아닙니다.', 404);
      if (isExemptVal(row.exempt)) return err('연차촉진 제외 대상으로 등록되어 있습니다.');
      if (!row.n2_saved_at) return err('아직 통보된 2차 사용시기 지정 통보서가 없습니다.');
      const sg = normalizeSign(p, emp.name);
      if (sg.error) return err(sg.error);
      const now = new Date().toISOString();
      await db.prepare('UPDATE promotions SET ack_name=?,ack_sign=?,ack_sign_img=?,ack_submitted_at=?,updated_at=? WHERE id=?')
        .bind(sg.sign.name, sg.sign.type, sg.sign.img, now, now, row.id).run();
      return json({ ok: true, submittedAt: now });
    }
    case 'setEmployeeStatus': {
      await auth(req, db, 'admin');
      const emp = await db.prepare('SELECT * FROM employees WHERE id=?').bind(String(p.id || '')).first();
      if (!emp || !emp.active) return err('직원 정보를 찾을 수 없습니다.', 404);
      const action = String(p.action || '');
      if (action === 'resign') {
        const d = String(p.resignDate || '').trim() || kstToday();
        if (!isYmd(d)) return err('퇴사일은 날짜 형식으로 넣어 주세요.');
        await db.prepare("UPDATE employees SET status='resigned',resign_date=? WHERE id=?").bind(d, emp.id).run();
        const yrs = new Set((await db.prepare('SELECT DISTINCT year FROM promotions WHERE emp_id=?').bind(emp.id).all()).results.map(r => String(r.year)));
        yrs.add(kstToday().slice(0, 4)); yrs.add(d.slice(0, 4));
        for (const y of yrs) await syncPromotions(db, y);
        return json({ ok: true, status: 'resigned', resignDate: d, name: emp.name });
      }
      if (action === 'restore') {
        await db.prepare("UPDATE employees SET status='active',resign_date='' WHERE id=?").bind(emp.id).run();
        const yrs = new Set((await db.prepare('SELECT DISTINCT year FROM promotions WHERE emp_id=?').bind(emp.id).all()).results.map(r => String(r.year)));
        yrs.add(kstToday().slice(0, 4));
        for (const y of yrs) await syncPromotions(db, y);
        return json({ ok: true, status: 'active', name: emp.name });
      }
      return err('알 수 없는 요청입니다.');
    }
    // ---------- 관리자 전체 백업 / 복원 ----------
    case 'admin/restore': {
      const s = await auth(req, db, 'admin');
      const v = validateBackup(p.backup);
      if (v.error) return err(v.error);
      const cur = {
        employees: (await db.prepare('SELECT COUNT(*) c FROM employees WHERE active=1').first()).c,
        requests: (await db.prepare('SELECT COUNT(*) c FROM requests').first()).c,
        promotions: (await db.prepare('SELECT COUNT(*) c FROM promotions').first()).c,
      };
      const d = v.data;
      const counts = { employees: d.employees.length, requests: d.requests.length, promotions: d.promotions.length,
        contracts: d.contracts ? d.contracts.length : 0, refusal_notices: d.refusal_notices ? d.refusal_notices.length : 0,
        mail_logs: d.mail_logs ? d.mail_logs.length : 0, sync_logs: d.sync_logs ? d.sync_logs.length : 0,
        settings: Object.keys(d.settings).length };
      const preview = { exportedAt: v.exportedAt, schemaVersion: v.schemaVersion, counts, current: cur, warnings: v.warnings,
        ignoredSettings: v.ignoredSettings,
        employees: { active: d.employees.filter(e => (e.status || 'active') !== 'resigned').length, resigned: d.employees.filter(e => e.status === 'resigned').length } };
      if (p.mode !== 'confirm') return json({ ok: true, preview, needConfirm: true });
      if (p.confirm !== true) return err('복원하려면 백업 내용을 확인했다는 체크(confirm)가 필요합니다.');
      const r = await applyRestore(db, d, s.user);
      return json({ ok: true, restored: counts, restoredAt: r.restoredAt,
        notes: ['관리자 비밀번호와 기기 푸쉬 구독은 현재 값이 유지됩니다.', '직원 로그인 세션은 정리되어 다시 로그인해야 합니다.'] });
    }
    // ---------- 근로자 관리 프로그램 (/hr): 동기화 키·근로계약서 ----------
    case 'syncKeyGenerate': {
      await auth(req, db, 'admin');
      const key = 'vm_sync_' + randHex(24);
      await setSetting(db, 'syncApiKeyHash', await sha256(key));
      return json({ ok: true, syncKey: key, note: '이 키는 지금 한 번만 보입니다. 안전한 곳에 보관하세요.' });
    }
    case 'syncKeyRevoke': {
      await auth(req, db, 'admin');
      await setSetting(db, 'syncApiKeyHash', '');
      return json({ ok: true });
    }
    case 'contractData': {
      await auth(req, db, 'admin');
      const year = String(p.year || kstToday().slice(0, 4));
      const rows = (await db.prepare('SELECT id,emp_id,year,template_type,data_json,status,created_at,updated_at FROM contracts WHERE year=? ORDER BY updated_at DESC').bind(year).all()).results || [];
      const pct = s => { try { return JSON.parse(s || '{}') || {}; } catch (e) { return {}; } };
      return json({ ok: true, year, templates: CONTRACT_TEMPLATES, presets: CONTRACT_PRESETS, dutyPresets: CONTRACT_DUTY_PRESETS,
        leaveTypes: CONTRACT_LEAVE_TYPES, riskWarning: CONTRACT_RISK_WARNING,
        contracts: rows.map(c => ({ id: c.id, empId: c.emp_id, year: c.year, templateType: c.template_type,
        templateName: contractTemplateName(c.template_type), status: c.status, createdAt: c.created_at, updatedAt: c.updated_at, url: '/api/contract/' + c.id, data: pct(c.data_json) })) });
    }
    case 'contractSave': {
      await auth(req, db, 'admin');
      const emp = await db.prepare('SELECT * FROM employees WHERE id=?').bind(String(p.empId || '')).first();
      if (!emp) return err('직원 정보를 찾을 수 없습니다.', 404);
      const templateType = CONTRACT_TEMPLATES.some(t => t.id === p.templateType) ? p.templateType : 'fixed';
      const year = String(p.year || kstToday().slice(0, 4));
      if (!/^\d{4}$/.test(year)) return err('연도가 올바르지 않습니다.');
      const set = await settings(db);
      const base = buildContractData(emp, templateType, set);
      const given = (p.data && typeof p.data === 'object') ? p.data : {};
      const data = { ...base, ...given };
      const str = (v, max) => String(v ?? '').trim().slice(0, max || 200);
      data.employerName = str(data.employerName, 80); data.ceoName = str(data.ceoName, 40); data.employerAddr = str(data.employerAddr, 200);
      data.workerName = str(data.workerName || emp.name, 40); data.workerAddr = str(data.workerAddr, 200); data.workerPhone = str(data.workerPhone, 40);
      data.contractStart = isYmd(normDateStr(data.contractStart)) ? normDateStr(data.contractStart) : '';
      data.contractEnd = templateType === 'open' ? '' : (isYmd(normDateStr(data.contractEnd)) ? normDateStr(data.contractEnd) : '');
      if (data.contractStart && data.contractEnd && data.contractEnd < data.contractStart) return err('계약종료일은 계약시작일보다 빠를 수 없습니다.');
      data.birthDate = isYmd(normDateStr(data.birthDate)) ? normDateStr(data.birthDate) : '';
      data.workplace = str(data.workplace, 80); data.duties = str(data.duties, 1000);
      data.payDay = str(data.payDay, 40) || '익월 5일'; data.totalWage = str(data.totalWage, 20);
      data.date = isYmd(normDateStr(data.date)) ? normDateStr(data.date) : kstToday();
      data.note = str(data.note, 300);
      // v1.2.1 근로계약서 옵션(data_json 확장 — 기존 3종 양식 id는 그대로 유지)
      data.dutyPreset = str(data.dutyPreset, 20) || 'custom';
      data.dutiesChange = CONTRACT_DUTY_CHANGES.includes(data.dutiesChange) ? data.dutiesChange : 'standard';
      data.leaveType = CONTRACT_LEAVE_TYPES.includes(data.leaveType) ? data.leaveType : (templateType === 'short' ? 'none_short' : 'promote');
      if (templateType === 'short') data.leaveType = 'none_short'; // 초단시간(주 15시간 미만)은 법령 기준 강제 — 연차 부과 문구와 모순 금지
      data.wageNoteType = CONTRACT_WAGE_NOTE_TYPES.includes(data.wageNoteType) ? data.wageNoteType : 'standard';
      data.settleNote = contractBool(data.settleNote);
      data.succession = contractBool(data.succession);
      data.successionCompany = str(data.successionCompany, 80);
      data.workplaceMode = CONTRACT_WORKPLACE_MODES.includes(data.workplaceMode) ? data.workplaceMode : 'building';
      data.weeklyHolidayDays = Math.min(7, Math.max(1, Math.round(Number(data.weeklyHolidayDays) || 1)));
      data.dismissType = CONTRACT_DISMISS_TYPES.includes(data.dismissType) ? data.dismissType : 'standard';
      data.includeContractTermination = contractBool(data.includeContractTermination);
      data.includeWageDeduction50 = contractBool(data.includeWageDeduction50);
      data.junyong = contractBool(data.junyong);
      data.specialNote = str(data.specialNote, 300);
      data.eSign = !(data.eSign === false || data.eSign === 'false' || data.eSign === 0 || data.eSign === '0');
      data.wageComponents = (Array.isArray(data.wageComponents) ? data.wageComponents : []).slice(0, 8).map(x => ({
        label: str(x && x.label, 30), amount: String((x && x.amount) ?? '').replace(/[^0-9]/g, '').slice(0, 12),
      })).filter(x => x.label || x.amount);
      data.workRows = (Array.isArray(data.workRows) ? data.workRows : []).slice(0, 8).map(w => ({ day: str(w && w.day, 20), time: str(w && w.time, 40), breakH: str(w && w.breakH, 10), workH: str(w && w.workH, 10), hourly: str(w && w.hourly, 20), wage: str(w && w.wage, 20) }));
      if (!data.workRows.length) data.workRows = base.workRows;
      if (!data.workerName) return err('근로자 성명을 입력해 주세요.');
      const now = new Date().toISOString();
      let existing = p.id ? await db.prepare('SELECT * FROM contracts WHERE id=?').bind(String(p.id)).first() : null;
      if (p.id && !existing) return err('계약서를 찾을 수 없습니다.', 404);
      if (!existing) existing = await db.prepare('SELECT * FROM contracts WHERE emp_id=? AND year=? AND template_type=?').bind(emp.id, year, templateType).first();
      await setSetting(db, 'employerCeo', data.ceoName);
      await setSetting(db, 'employerAddr', data.employerAddr);
      const id = existing ? existing.id : crypto.randomUUID();
      if (existing) {
        await db.prepare("UPDATE contracts SET year=?,template_type=?,data_json=?,status='작성완료',updated_at=? WHERE id=?")
          .bind(year, templateType, JSON.stringify(data), now, id).run();
      } else {
        await db.prepare("INSERT INTO contracts(id,emp_id,year,template_type,data_json,status,created_at,updated_at) VALUES(?,?,?,?,?,'작성완료',?,?)")
          .bind(id, emp.id, year, templateType, JSON.stringify(data), now, now).run();
      }
      return json({ ok: true, id, url: '/api/contract/' + id, year, templateType, templateName: contractTemplateName(templateType), updatedAt: now });
    }
    case 'contractDelete': {
      await auth(req, db, 'admin');
      await db.prepare('DELETE FROM contracts WHERE id=?').bind(String(p.id || '')).run();
      return json({ ok: true });
    }
    // ---------- 명부 엑셀 일괄 동기화 (화면 + Google Drive 자동 푸시용 JSON API) ----------
    case 'sync/employees': {
      const hdr = (req.headers.get('X-Sync-Key') || req.headers.get('X-API-Key') || '').trim();
      let actor = '';
      if (hdr) {
        const set = await settings(db);
        if (!set.syncApiKeyHash || await sha256(hdr) !== set.syncApiKeyHash) return err('권한이 없습니다.', 401);
        actor = 'sync-key';
      } else {
        const s = await auth(req, db, 'admin');
        actor = s.user;
      }
      const r = await runEmployeeSync(db, p, actor);
      if (r.error) return err(r.error, r.status || 400);
      return json(r);
    }
    // ---------- 연차관리 프로그램 (/leave): 10월 사용일 랜덤 지정 ----------
    case 'promotionRandomAssign': {
      await auth(req, db, 'admin');
      const today = kstToday();
      const Y = String(p.year || today.slice(0, 4));
      if (!/^\d{4}$/.test(Y)) return err('대상 연도를 올바르게 선택해 주세요.');
      if (p.commit === true && Array.isArray(p.assignments)) {
        const note = String(p.note ?? '').slice(0, 1000);
        const date = isYmd(p.date) ? p.date : today;
        if (!isYmd(date) || date.slice(0, 4) !== Y) return err(`통보일은 대상 연도(${Y}) 안의 날짜여야 합니다.`);
        const now = new Date().toISOString();
        const saved = [];
        let totalDays = 0;
        for (const a of p.assignments) {
          const row = await db.prepare('SELECT * FROM promotions WHERE id=? AND year=?').bind(String(a.promoId || ''), Y).first();
          if (!row) return err('연차촉진 대상자를 찾을 수 없습니다.', 404);
          const dates = (Array.isArray(a.dates) ? a.dates : []).map(d => ({ date: normDateStr(d && (d.date || d)), days: d && d.days !== undefined ? Number(d.days) : 1 }))
            .filter(d => d.date).sort((x, y) => x.date < y.date ? -1 : 1);
          if (!dates.length) return err(`${row.name}: 지정할 날짜가 없습니다.`);
          const seen = new Set();
          let sum = 0;
          for (const d of dates) {
            if (!isYmd(d.date) || d.date.slice(0, 4) !== Y) return err(`${row.name}: ${d.date} 은(는) ${Y}년 날짜가 아닙니다.`);
            if (seen.has(d.date)) return err(`${row.name}: 같은 날짜(${d.date})가 두 번 들어 있습니다.`);
            seen.add(d.date);
            if (![0.5, 1].includes(d.days)) return err(`${row.name}: 일수는 반차(0.5) 또는 1일만 지정할 수 있습니다.`);
            sum = round2(sum + d.days);
          }
          const remain = Number(row.remain) || 0;
          if (sum > remain) return err(`${row.name}: 잔여 연차(${remain}일)보다 많은 날짜를 지정할 수 없습니다. (현재 ${sum}일)`);
          await db.prepare('UPDATE promotions SET n2_date=?,n2_dates=?,n2_note=?,n2_saved_at=?,updated_at=? WHERE id=?')
            .bind(date, JSON.stringify(dates), note || row.n2_note || '', row.n2_saved_at || now, now, row.id).run();
          saved.push({ promoId: row.id, name: row.name, days: sum, count: dates.length });
          totalDays = round2(totalDays + sum);
        }
        return json({ ok: true, committed: true, year: Y, saved: saved.length, totalDays, savedList: saved });
      }
      // 미리보기: 잔여 1일 이상 미제출·촉진 대상(퇴사자·예외자·이미 2차 확인완료 제외)에게 평일을 겹치지 않게 랜덤 배정
      const range = normalizeAssignRange(p, Y);
      if (range.error) return err(range.error);
      const pool = assignableWeekdays(range);
      if (!pool.length) return err('지정 기간에 배정할 평일이 없습니다. 기간·제외 공휴일을 확인해 주세요.');
      await syncPromotions(db, Y);
      const { results: rows } = await db.prepare('SELECT * FROM promotions WHERE year=?').bind(Y).all();
      const valid = rows.map(r => promoPublic(r, today)).filter(r => !r.resigned && !isExemptVal(r.exempt) && r.remain > 0 && !r.ackSubmittedAt && r.planDays < r.remain);
      const assignments = [], skipped = [];
      for (const r of valid) {
        const need = round2(r.remain);
        const cnt = Math.ceil(need);
        if (cnt > pool.length) { skipped.push({ name: r.name, reason: `잔여 ${need}일 > 배정 가능 평일 ${pool.length}일` }); continue; }
        const picked = cryptoShuffle(pool).slice(0, cnt).sort();
        const frac = round2(need - Math.floor(need));
        const dates = picked.map((d, i) => ({ date: d, days: (frac > 0 && i === picked.length - 1) ? frac : 1 }));
        assignments.push({ promoId: r.id, empId: r.empId, user: r.user, name: r.name, company: r.company, dept: r.dept, pos: r.pos, region: r.region, building: r.building, remain: need, dates, totalDays: round2(dates.reduce((s, x) => s + x.days, 0)) });
      }
      assignments.sort((a, b) => String(a.region).localeCompare(String(b.region), 'ko') || String(a.building).localeCompare(String(b.building), 'ko') || String(a.name).localeCompare(String(b.name), 'ko'));
      return json({ ok: true, preview: true, year: Y, today, range, poolDays: pool.length, eligibleCount: assignments.length, skipped,
        totalDays: round2(assignments.reduce((s, a) => s + a.totalDays, 0)), assignments });
    }
    // ---------- 노무수령거부통지서(근로거부촉구서) ----------
    case 'refusalData': {
      await auth(req, db, 'admin');
      return json(await refusalDataFor(db, p.year));
    }
    case 'refusalIssue': {
      await auth(req, db, 'admin');
      const year = String(p.year || kstToday().slice(0, 4));
      const ids = Array.isArray(p.promoIds) ? p.promoIds.map(String) : (p.promoId ? [String(p.promoId)] : []);
      if (!ids.length) return err('발행할 대상을 선택해 주세요.');
      if (ids.length > 200) return err('한 번에 200명까지 발행할 수 있습니다.');
      const data = await refusalDataFor(db, year);
      const now = new Date().toISOString();
      const note = String(p.note ?? '').slice(0, 500);
      const issued = [], skipped = [];
      for (const pid of ids) {
        const it = data.items.find(x => String(x.promoId) === pid);
        if (!it) { skipped.push({ promoId: pid, reason: '2차 사용일 지정 통보 대상이 아닙니다.' }); continue; }
        if (!it.missedDates.length) { skipped.push({ promoId: pid, name: it.name, reason: '연차계 미제출 지정일이 없어 발행 대상이 아닙니다.' }); continue; }
        const targetDate = it.missedDates.join(',');
        const row = await db.prepare('SELECT * FROM refusal_notices WHERE promo_id=? AND year=?').bind(pid, year).first();
        if (row) {
          await db.prepare("UPDATE refusal_notices SET target_date=?, note=?, user=?, name=?, company=?, dept=?, building=?, status=CASE WHEN sent_at<>'' THEN '발송완료' ELSE '발행완료' END WHERE id=?")
            .bind(targetDate, note || row.note || '', it.user, it.name, it.company, it.dept, it.building, row.id).run();
          issued.push({ id: row.id, promoId: pid, name: it.name, url: '/api/refusal/' + row.id, updated: true });
        } else {
          const nid = crypto.randomUUID();
          await db.prepare(`INSERT INTO refusal_notices(id,year,promo_id,emp_id,user,name,company,dept,building,target_date,status,issued_at,sent_at,mail_status,mail_error,ack_at,note)
            VALUES(?,?,?,?,?,?,?,?,?,?,'발행완료',?,'','','','',?)`)
            .bind(nid, year, pid, it.empId, it.user, it.name, it.company, it.dept, it.building, targetDate, now, note).run();
          issued.push({ id: nid, promoId: pid, name: it.name, url: '/api/refusal/' + nid, updated: false });
        }
      }
      return json({ ok: true, year, issued: issued.length, issuedList: issued, skipped });
    }
    // ---------- 이메일 발송 관리 (Resend) ----------
    case 'mailPreview': {
      await auth(req, db, 'admin');
      const origin = p.origin || new URL(req.url).origin;
      const doc = await buildMailDoc(db, env, String(p.docType || ''), String(p.docId || ''), origin);
      if (doc.error) return err(doc.error, doc.status || 400);
      return json({ ok: true, ...doc, mailConfigured: !!env.RESEND_API_KEY });
    }
    case 'mailSend': {
      await auth(req, db, 'admin');
      const origin = p.origin || new URL(req.url).origin;
      const docType = String(p.docType || ''), docId = String(p.docId || '');
      const r = await sendMailDoc(env, db, docType, docId, { origin, to: p.to });
      if (r.blocked) {
        const doc = await buildMailDoc(db, env, docType, docId, origin);
        return json({ ok: false, configured: false, code: r.code, error: r.error,
          preview: doc.error ? null : { docType: doc.docType, docId: doc.docId, to: doc.to, subject: doc.subject, text: doc.text, html: doc.html, printUrl: doc.printUrl, title: doc.title, name: doc.name } }, 400);
      }
      if (!r.ok) return json({ ok: false, code: r.code || '', error: r.error || '이메일 발송에 실패했습니다.',
        preview: r.doc ? { to: r.doc.to, subject: r.doc.subject, text: r.doc.text, html: r.doc.html, printUrl: r.doc.printUrl, name: r.doc.name, title: r.doc.title } : null }, r.status || 400);
      return json({ ok: true, id: r.id, providerId: r.providerId, to: r.to, subject: r.subject, sentAt: r.sentAt, provider: 'Resend' });
    }
    case 'mailSendBulk': {
      await auth(req, db, 'admin');
      const docType = String(p.docType || 'refusal');
      const docIds = Array.isArray(p.docIds) ? p.docIds.map(String).slice(0, 60) : [];
      if (!docIds.length) return err('발송할 서류를 선택해 주세요.');
      if (!env.RESEND_API_KEY) return json({ ok: false, configured: false, code: 'MAIL_NOT_CONFIGURED', error: MAIL_NOT_CONFIGURED_MSG, results: [] }, 400);
      const origin = p.origin || new URL(req.url).origin;
      const results = [];
      for (const id of docIds) {
        const r = await sendMailDoc(env, db, docType, id, { origin });
        results.push({ docId: id, ok: !!r.ok, to: r.to || (r.doc && r.doc.to) || '', name: (r.doc && r.doc.name) || '', error: r.ok ? '' : (r.error || ''), code: r.code || '', providerId: r.providerId || '' });
      }
      return json({ ok: results.some(x => x.ok), sent: results.filter(x => x.ok).length, failed: results.filter(x => !x.ok).length, results });
    }
    case 'mailLogs': {
      await auth(req, db, 'admin');
      const { results } = await db.prepare('SELECT * FROM mail_logs ORDER BY sent_at DESC LIMIT 100').all();
      return json({ ok: true, configured: !!env.RESEND_API_KEY, logs: (results || []).map(l => ({ id: l.id, year: l.year, empId: l.emp_id, toEmail: l.to_email, docType: l.doc_type, docId: l.doc_id, subject: l.subject, status: l.status, provider: l.provider, providerId: l.provider_id, error: l.error, sentAt: l.sent_at })) });
    }
    default: return err('알 수 없는 요청입니다.', 404);
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      // 업데이트 확인: 화면 버전 + GitHub 최신 릴리즈 (외부 API가 실패해도 로컬 버전만으로 정상 응답)
      if (url.pathname === '/api/version') {
        const gh = await latestGithubRelease();
        return new Response(JSON.stringify({ ok: true, version: APP_VERSION, build: APP_BUILD, runtime: 'cloudflare-workers', repo: RELEASE_REPO, github: gh }),
          { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
      }
      if (url.pathname.startsWith('/api/')) await ensureSchema(env.DB);
      // 관리자 전체 백업 내려받기 (JSON)
      if (url.pathname === '/api/admin/backup') {
        await auth(req, env.DB, 'admin');
        const backup = await buildBackup(env.DB);
        await setSetting(env.DB, 'lastBackupAt', new Date().toISOString());
        const fname = 'vacation-backup-' + kstToday() + '.json';
        return new Response(JSON.stringify(backup, null, 1), { headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="${fname}"`, 'Cache-Control': 'no-store' } });
      }
      // 확장 명부 템플릿(JSON) — 화면에서 엑셀(.xlsx)로 저장한다. 관리자 또는 동기화 키
      if (url.pathname === '/api/exportEmployeesTemplate') {
        const hdr = (req.headers.get('X-Sync-Key') || req.headers.get('X-API-Key') || '').trim();
        if (hdr) {
          const set = await settings(env.DB);
          if (!set.syncApiKeyHash || await sha256(hdr) !== set.syncApiKeyHash) return err('권한이 없습니다.', 401);
        } else {
          await auth(req, env.DB, 'admin');
        }
        return new Response(JSON.stringify(await buildEmployeesTemplate(env.DB, url.searchParams.get('year') || undefined)),
          { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
      }
      // 근로계약서 인쇄용 화면 — 로그인 필수: 관리자 또는 그 계약서의 직원 본인만
      if (url.pathname.startsWith('/api/contract/')) {
        const s = await docSession(req, env.DB);
        if (!s) return err('권한이 없습니다.', 401);
        const id = decodeURIComponent(url.pathname.slice('/api/contract/'.length));
        const c = await env.DB.prepare('SELECT * FROM contracts WHERE id=?').bind(id).first();
        if (!c) return err('근로계약서를 찾을 수 없습니다.', 404);
        const emp = await env.DB.prepare('SELECT * FROM employees WHERE id=?').bind(c.emp_id).first();
        const owner = emp ? emp.user : '';
        if (!canViewDoc(s, owner)) return err('본인 문서만 볼 수 있습니다.', 403);
        let data = {};
        try { data = JSON.parse(c.data_json || '{}') || {}; } catch (e) {}
        return new Response(contractHtml({ ...c, data }, url.origin), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
      }
      // 노무수령거부통지서 인쇄용 화면 — 로그인 필수: 관리자 또는 그 통지서의 본인만
      if (url.pathname.startsWith('/api/refusal/')) {
        const s = await docSession(req, env.DB);
        if (!s) return err('권한이 없습니다.', 401);
        const id = decodeURIComponent(url.pathname.slice('/api/refusal/'.length));
        const r = await env.DB.prepare('SELECT * FROM refusal_notices WHERE id=?').bind(id).first();
        if (!r) return err('노무수령거부통지서를 찾을 수 없습니다.', 404);
        if (!canViewDoc(s, r.user)) return err('본인 문서만 볼 수 있습니다.', 403);
        const promo = r.promo_id ? await env.DB.prepare('SELECT * FROM promotions WHERE id=?').bind(r.promo_id).first() : null;
        const set = await settings(env.DB);
        return new Response(refusalHtml(r, promo, set, url.origin, set.approver1 || '담당'), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
      }
      // 연차촉진 고지서 인쇄용 화면 (A4 1장, /api/pdf/:id와 같은 방식으로 번호로 바로 열기)
      // 세 경로 모두 로그인 필수: 관리자이거나 그 문서의 주인(로그인 아이디 일치)만 열 수 있다.
      if (url.pathname.startsWith('/api/notice/')) {
        const s = await docSession(req, env.DB);
        if (!s) return err('권한이 없습니다.', 401);
        const id = decodeURIComponent(url.pathname.slice('/api/notice/'.length));
        const stage = url.searchParams.get('stage') === '2' ? 2 : 1;
        const p = await env.DB.prepare('SELECT * FROM promotions WHERE id=?').bind(id).first();
        if (!p) return err('연차촉진 고지서를 찾을 수 없습니다.', 404);
        if (!canViewDoc(s, p.user)) return err('본인 문서만 볼 수 있습니다.', 403);
        if (stage === 1 && !p.n1_saved_at) return err('아직 작성되지 않은 1차 촉구서입니다.', 404);
        if (stage === 2 && !p.n2_saved_at) return err('아직 작성되지 않은 2차 통보서입니다.', 404);
        return new Response(promoNoticeHtml(p, stage, await settings(env.DB), url.origin),
          { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
      }
      if (url.pathname.startsWith('/api/pdf/')) {
        const s = await docSession(req, env.DB);
        if (!s) return err('권한이 없습니다.', 401);
        const id = decodeURIComponent(url.pathname.slice('/api/pdf/'.length));
        const r = await env.DB.prepare('SELECT * FROM requests WHERE id=?').bind(id).first();
        if (!r) return err('신청서를 찾을 수 없습니다.', 404);
        if (!canViewDoc(s, r.user)) return err('본인 문서만 볼 수 있습니다.', 403);
        const emp = await env.DB.prepare('SELECT * FROM employees WHERE id=?').bind(r.emp_id).first();
        const bal = emp ? await balance(env.DB, emp, String(r.start).slice(0, 4)) : null;
        return new Response(formHtml(r, await settings(env.DB), bal),
          { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
      }
      if (url.pathname.startsWith('/api/attachment/')) {
        const s = await docSession(req, env.DB);
        if (!s) return err('권한이 없습니다.', 401);
        const id = decodeURIComponent(url.pathname.slice('/api/attachment/'.length));
        const r = await env.DB.prepare('SELECT * FROM requests WHERE id=?').bind(id).first();
        if (!r) return err('첨부 파일이 없습니다.', 404);
        if (!canViewDoc(s, r.user)) return err('본인 문서만 볼 수 있습니다.', 403);
        if (!r.attachment_key || !env.FILES) return err('첨부 파일이 없습니다.', 404);
        const obj = await env.FILES.get(r.attachment_key);
        if (!obj) return err('첨부 파일이 없습니다.', 404);
        return new Response(obj.body, { headers: {
          'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
          'Cache-Control': 'private, no-store',
          'Content-Disposition': 'attachment; filename*=UTF-8\'\'' + encodeURIComponent(r.attachment_name || 'file') } });
      }
      if (url.pathname.startsWith('/api/')) {
        return await handleApi(req, env, url.pathname.slice('/api/'.length));
      }
      return env.ASSETS.fetch(req);
    } catch (e) {
      return err(e.message || '서버 오류', /로그인|권한/.test(e.message || '') ? 401 : 500);
    }
  }
};
