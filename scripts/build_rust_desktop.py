#!/usr/bin/env python3
"""Cross-platform Rust desktop packager for NOTAMS (no Python/PyInstaller in the bundle).

Produces lightweight native bundles using the Rust core service + system WebView
(WKWebView on macOS, WebView2 on Windows):
  - macOS: dist/NOTAMS.app + dist/NOTAMS-Rust-macOS-<arch>.dmg
  - Windows: dist/notamChecker-rust/ + portable ZIP + optional Inno Setup EXE
  - Linux: dist/notams-rust/ + portable TAR.GZ (browser_mode=true default)
"""

from __future__ import annotations

import argparse
import configparser
import os
import platform
import plistlib
import re
import shutil
import subprocess
import sys
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
RUST_DIR = PROJECT_ROOT / "rust"
DIST_DIR = PROJECT_ROOT / "dist"
BUILD_DIR = PROJECT_ROOT / "build"


def _arch_tag() -> str:
    machine = platform.machine().lower()
    if machine in ("amd64", "x86_64", "x64"):
        return "x64"
    if machine in ("arm64", "aarch64"):
        return "arm64"
    return machine or "unknown"


def _read_version() -> str:
    cargo_toml = (RUST_DIR / "Cargo.toml").read_text(encoding="utf-8")
    m = re.search(r'^version\s*=\s*"([\d.]+)"', cargo_toml, re.MULTILINE)
    return m.group(1) if m else "2.1.0"


def _write_config(target_path: Path, browser_mode: bool) -> None:
    cfg = configparser.ConfigParser()
    src_cfg = PROJECT_ROOT / "config.ini"
    if src_cfg.exists():
        cfg.read(src_cfg, encoding="utf-8")
    if "SERVER" not in cfg:
        cfg["SERVER"] = {}
    cfg["SERVER"]["host"] = cfg["SERVER"].get("host", "127.0.0.1")
    cfg["SERVER"]["port"] = cfg["SERVER"].get("port", "5000")
    cfg["SERVER"]["browser_mode"] = "true" if browser_mode else "false"
    target_path.parent.mkdir(parents=True, exist_ok=True)
    with open(target_path, "w", encoding="utf-8") as f:
        f.write("# NOTAMS Rust 轻量包默认配置（只读安装目录自动回退至系统用户目录）\n")
        cfg.write(f)


def _copy_shared_assets(dest_root: Path) -> None:
    web_dst = dest_root / "web"
    if web_dst.exists():
        shutil.rmtree(web_dst)
    shutil.copytree(PROJECT_ROOT / "web", web_dst)

    pem_dst = dest_root / "service" / "fetch" / "dod-root-ca-6.pem"
    pem_dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(PROJECT_ROOT / "service" / "fetch" / "dod-root-ca-6.pem", pem_dst)

    icon_src = PROJECT_ROOT / "icon.ico"
    if icon_src.exists():
        shutil.copy2(icon_src, dest_root / "icon.ico")


def _find_cargo() -> str:
    cargo = shutil.which("cargo")
    if cargo:
        return cargo
    home_cargo = Path.home() / ".cargo" / "bin" / ("cargo.exe" if os.name == "nt" else "cargo")
    if home_cargo.is_file():
        return str(home_cargo)
    raise FileNotFoundError("未检测到 cargo，请先安装 Rust 工具链 (https://rustup.rs)")


def build_rust_binary(headless: bool = False) -> Path:
    cargo = _find_cargo()
    cmd = [cargo, "build", "--release"]
    if headless:
        cmd.append("--no-default-features")
    print(f"[构建] 执行: {' '.join(cmd)}")
    subprocess.run(cmd, cwd=str(RUST_DIR), check=True)
    bin_name = "notams.exe" if sys.platform == "win32" else "notams"
    binary = RUST_DIR / "target" / "release" / bin_name
    if not binary.is_file():
        raise FileNotFoundError(f"未找到编译产物: {binary}")
    return binary


def _build_macos_icns(ico_path: Path, icns_dst: Path) -> bool:
    """Generate a multi-resolution macOS .icns icon from icon.ico using sips + iconutil."""
    sips = shutil.which("sips")
    iconutil = shutil.which("iconutil")
    if not ico_path.is_file() or not sips or not iconutil:
        return False
    iconset_dir = BUILD_DIR / "NOTAMS.iconset"
    if iconset_dir.exists():
        shutil.rmtree(iconset_dir)
    iconset_dir.mkdir(parents=True, exist_ok=True)
    base_png = BUILD_DIR / "notams_icon_base.png"
    try:
        # Convert icon.ico -> base PNG (sips handles .ico natively on macOS)
        res = subprocess.run(
            [sips, "-s", "format", "png", str(ico_path), "--out", str(base_png)],
            capture_output=True,
            text=True,
        )
        if res.returncode != 0 or not base_png.is_file():
            # Fallback to Pillow if available
            from PIL import Image

            with Image.open(ico_path) as im:
                im.convert("RGBA").save(base_png, "PNG")

        sizes = [
            (16, "icon_16x16.png"),
            (32, "icon_16x16@2x.png"),
            (32, "icon_32x32.png"),
            (64, "icon_32x32@2x.png"),
            (128, "icon_128x128.png"),
            (256, "icon_128x128@2x.png"),
            (256, "icon_256x256.png"),
            (512, "icon_256x256@2x.png"),
            (512, "icon_512x512.png"),
            (1024, "icon_512x512@2x.png"),
        ]
        for px, fname in sizes:
            subprocess.run(
                [sips, "-z", str(px), str(px), str(base_png), "--out", str(iconset_dir / fname)],
                check=True,
                capture_output=True,
            )
        icns_dst.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            [iconutil, "-c", "icns", str(iconset_dir), "-o", str(icns_dst)],
            check=True,
            capture_output=True,
        )
        return icns_dst.is_file()
    except Exception as exc:
        print(f"[警告] 生成 macOS .icns 图标失败，将保留默认图标: {exc}")
        return False
    finally:
        shutil.rmtree(iconset_dir, ignore_errors=True)
        if base_png.exists():
            base_png.unlink(missing_ok=True)


def build_macos_bundle(binary: Path, arch: str, no_archive: bool) -> list[Path]:
    version = _read_version()
    app_dir = DIST_DIR / "NOTAMS-Rust.app"
    if app_dir.exists():
        shutil.rmtree(app_dir)

    contents = app_dir / "Contents"
    macos_dir = contents / "MacOS"
    res_dir = contents / "Resources"
    macos_dir.mkdir(parents=True, exist_ok=True)
    res_dir.mkdir(parents=True, exist_ok=True)

    exe_dst = macos_dir / "notams"
    shutil.copy2(binary, exe_dst)
    exe_dst.chmod(0o755)

    _copy_shared_assets(res_dir)
    _write_config(res_dir / "config.ini", browser_mode=False)

    has_icns = _build_macos_icns(PROJECT_ROOT / "icon.ico", res_dir / "NOTAMS.icns")

    plist = {
        "CFBundleName": "NOTAMS",
        "CFBundleDisplayName": "NOTAMS 航图态势台",
        "CFBundleIdentifier": "com.fallingfengre.notams.rust",
        "CFBundleVersion": version,
        "CFBundleShortVersionString": version,
        "CFBundlePackageType": "APPL",
        "CFBundleExecutable": "notams",
        "NSHighResolutionCapable": True,
        "LSMinimumSystemVersion": "12.0",
    }
    if has_icns:
        plist["CFBundleIconFile"] = "NOTAMS"
    with open(contents / "Info.plist", "wb") as f:
        plistlib.dump(plist, f)

    codesign = shutil.which("codesign")
    if codesign:
        print(f"[签名] 对 {app_dir.name} 执行 macOS ad-hoc 签名...")
        subprocess.run([codesign, "--force", "--deep", "--sign", "-", str(app_dir)], check=True)

    artifacts = [app_dir]
    if not no_archive:
        hdiutil = shutil.which("hdiutil")
        if hdiutil:
            dmg_path = DIST_DIR / f"NOTAMS-Rust-macOS-{arch}.dmg"
            if dmg_path.exists():
                dmg_path.unlink()
            staging = BUILD_DIR / "rust_dmg_staging"
            if staging.exists():
                shutil.rmtree(staging)
            staging.mkdir(parents=True, exist_ok=True)
            shutil.copytree(app_dir, staging / "NOTAMS.app", symlinks=True)
            try:
                os.symlink("/Applications", staging / "Applications")
            except OSError:
                pass
            print(f"[打包] 使用 hdiutil 压制 DMG: {dmg_path.name} ...")
            subprocess.run(
                [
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
                ],
                check=True,
            )
            shutil.rmtree(staging, ignore_errors=True)
            artifacts.append(dmg_path)
    return artifacts


def build_windows_bundle(binary: Path, arch: str, no_archive: bool, installer: bool) -> list[Path]:
    bundle_dir = DIST_DIR / "notamChecker-rust"
    if bundle_dir.exists():
        shutil.rmtree(bundle_dir)
    bundle_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(binary, bundle_dir / "notamChecker.exe")
    _copy_shared_assets(bundle_dir)
    _write_config(bundle_dir / "config.ini", browser_mode=False)

    artifacts = [bundle_dir]
    if not no_archive:
        zip_base = DIST_DIR / f"NOTAMS-Rust-Windows-{arch}-portable"
        zip_path = shutil.make_archive(str(zip_base), "zip", root_dir=DIST_DIR, base_dir="notamChecker-rust")
        artifacts.append(Path(zip_path))

    if installer:
        compiler = os.environ.get("NOTAMS_ISCC") or shutil.which("ISCC.exe")
        if not compiler:
            raise RuntimeError("请将 Inno Setup 6 的 ISCC.exe 加入 PATH 或设置 NOTAMS_ISCC。")
        version = _read_version()
        subprocess.run(
            [compiler, f"/DAppVersion={version}", str(PROJECT_ROOT / "scripts/notams-rust-windows.iss")],
            check=True,
        )
        artifacts.append(DIST_DIR / "NOTAMS-Rust-Windows-x64-setup.exe")
    return artifacts


def build_linux_bundle(binary: Path, arch: str, no_archive: bool) -> list[Path]:
    bundle_dir = DIST_DIR / "notams-rust"
    if bundle_dir.exists():
        shutil.rmtree(bundle_dir)
    bundle_dir.mkdir(parents=True, exist_ok=True)
    exe_dst = bundle_dir / "notams"
    shutil.copy2(binary, exe_dst)
    exe_dst.chmod(0o755)
    _copy_shared_assets(bundle_dir)
    _write_config(bundle_dir / "config.ini", browser_mode=True)

    artifacts = [bundle_dir]
    if not no_archive:
        tar_base = DIST_DIR / f"NOTAMS-Rust-Linux-{arch}-portable"
        tar_path = shutil.make_archive(str(tar_base), "gztar", root_dir=DIST_DIR, base_dir="notams-rust")
        artifacts.append(Path(tar_path))
    return artifacts


def main() -> int:
    parser = argparse.ArgumentParser(description="Build lightweight Python-free NOTAMS Rust desktop bundle.")
    parser.add_argument("--no-archive", action="store_true", help="Skip DMG / ZIP / TAR.GZ archive")
    parser.add_argument("--installer", action="store_true", help="Also build Windows Inno Setup installer")
    parser.add_argument("--headless", action="store_true", help="Build without desktop webview feature")
    args = parser.parse_args()

    DIST_DIR.mkdir(parents=True, exist_ok=True)
    arch = _arch_tag()
    headless = args.headless or (sys.platform.startswith("linux"))
    binary = build_rust_binary(headless=headless)

    if sys.platform == "darwin":
        artifacts = build_macos_bundle(binary, arch, args.no_archive)
    elif sys.platform == "win32":
        artifacts = build_windows_bundle(binary, arch, args.no_archive, args.installer)
    else:
        artifacts = build_linux_bundle(binary, arch, args.no_archive)

    print("\n" + "=" * 60)
    print("Rust 轻量桌面包构建完成（无 Python / PyInstaller 运行时）：")
    for item in artifacts:
        if item.is_file():
            size_mb = item.stat().st_size / (1024 * 1024)
            print(f"  - {item} ({size_mb:.2f} MB)")
        else:
            total = sum(f.stat().st_size for f in item.rglob("*") if f.is_file()) / (1024 * 1024)
            print(f"  - {item}/ ({total:.2f} MB)")
    print("=" * 60)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
