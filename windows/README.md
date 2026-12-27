# VacationManager PC 클라우드 연동판 (`VacationManager.exe`)

`windows/cloud_app.py`는 Cloudflare 클라우드판(Workers + D1) 화면을 **PC의 별도 앱 창**으로 바로 열어 주는 Windows 실행 파일을 만드는 소스입니다.

- 실행하면 Edge(없으면 Chrome) `--app` 창으로 클라우드판이 열립니다. 로컬 서버(`server.py`)를 띄우지 않으며, 직원 명단·신청서는 클라우드에 저장되므로 PC와 휴대폰이 같은 내용을 봅니다.
- 기본 접속 주소: `https://vacation-manager.mycutelove00.workers.dev`
- 빌드: GitHub Actions `build-windows` 워크플로 (`windows-latest`, PyInstaller onefile/windowed) → `VacationManager.exe` → Release `v1.1.0` 첨부

## 접속 주소 바꾸기

아래 순서로 먼저 찾은 값을 씁니다.

1. 명령줄: `VacationManager.exe --url https://다른주소`
2. 환경변수: `VACATION_URL`
3. 실행 파일 옆 `VacationManager.config.json` → `{"url": "https://..."}`
4. `%APPDATA%\VacationManager-Cloud\config.json` → `{"url": "https://..."}` (처음 실행 때 기본값으로 자동 생성)
5. 기본값: `https://vacation-manager.mycutelove00.workers.dev`

`VacationManager.exe --config` 로 실행하면 위 4번 설정 파일을 바로 열 수 있습니다.
