CREATE TABLE IF NOT EXISTS employees (
  id TEXT PRIMARY KEY, user TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  company TEXT DEFAULT '', dept TEXT DEFAULT '', pos TEXT DEFAULT '',
  total REAL DEFAULT 0, used_base REAL DEFAULT 0,
  pw_hash TEXT NOT NULL, salt TEXT NOT NULL,
  must_change INTEGER DEFAULT 1, active INTEGER DEFAULT 1, is_admin INTEGER DEFAULT 0,
  region TEXT DEFAULT '', building TEXT DEFAULT '', hire_date TEXT DEFAULT '',
  promo_exempt TEXT DEFAULT '', resign_date TEXT DEFAULT '', status TEXT DEFAULT 'active'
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
-- 관리자 초기 로그인 admin / admin (로그인 후 꼭 변경)
INSERT OR IGNORE INTO settings(key,value) VALUES
  ('adminSalt','7fc3f4845cde8adcc588a04921a5a51c'),
  ('adminPwHash','86acf6bd9833cac9467994c1453a90538fc809f77cd7abe2c8759da1dcdba7ee'),
  ('approver1','담당'), ('company','');
