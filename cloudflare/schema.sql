CREATE TABLE IF NOT EXISTS employees (
  id TEXT PRIMARY KEY, user TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  company TEXT DEFAULT '', dept TEXT DEFAULT '', pos TEXT DEFAULT '',
  total REAL DEFAULT 0, used_base REAL DEFAULT 0,
  pw_hash TEXT NOT NULL, salt TEXT NOT NULL,
  must_change INTEGER DEFAULT 1, active INTEGER DEFAULT 1, is_admin INTEGER DEFAULT 0,
  region TEXT DEFAULT '', building TEXT DEFAULT '', hire_date TEXT DEFAULT '',
  promo_exempt TEXT DEFAULT '', resign_date TEXT DEFAULT '', status TEXT DEFAULT 'active',
  email TEXT DEFAULT '', phone TEXT DEFAULT '', work_type TEXT DEFAULT '',
  contract_start TEXT DEFAULT '', contract_end TEXT DEFAULT '', work_hours TEXT DEFAULT '',
  work_hours_label TEXT DEFAULT '', work_days TEXT DEFAULT '', base_pay REAL DEFAULT 0, meal_pay REAL DEFAULT 0,
  other_pay REAL DEFAULT 0, pay_day TEXT DEFAULT '', address TEXT DEFAULT '',
  birth_date TEXT DEFAULT '', memo TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY, emp_id TEXT, user TEXT, name TEXT, company TEXT,
  dept TEXT, pos TEXT, kind TEXT, etc TEXT, start TEXT, end TEXT,
  days REAL, reason TEXT, evidence TEXT, status TEXT DEFAULT '대기',
  reject_reason TEXT DEFAULT '', created_at TEXT, decided_at TEXT DEFAULT '',
  attachment_key TEXT DEFAULT '', attachment_name TEXT DEFAULT '', cancel_of TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS devices (
  token TEXT PRIMARY KEY, platform TEXT DEFAULT '', user TEXT, updated_at TEXT, sub TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user TEXT, role TEXT, expires TEXT
);
-- 연차촉진(미사용 연차 사용 촉구·사용시기 지정 통보) — 직원 1명 × 연도 1행
CREATE TABLE IF NOT EXISTS promotions (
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
CREATE INDEX IF NOT EXISTS idx_promotions_year_emp ON promotions(year, emp_id);
-- 근로계약서 자동 작성(직원 1명 × 연도 × 양식)
CREATE TABLE IF NOT EXISTS contracts (
  id TEXT PRIMARY KEY, emp_id TEXT NOT NULL, year TEXT DEFAULT '', template_type TEXT DEFAULT 'fixed',
  data_json TEXT DEFAULT '', status TEXT DEFAULT '작성완료', created_at TEXT DEFAULT '', updated_at TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_contracts_emp ON contracts(emp_id, year);
-- 노무수령거부통지서(근로거부촉구서) — 연차 지정일 미제출 직원 1명 × 연도 1건
CREATE TABLE IF NOT EXISTS refusal_notices (
  id TEXT PRIMARY KEY, year TEXT DEFAULT '', promo_id TEXT DEFAULT '', emp_id TEXT DEFAULT '',
  user TEXT DEFAULT '', name TEXT DEFAULT '', company TEXT DEFAULT '', dept TEXT DEFAULT '', building TEXT DEFAULT '',
  target_date TEXT DEFAULT '', status TEXT DEFAULT '발행완료', issued_at TEXT DEFAULT '', sent_at TEXT DEFAULT '',
  mail_status TEXT DEFAULT '', mail_error TEXT DEFAULT '', ack_at TEXT DEFAULT '', note TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_refusal_year_emp ON refusal_notices(year, emp_id);
-- 이메일 발송 로그(Resend)
CREATE TABLE IF NOT EXISTS mail_logs (
  id TEXT PRIMARY KEY, year TEXT DEFAULT '', emp_id TEXT DEFAULT '', to_email TEXT DEFAULT '',
  doc_type TEXT DEFAULT '', doc_id TEXT DEFAULT '', subject TEXT DEFAULT '', status TEXT DEFAULT '',
  provider TEXT DEFAULT '', provider_id TEXT DEFAULT '', error TEXT DEFAULT '', sent_at TEXT DEFAULT ''
);
-- 명부 엑셀 일괄 동기화 이력
CREATE TABLE IF NOT EXISTS sync_logs (
  id TEXT PRIMARY KEY, at TEXT DEFAULT '', source TEXT DEFAULT '', actor TEXT DEFAULT '',
  added INTEGER DEFAULT 0, updated INTEGER DEFAULT 0, resigned INTEGER DEFAULT 0, unchanged INTEGER DEFAULT 0, detail TEXT DEFAULT ''
);
-- 관리자 초기 로그인 admin / admin (로그인 후 꼭 변경)
INSERT OR IGNORE INTO settings(key,value) VALUES
  ('adminSalt','7fc3f4845cde8adcc588a04921a5a51c'),
  ('adminPwHash','86acf6bd9833cac9467994c1453a90538fc809f77cd7abe2c8759da1dcdba7ee'),
  ('approver1','담당'), ('company','');
