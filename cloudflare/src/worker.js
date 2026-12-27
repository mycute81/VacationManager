// VacationManager Cloudflare Worker: D1(데이터) + R2(증빙 파일) + Firebase 푸쉬
// 실명 명부는 코드에 없다. 관리자 화면 엑셀 가져오기로 D1에만 저장된다.
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const randHex = (n = 16) => hex(crypto.getRandomValues(new Uint8Array(n)).buffer);
// 앱 버전(화면 하단/헤더 표시 및 업데이트 확인용). 기능이 바뀌면 index.html의 APP_VERSION과 함께 올린다.
const APP_VERSION = '1.1.0';
const APP_BUILD = 'cloudflare-2026-12-27b';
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
  promoExempt: e.promo_exempt || '', resignDate: e.resign_date || '', status: e.status || 'active' });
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

// ---------- 관리자 전체 백업 / 복원 ----------
const BACKUP_FORMAT = 'vacation-manager-backup';
const BACKUP_VERSION = 2;
// 비밀 인증정보·임시 값: 백업에 넣지 않고 복원해도 현재 값을 유지한다.
const BACKUP_EXCLUDED_SETTINGS = ['adminSalt', 'adminPwHash', 'vapidPriv', 'vapidPub', 'lastBackupAt', 'lastRestoreAt'];
const BACKUP_EXCLUDED_TABLES = ['devices', 'sessions'];
const BACKUP_COLUMNS = {
  employees: ['id', 'user', 'name', 'company', 'dept', 'pos', 'total', 'used_base', 'pw_hash', 'salt', 'must_change', 'active', 'is_admin', 'region', 'building', 'hire_date', 'promo_exempt', 'resign_date', 'status'],
  requests: ['id', 'emp_id', 'user', 'name', 'company', 'dept', 'pos', 'kind', 'etc', 'start', 'end', 'days', 'reason', 'evidence', 'status', 'reject_reason', 'created_at', 'decided_at', 'attachment_key', 'attachment_name', 'cancel_of'],
  promotions: ['id', 'year', 'emp_id', 'user', 'name', 'company', 'dept', 'pos', 'region', 'building', 'hire_date', 'total', 'used', 'remain', 'exempt', 'exempt_auto', 'exempt_note', 'emp_status', 'resign_date', 'n1_date', 'n1_deadline', 'n1_note', 'n1_saved_at', 'plan_dates', 'plan_note', 'plan_name', 'plan_sign', 'plan_sign_img', 'plan_submitted_at', 'n2_date', 'n2_dates', 'n2_note', 'n2_saved_at', 'ack_name', 'ack_sign', 'ack_sign_img', 'ack_submitted_at', 'created_at', 'updated_at'],
};
const BACKUP_NUM_COLS = { employees: ['total', 'used_base', 'must_change', 'active', 'is_admin'], requests: ['days'], promotions: ['total', 'used', 'remain', 'exempt_auto'] };
async function buildBackup(db) {
  const employees = (await db.prepare('SELECT * FROM employees ORDER BY user').all()).results;
  const requests = (await db.prepare('SELECT * FROM requests ORDER BY created_at').all()).results;
  const promotions = (await db.prepare('SELECT * FROM promotions ORDER BY year, emp_id').all()).results;
  const settingRows = (await db.prepare('SELECT key,value FROM settings').all()).results;
  const settings = {};
  for (const s of settingRows) if (!BACKUP_EXCLUDED_SETTINGS.includes(s.key)) settings[s.key] = s.value;
  return {
    format: BACKUP_FORMAT, schemaVersion: BACKUP_VERSION, app: 'VacationManager (Cloudflare)',
    exportedAt: new Date().toISOString(),
    counts: { employees: employees.length, requests: requests.length, promotions: promotions.length, settings: Object.keys(settings).length },
    excluded: { tables: BACKUP_EXCLUDED_TABLES, settings: BACKUP_EXCLUDED_SETTINGS },
    note: '직원 비밀번호(해시)는 복원 후 기존 비밀번호로 로그인할 수 있도록 포함됩니다. 관리자 비밀번호·기기 푸쉬 구독·로그인 세션은 포함되지 않으며, 복원해도 현재 값이 유지됩니다.',
    data: { employees, requests, promotions, settings },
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
  }
  return { data: { employees, requests, promotions, settings }, warnings, ignoredSettings, schemaVersion: ver, exportedAt: b.exportedAt || '' };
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
      return json({ role: s.role, isEmployee: true, employee: empPublic(emp), today, version: APP_VERSION,
        balance: await balance(db, emp, Number(year)), requests: results.map(reqPublic),
        promotion: promo ? promoPublic(promo, today) : null });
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
      return json({ employees: emps.results.map(empPublic), requests: reqs.results.map(reqPublic),
        settings: { approver1: set.approver1 || '담당', company: set.company || '',
          lastBackupAt: set.lastBackupAt || '', lastRestoreAt: set.lastRestoreAt || '' },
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
      if (existing) {
        await db.prepare('UPDATE employees SET name=?,user=?,company=?,dept=?,pos=?,total=?,used_base=?,region=?,building=?,hire_date=?,promo_exempt=?,active=1 WHERE id=?')
          .bind(e.name, e.user, e.company || '', e.dept || '', e.pos || '',
            Number(e.total) || 0, Number(e.usedBase) || 0, region, building, hireDate, promoExempt, existing.id).run();
        if (e.pw) {
          const salt = randHex();
          await db.prepare('UPDATE employees SET salt=?,pw_hash=?,must_change=1 WHERE id=?')
            .bind(salt, await hashPw(salt, e.pw), existing.id).run();
        }
      } else {
        const salt = randHex(), pw = e.pw || INITIAL_PW;
        await db.prepare(`INSERT INTO employees(id,user,name,company,dept,pos,total,used_base,pw_hash,salt,must_change,active,region,building,hire_date,promo_exempt,resign_date,status)
          VALUES(?,?,?,?,?,?,?,?,?,?,1,1,?,?,?,?,'','active')`)
          .bind(crypto.randomUUID(), e.user, e.name, e.company || '', e.dept || '', e.pos || '',
            Number(e.total) || 0, Number(e.usedBase) || 0, await hashPw(salt, pw), salt,
            region, building, hireDate, promoExempt).run();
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
      const counts = { employees: d.employees.length, requests: d.requests.length, promotions: d.promotions.length, settings: Object.keys(d.settings).length };
      const preview = { exportedAt: v.exportedAt, schemaVersion: v.schemaVersion, counts, current: cur, warnings: v.warnings,
        ignoredSettings: v.ignoredSettings,
        employees: { active: d.employees.filter(e => (e.status || 'active') !== 'resigned').length, resigned: d.employees.filter(e => e.status === 'resigned').length } };
      if (p.mode !== 'confirm') return json({ ok: true, preview, needConfirm: true });
      if (p.confirm !== true) return err('복원하려면 백업 내용을 확인했다는 체크(confirm)가 필요합니다.');
      const r = await applyRestore(db, d, s.user);
      return json({ ok: true, restored: counts, restoredAt: r.restoredAt,
        notes: ['관리자 비밀번호와 기기 푸쉬 구독은 현재 값이 유지됩니다.', '직원 로그인 세션은 정리되어 다시 로그인해야 합니다.'] });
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
