#!/usr/bin/env python3
"""VacationManager — 클라우드 연동 PC 실행기 (Windows).

실행하면 Cloudflare 클라우드판(Workers + D1) 화면을 Edge/Chrome 앱 창(--app)으로
바로 엽니다. 로컬 server.py 처럼 따로 서버를 띄우지 않고, PC·휴대폰이 같은
클라우드 데이터를 봅니다.

접속 주소 결정 순서:
  1) 명령줄   : VacationManager.exe --url https://...   (또는 첫 번째 인자)
  2) 환경변수 : VACATION_URL
  3) 실행 파일 옆  VacationManager.config.json  {"url": "https://..."}
  4) %APPDATA%\\VacationManager-Cloud\\config.json  {"url": "https://..."}
  5) 기본값   : https://vacation-manager.mycutelove00.workers.dev

  VacationManager.exe --config  →  설정 파일을 메모장으로 열어 주소를 바꿀 수 있습니다.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import webbrowser
from pathlib import Path

APP_NAME = "VacationManager"
DEFAULT_URL = "https://vacation-manager.mycutelove00.workers.dev"
WINDOW_SIZE = "1280,900"
CONFIG_FILE_NAME = "VacationManager.config.json"
ENV_VAR = "VACATION_URL"


def _exe_dir() -> Path:
    """실행 파일(또는 이 스크립트)이 있는 폴더."""
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent.parent


def appdata_config_path() -> Path:
    base = os.environ.get("APPDATA")
    root = Path(base) if base else Path.home()
    return root / f"{APP_NAME}-Cloud" / "config.json"


def _read_config_url(path: Path) -> str | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if isinstance(data, dict):
        url = data.get("url")
        if isinstance(url, str) and url.strip():
            return url.strip()
    return None


_SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")


def normalize_url(url: str) -> str:
    url = (url or "").strip()
    if not url:
        return ""
    if "://" not in url and not _SCHEME_RE.match(url):
        url = "https://" + url
    return url


def is_valid_url(url: str) -> bool:
    return url.startswith("http://") or url.startswith("https://")


def resolve_url(argv: list[str] | None = None) -> tuple[str, str]:
    """(url, 출처) 반환."""
    args = list(sys.argv[1:] if argv is None else argv)
    for i, a in enumerate(args):
        if a == "--url" and i + 1 < len(args):
            return normalize_url(args[i + 1]), "명령줄(--url)"
        if a.startswith("--url="):
            return normalize_url(a.split("=", 1)[1]), "명령줄(--url)"
    for a in args:
        if a and not a.startswith("-"):
            return normalize_url(a), "명령줄"
    env = os.environ.get(ENV_VAR, "").strip()
    if env:
        return normalize_url(env), f"환경변수 {ENV_VAR}"
    for p in (_exe_dir() / CONFIG_FILE_NAME, appdata_config_path()):
        u = _read_config_url(p)
        if u:
            return normalize_url(u), str(p)
    return DEFAULT_URL, "기본값"


def ensure_config_file() -> Path:
    """설정 파일이 없으면 기본 주소로 하나 만들어 둔다 (나중에 주소를 바꿀 때 편하게)."""
    p = appdata_config_path()
    try:
        if not p.exists():
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(json.dumps({"url": DEFAULT_URL}, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    except OSError:
        pass
    return p


def browser_candidates() -> list[str]:
    """설치된 Edge / Chrome 실행 파일 경로 목록 (Edge 우선)."""
    if not sys.platform.startswith("win"):
        return []
    env = os.environ
    pf = env.get("ProgramFiles", r"C:\Program Files")
    pf86 = env.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
    local = env.get("LOCALAPPDATA", "")
    cands: list[Path] = []
    for rel in ("Microsoft/Edge/Application/msedge.exe", "Google/Chrome/Application/chrome.exe"):
        cands.append(Path(pf86) / rel)
        cands.append(Path(pf) / rel)
        if local:
            cands.append(Path(local) / rel)
    found = [str(p) for p in cands if p.exists()]
    try:
        import winreg
        for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
            for exe in ("msedge.exe", "chrome.exe"):
                try:
                    with winreg.OpenKey(hive, rf"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{exe}") as k:
                        v, _ = winreg.QueryValueEx(k, None)
                        v = str(v).strip().strip('"')
                        if v and Path(v).exists() and v not in found:
                            found.append(v)
                except OSError:
                    pass
    except ImportError:
        pass
    return found


def open_app_window(url: str) -> bool:
    """Edge/Chrome 앱 창(--app)으로 연다. 브라우저가 없으면 기본 브라우저로 연다."""
    for exe in browser_candidates():
        try:
            subprocess.Popen([exe, f"--app={url}", f"--window-size={WINDOW_SIZE}"])
            return True
        except OSError:
            continue
    try:
        return bool(webbrowser.open(url))
    except Exception:
        return False


def show_error(msg: str) -> None:
    if sys.platform.startswith("win"):
        try:
            import ctypes
            ctypes.windll.user32.MessageBoxW(None, msg, APP_NAME, 0x10)
            return
        except Exception:
            pass
    try:
        print(msg, file=sys.stderr)
    except Exception:
        pass


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if "--config" in args:
        p = ensure_config_file()
        if sys.platform.startswith("win"):
            try:
                os.startfile(str(p))  # type: ignore[attr-defined]
            except OSError:
                show_error(f"설정 파일을 열지 못했습니다.\n{p}")
        else:
            print(p)
        return 0
    url, source = resolve_url(args)
    if not is_valid_url(url) or " " in url:
        show_error(
            "접속 주소가 올바르지 않습니다: " + repr(url) + "\n"
            + f"{CONFIG_FILE_NAME} 또는 {appdata_config_path()} 의 \"url\" 값을 확인해 주세요."
        )
        return 1
    ensure_config_file()
    if not open_app_window(url):
        show_error(
            "브라우저(Edge/Chrome)를 찾지 못해 앱 창을 열 수 없습니다.\n"
            + "아래 주소를 브라우저에 직접 입력해 주세요.\n" + url
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
