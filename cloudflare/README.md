# VacationManager — Cloudflare 무료 + Firebase 푸쉬

관리자 컴퓨터가 꺼져 있어도 신청·확인·담당자 폰 푸쉬알림이 되는 구조입니다.

## 구조

- **Cloudflare Workers** (무료): 화면 + 서버. 주소 예: `https://vacation-manager.<계정>.workers.dev`
- **Cloudflare D1** (무료): 직원 명부·신청서·설정 저장
- **Cloudflare R2** (무료 구간): 증빙 첨부 파일 저장
- **Firebase Cloud Messaging** (무료): 담당자 폰 푸쉬알림 (컴퓨터 꺼져 있어도 도착)
- GitHub는 코드 공유용. **실명 명부는 저장소에 없고 D1에만** 들어갑니다
- 컴퓨터 exe / 폰 APK는 이 주소를 여는 껍데기 + (APK는) 푸쉬 수신

## 기능

- 관리자 `admin`/`admin` 초기 로그인 (폰·컴퓨터 어디서든, 로그인 후 변경 권장)
- 직원 아이디는 한글 이름 그대로 (동명이인은 이름1, 이름2), 초기 비밀번호 전부 `1234`, 로그인 후 본인이 변경 가능
- 엑셀 명부 가져오기: 사업장→회사명(짧은 표기는 풀네임으로 자동 변환 — ㈜우진→(주)우진디엠씨, ㈜우진경기→(주)우진디엠씨 경기지점, ㈜강동→(주)강동비엠씨, 강동비엠씨는 표기 유지, 선우→선우종합관리), 건물명/부서→부서, 직책/업무→직책, 총 발생연차→총 연차
- 직원마다 회사명, 결재 담당 1칸, 반려 사유
- 오늘 휴가자 명단(날짜 선택)·월 달력·휴가 조회(개인별 횟수/사용일자/남은 일수)
- 신청 목록 이름·회사·날짜 검색 + 기간(겹침) 필터, 신청 목록/오늘 휴가자 명단/휴가 조회/직원 명단 엑셀(.xlsx) 내보내기
- 신청서 양식 화면에서 인쇄/PDF 저장, 증빙 파일 첨부
- 제출 즉시 담당자 등록 기기 전체로 동시 푸쉬

## 연차촉진 · 백업 · 업데이트 (v1.1.0)

### 연차촉진 (미사용 연차 사용 촉구 · 사용일 지정 통보)
- 관리자 **연차촉진** 탭: 잔여 연차가 있는 재직 직원을 자동으로 모아 대상 목록을 만듭니다.
- 법정 기한 배지(회계연도 1.1~12.31): 1차 촉구 7.1~7.10(만료 6개월 전 기준 10일 이내), 2차 사용일 지정 통보 10.31까지(만료 2개월 전), 연차 소멸 D-day.
- 대상자 행을 클릭하면 **개별 발송용 서류 작성 화면**이 열립니다: 직원 정보 자동 입력, 1차/2차 선택, 통보일·회신기한(1차)·사용 지정일(2차)·추가 안내 문구 입력, 저장 후 A4 1장 [인쇄 / PDF 저장].
- 인쇄 고지서 A4 하단에 **접속 안내 QR 박스**: 지금 접속 중인 origin(예: `https://vacation-manager.<계정>.workers.dev/`)으로 만든 내장 SVG QR 코드(외부 API 없음) + 큰 글씨 성명·아이디·초기 비밀번호 1234 + 쉽게 따라 하는 3줄 사용법(카메라로 QR → 노란 링크 → 로그인 → 날짜 선택·서명·제출).
- 직원 화면: 통보된 1차 촉구서를 확인하고 **사용 예정일(날짜·일수) 제출 + 서명**(캔버스 직접 서명 또는 확인 체크 + 이름)을 합니다. 2차 통보서는 **수신 확인 서명**을 합니다.
- **지역·건물별 통보 리스트**: 소속·지역·건물명·직위·성명·입사일·발생/사용/잔여연차·통보 확인(상태)·서명을 지역·건물별로 조회, 엑셀(.xlsx) 내보내기, 인쇄(가로 A4).
- **예외 구분**: `연차수당지급` · `신규입사자` · `해당없음` 은 대상·집계에서 자동 제외(별도 보기). `포함`은 자동 제외를 무시하고 대상에 포함. 입사일이 해당 연도면 **자동으로 신규입사자(1년 미만)** 로 구분됩니다.
- **퇴사자**: 직원을 삭제하지 않고 [퇴사 처리](퇴사일) → 연차촉진·통보 집계·신규 신청·로그인에서 자동 제외, 과거 신청서·촉진 이력은 보존. [재직 복원] 가능.
- 엑셀 명부 가져오기: 기존 연차 명부 양식(근로자명…)과 통보리스트 양식(소속·지역·건물명·직위·성명·입사일자·총일수), 구버전 내보내기 양식(아이디·성명·회사명·부서·직책·총 연차·사용·남은 일수)을 모두 읽습니다. 없는 칸(지역·입사일 등)은 빈 값으로 들어오고 기존 값은 유지됩니다.

### 전체 백업 / 복원 (관리자 설정)
- `GET /api/admin/backup` → `vacation-backup-YYYY-MM-DD.json` (관리자 인증 필요). 형식 `format: vacation-manager-backup`, `schemaVersion: 2`, `exportedAt`, `counts` 포함.
- 포함: `employees`(지역·건물·입사일·퇴사일·재직 상태·비밀번호 해시 포함), `requests`, `promotions`(1·2차 고지서·직원 제출/지정일·서명 이미지·예외 구분), 민감정보를 뺀 `settings`.
- 제외(복원해도 현재 값 유지): `adminSalt`, `adminPwHash`, `vapidPriv`, `vapidPub`, `devices`(푸쉬 구독), `sessions`.
- `POST /api/admin/restore` — `{mode:'preview', backup}` 로 미리보기(내보낸 시각·직원·신청서·촉진 수·현재 수), `{mode:'confirm', confirm:true, backup}` 로 복원. 검증 실패 시 기존 데이터를 건드리지 않고 400 오류.

### 버전·업데이트 확인
- `GET /api/version` → `{version, build, repo, github:{latest}}` (GitHub `mycute81/VacationManager` 최신 릴리즈 조회, 실패해도 로컬 버전만으로 정상 응답).
- 헤더의 버전 배지 + [업데이트 확인]: 서버/화면 버전이 다르면 캐시 없이 새로고침, GitHub 릴리즈가 더 높으면 다운로드 링크 안내.

### 인쇄·첨부 문서 보안 잠금
- `/api/notice/:id`(연차촉진 고지서), `/api/pdf/:id`(신청서 양식), `/api/attachment/:id`(증빙 첨부)는 **로그인해야만** 열립니다.
  - 미로그인·만료 세션 → `401 권한이 없습니다.`
  - 로그인했지만 관리자가 아니고 그 문서의 주인도 아니면 → `403 본인 문서만 볼 수 있습니다.`
  - 관리자(직원 관리자 포함) 또는 문서 주인(로그인 아이디 일치) → `200` 정상 응답
- 브라우저 새 탭·`window.open` 인쇄는 `Authorization` 헤더를 실을 수 없으므로, 로그인 응답이 `HttpOnly; Secure; SameSite=Lax` 쿠키 `vm_token`(30일, 서버 세션 만료와 같은 기간)을 심고 이 세 경로의 GET에서만 쿠키를 인정합니다. 상태를 바꾸는 POST API는 쿠키를 보지 않습니다(CSRF 불가).
- `POST /api/logout` → 서버 세션 삭제 + 쿠키 만료. `POST /api/sessionCookie`(Bearer) → 이 기능 이전에 로그인해 둔 브라우저에 쿠키를 다시 심습니다(화면 열 때 자동 호출).
- API 클라이언트는 종전처럼 `Authorization: Bearer <token>`으로도 세 경로를 열 수 있습니다.

### D1 자동 마이그레이션 (하위 호환)
- 서버 초기화(`ensureSchema`)에서 `employees`에 `region`, `building`, `hire_date`, `promo_exempt`, `resign_date`, `status` 컬럼을 `ALTER TABLE`(실패 시 무시)로 추가하고 `promotions` 테이블·인덱스를 `CREATE TABLE IF NOT EXISTS`로 만듭니다. 기존 데이터는 그대로 유지됩니다.

## 한계

- 신청서 PDF는 양식 화면에서 [인쇄/PDF로 저장]으로 만듭니다.
  서버에서 자동 PDF 파일로 쌓이지는 않습니다 (Cloudflare 무료 환경에서 한글 PDF 생성 제한).
- 신청서 양식·고지서·증빙 링크는 로그인해야 열립니다(관리자 또는 본인만). 로그인 토큰·쿠키를 남에게 넘기지 않도록 주의.
- Cloudflare 무료: Workers 하루 10만 요청, D1·R2 무료 구간 — 직원 150명 규모에 충분합니다.
- `admin/admin`, 직원 초기 비밀번호 `1234`는 꼭 바꾸게 안내해야 합니다.

## 사용자 계정 작업 (순서대로)

### 1. Cloudflare 가입·배포 (무료)
1. https://dash.cloudflare.com/sign-up 가입/로그인, 이메일 인증 완료
2. Workers & Pages → Create → **Connect GitHub** → 저장소 `ju78young/VacationManager` 선택
3. 설정값 그대로 입력:
   - 프로젝트 이름: `vacation-manager`
   - 루트 디렉터리(Root directory): `cloudflare`
   - 빌드 명령(Build command): 비워 둠
   - 배포 명령(Deploy command): `npx wrangler deploy`
4. Deploy 누르기. D1 데이터베이스는 첫 배포 때 자동 생성되고,
   표와 관리자 초기 계정(`admin`/`admin`)은 첫 접속 때 자동으로 만들어집니다.
   (`schema.sql`을 따로 실행할 필요 없음)
5. 배포가 끝나면 `https://vacation-manager.<계정>.workers.dev` 주소가 나옵니다.
   이 주소를 직원·담당자에게 알려주고 exe/APK에도 넣습니다.
6. 증빙 파일 첨부는 선택입니다. 쓰려면 R2에서 버킷 `vacation-manager-files`를 만들고
   `wrangler.toml`의 R2 두 줄 주석을 풀어 다시 배포하세요.
   (R2는 무료 구간이 있지만 활성화 시 카드 등록을 요구할 수 있습니다)

### 2. Firebase 푸쉬 (무료)
1. https://console.firebase.google.com 프로젝트 만들기 (이름 예: VacationManager)
2. Android 앱 추가: 패키지 `com.jang.vacationmanager` → `google-services.json` 내려받기
   (APK 빌드용, 공개 저장소에 올리지 않음)
3. 프로젝트 설정 → 서비스 계정 → 새 비공개 키 생성 → JSON 내려받기
4. Cloudflare Worker → Settings → Variables and Secrets에 비밀값 3개 등록:
   - `FCM_PROJECT_ID` = JSON의 project_id
   - `FCM_CLIENT_EMAIL` = JSON의 client_email
   - `FCM_PRIVATE_KEY` = JSON의 private_key 전체
   이 키는 비밀번호와 같습니다. 저장소·채팅에 올리지 마세요.
5. 담당자 폰 앱에서 admin 로그인 → [이 기기를 담당자 알림 기기로 등록] → [알림 시험]

### 3. 처음 사용
1. 관리자 로그인 `admin`/`admin` → 설정에서 비밀번호 변경
2. 직원 관리 → 엑셀 명부 가져오기 (한글 이름 아이디 자동 발급, 동명이인 이름1·이름2)
3. 직원에게 주소와 본인 아이디(한글 이름), 초기 비밀번호 1234 안내

## 테스트

```sh
# Node.js 22 이상 (node:sqlite 필요)
for t in tests/*.mjs; do node "$t" || exit 1; done
```

- `tests/promotion-backup.test.mjs` — 연차촉진 API·고지서 인쇄·직원 서명·예외·퇴사자·백업/복원 라운드트립·/api/version
- `tests/migration-compat.test.mjs` — 구버전 D1 스키마에서 자동 `ALTER TABLE` 마이그레이션
- `tests/doc-security.test.mjs` — 인쇄·첨부 3경로 보안(미로그인 401·타인 403·본인/관리자 200·쿠키 인증·logout) + 연차계 제목 정중앙 정렬

## 파일

- `src/worker.js` — 서버 코드
- `public/index.html` — 폰·컴퓨터 공용 화면
- `schema.sql` — 데이터베이스 초기 구조
- `wrangler.toml` — 배포 설정

제작: Jang Juyoung
