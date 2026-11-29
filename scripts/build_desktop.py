#!/usr/bin/env python3
"""Cross-platform desktop packaging script for NOTAMS (macOS / Windows / Linux).

Defaults to the lightweight pure-HTTP (DAIP + MSA) build without Playwright/Camoufox.

Usage:
    python3 scripts/build_desktop.py                  # Lightweight --onedir bundle + DMG/ZIP/TAR.GZ
    python3 scripts/build_desktop.py --clean          # Clean build/ and dist/ before building
    python3 scripts/build_desktop.py --no-archive     # Only run PyInstaller --onedir
    python3 scripts/build_desktop.py --with-camoufox  # Optional heavy build including Playwright + Camoufox
"""

from __future__ import annotations

import argparse
import configparser
import os
import platform
import re
import shutil
import stat
import subprocess
import sys
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
SPEC_FILE = PROJECT_ROOT / "notams.spec"
DIST_DIR = PROJECT_ROOT / "dist"
BUILD_DIR = PROJECT_ROOT / "build"


def _arch_tag() -> str:
    machine = platform.machine().lower()
    if machine in ("amd64", "x86_64", "x64"):
        return "x64"
    if machine in ("arm64", "aarch64"):
        return "arm64"
    return machine or "unknown"


def _write_portable_config(target_path: Path, browser_mode: bool) -> None:
    cfg = configparser.ConfigParser()
    src_cfg = PROJECT_ROOT / "config.ini"
    if src_cfg.exists():
        cfg.read(src_cfg, encoding="utf-8")
    if "SERVER" not in cfg:
        cfg["SERVER"] = {}
    cfg["SERVER"]["host"] = cfg["SERVER"].get("host", "127.0.0.1")
    cfg["SERVER"]["port"] = cfg["SERVER"].get("port", "5000")
    cfg["SERVER"]["browser_mode"] = "true" if browser_mode else "false"
    with open(target_path, "w", encoding="utf-8") as f:
        f.write("# NOTAMS 便携配置文件（目录可写时优先生效；只读安装目录自动回退至用户目录）\n")
        cfg.write(f)


def _ensure_driver_executables(root_dir: Path) -> None:
    """Ensure optional Playwright node/driver binaries keep executable permissions if bundled."""
    if not root_dir.exists():
        return
    for pattern in ("**/playwright/driver/node", "**/playwright/driver/playwright.sh"):
        for path in root_dir.glob(pattern):
            if path.is_file():
                mode = path.stat().st_mode
                path.chmod(mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def _adhoc_codesign_macos(app_bundle: Path) -> None:
    """Apply ad-hoc signature so Apple Silicon Gatekeeper/AMFI accepts the .app bundle."""
    codesign = shutil.which("codesign")
    if not codesign or not app_bundle.exists():
        return
    print(f"[签名] 正在对 {app_bundle.name} 执行 macOS ad-hoc 签名...")
    subprocess.run(
        [codesign, "--force", "--deep", "--sign", "-", str(app_bundle)],
        check=False,
    )


def build_macos_dmg(app_bundle: Path, arch: str) -> Path | None:
    dmg_path = DIST_DIR / f"NOTAMS-macOS-{arch}.dmg"
    hdiutil = shutil.which("hdiutil")
    if not hdiutil:
        print("[跳过] 未检测到系统 hdiutil，保留 .app 产物。")
        return None
    if dmg_path.exists():
        dmg_path.unlink()
    staging = BUILD_DIR / "dmg_staging"
    if staging.exists():
        shutil.rmtree(staging)
    staging.mkdir(parents=True, exist_ok=True)
    shutil.copytree(app_bundle, staging / app_bundle.name, symlinks=True)
    try:
        os.symlink("/Applications", staging / "Applications")
    except OSError:
        pass

    cmd = [
        hdiutil,
        "create",
        "-volname",
        "NOTAMS 航图态势台",
        "-srcfolder",
        str(staging),
        "-ov",
        "-format",
        "UDZO",
        str(dmg_path),
    ]
    print(f"[打包] 正在使用 hdiutil 压制 DMG: {dmg_path.name} ...")
    subprocess.run(cmd, check=True)
    shutil.rmtree(staging, ignore_errors=True)
    return dmg_path


def package_windows(arch: str) -> Path:
    bundle_dir = DIST_DIR / "notamChecker"
    if not bundle_dir.exists():
        raise FileNotFoundError(f"未找到打包目录: {bundle_dir}")
    _write_portable_config(bundle_dir / "config.ini", browser_mode=False)
    archive_base = DIST_DIR / f"NOTAMS-Windows-{arch}-portable"
    zip_path = shutil.make_archive(str(archive_base), "zip", root_dir=DIST_DIR, base_dir="notamChecker")
    return Path(zip_path)


def build_windows_installer() -> Path:
    compiler = os.environ.get("NOTAMS_ISCC") or shutil.which("ISCC.exe")
    if not compiler:
        raise RuntimeError("请将 Inno Setup 6 的 ISCC.exe 加入 PATH 或设置 NOTAMS_ISCC。")
    project = (PROJECT_ROOT / "pyproject.toml").read_text(encoding="utf-8")
    version = re.search(r'^version = "([\d.]+)"$', project, re.MULTILINE)
    if not version:
        raise ValueError("pyproject.toml 缺少数值版本号")
    subprocess.run([compiler, f"/DAppVersion={version[1]}", str(PROJECT_ROOT / "scripts/notams-windows.iss")], check=True)
    return DIST_DIR / "NOTAMS-Windows-x64-setup.exe"


def package_linux(arch: str) -> Path:
    bundle_dir = DIST_DIR / "notams"
    if not bundle_dir.exists():
        raise FileNotFoundError(f"未找到打包目录: {bundle_dir}")
    _write_portable_config(bundle_dir / "config.ini", browser_mode=True)
    archive_base = DIST_DIR / f"NOTAMS-Linux-{arch}-portable"
    tar_path = shutil.make_archive(str(archive_base), "gztar", root_dir=DIST_DIR, base_dir="notams")
    return Path(tar_path)


def main() -> int:
    parser = argparse.ArgumentParser(description="Build cross-platform NOTAMS desktop bundle.")
    parser.add_argument("--clean", action="store_true", help="Clean build/ and dist/ before building")
    parser.add_argument("--no-archive", action="store_true", help="Skip DMG / ZIP / TAR.GZ compression")
    parser.add_argument("--installer", action="store_true", help="Also build a per-user Windows x64 installer with Inno Setup")
    parser.add_argument("--console", action="store_true", help="Keep console window visible on Windows/macOS")
    parser.add_argument(
        "--with-camoufox",
        action="store_true",
        help="Include optional Playwright + Camoufox browser driver for FAA historical archive search",
    )
    args = parser.parse_args()
    if args.installer and (sys.platform != "win32" or _arch_tag() != "x64" or sys.maxsize <= 2**32):
        parser.error("--installer requires Windows and a native x64 Python interpreter")

    if not SPEC_FILE.exists():
        print(f"[错误] 缺少 spec 文件: {SPEC_FILE}", file=sys.stderr)
        return 1

    check_proc = subprocess.run(
        [sys.executable, "-m", "PyInstaller", "--version"],
        capture_output=True,
        text=True,
    )
    if check_proc.returncode != 0:
        err_out = (check_proc.stderr or check_proc.stdout or "").strip()
        print(
            f"[错误] 当前 Python 环境无法直接运行 PyInstaller ({sys.executable}):\n{err_out}\n"
            "提示：请使用独立虚拟环境构建（例如 `uv venv .venv && uv pip install -r requirements.txt pyinstaller`）。",
            file=sys.stderr,
        )
        return 1

    if args.clean:
        for folder in (BUILD_DIR, DIST_DIR):
            if folder.exists():
                print(f"[清理] 删除 {folder}")
                shutil.rmtree(folder)

    env = os.environ.copy()
    if args.console:
        env["NOTAMS_BUILD_CONSOLE"] = "1"
    if args.with_camoufox:
        env["NOTAMS_WITH_CAMOUFOX"] = "1"
    else:
        env["NOTAMS_WITH_CAMOUFOX"] = "0"

    mode_desc = "重型全量包 (含 Playwright/Camoufox)" if args.with_camoufox else "轻量纯 HTTP 包 (DAIP + MSA)"
    cmd = [sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean", str(SPEC_FILE)]
    print(f"[构建] 模式: {mode_desc}")
    print(f"[构建] 执行: {' '.join(cmd)}")
    subprocess.run(cmd, cwd=str(PROJECT_ROOT), env=env, check=True)

    arch = _arch_tag()
    artifacts = []

    if sys.platform == "darwin":
        app_path = DIST_DIR / "NOTAMS.app"
        if app_path.exists():
            if args.with_camoufox:
                _ensure_driver_executables(app_path)
            _adhoc_codesign_macos(app_path)
            artifacts.append(app_path)
            if not args.no_archive:
                dmg = build_macos_dmg(app_path, arch)
                if dmg:
                    artifacts.append(dmg)
    elif sys.platform == "win32":
        exe_dir = DIST_DIR / "notamChecker"
        if args.with_camoufox:
            _ensure_driver_executables(exe_dir)
        artifacts.append(exe_dir)
        if not args.no_archive:
            artifacts.append(package_windows(arch))
        if args.installer:
            artifacts.append(build_windows_installer())
    else:
        lin_dir = DIST_DIR / "notams"
        if args.with_camoufox:
            _ensure_driver_executables(lin_dir)
        _write_portable_config(lin_dir / "config.ini", browser_mode=True)
        artifacts.append(lin_dir)
        if not args.no_archive:
            artifacts.append(package_linux(arch))

    print("\n" + "=" * 60)
    print(f"桌面端打包完成（{mode_desc}）！产物列表：")
    for item in artifacts:
        print(f"  - {item}")
    if not args.with_camoufox:
        print("说明：已内置 DoD Root CA 6 证书，启动即通过纯 HTTP 直连 DAIP + 中国海事局 MSA，无需外部浏览器内核。")
    print("=" * 60)
    return 0


if __name__ == "__main__":
    sys.exit(main())
