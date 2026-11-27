# -*- mode: python ; coding: utf-8 -*-
"""Cross-platform PyInstaller --onedir specification for NOTAMS Tactical Console."""

import os
import shutil
import subprocess
import sys
from pathlib import Path

from PyInstaller.utils.hooks import (
    collect_data_files,
    collect_dynamic_libs,
    collect_submodules,
    copy_metadata,
)

project_root = Path(SPECPATH).resolve()
is_macos = sys.platform == "darwin"
is_windows = sys.platform == "win32"


def _prepare_macos_icns(ico_path: Path, build_root: Path) -> str | None:
    """Generate a multi-resolution macOS .icns from icon.ico via Pillow/sips + iconutil."""
    if not ico_path.exists():
        return None
    iconutil = shutil.which("iconutil")
    if not iconutil:
        return str(ico_path)

    try:
        from PIL import Image

        iconset_dir = build_root / "NOTAMS.iconset"
        if iconset_dir.exists():
            shutil.rmtree(iconset_dir)
        iconset_dir.mkdir(parents=True, exist_ok=True)
        icns_out = build_root / "NOTAMS.icns"

        with Image.open(ico_path) as im:
            rgba = im.convert("RGBA")
            specs = [
                ("icon_16x16.png", 16),
                ("icon_16x16@2x.png", 32),
                ("icon_32x32.png", 32),
                ("icon_32x32@2x.png", 64),
                ("icon_128x128.png", 128),
                ("icon_128x128@2x.png", 256),
                ("icon_256x256.png", 256),
                ("icon_256x256@2x.png", 512),
                ("icon_512x512.png", 512),
                ("icon_512x512@2x.png", 1024),
            ]
            for filename, px in specs:
                resized = rgba.resize((px, px), Image.Resampling.LANCZOS)
                resized.save(iconset_dir / filename, format="PNG")

        subprocess.run([iconutil, "-c", "icns", str(iconset_dir), "-o", str(icns_out)], check=True)
        if icns_out.exists():
            return str(icns_out)
    except Exception as exc:
        print(f"[notams.spec] .icns generation fallback to icon.ico: {exc}")
    return str(ico_path)


datas = [
    (str(project_root / "web"), "web"),
    (str(project_root / "icon.ico"), "."),
    (str(project_root / "config.ini"), "."),
]
binaries = []
hiddenimports = [
    "service",
    "service.paths",
    "service.notam",
    "service.server",
    "service.fetch.faa_browser",
    "service.fetch.FNS_NOTAM_SEARCH",
    "service.fetch.FNS_NOTAM_ARCHIVE_SEARCH",
    "service.fetch.MSA_NAV_SEARCH",
    "service.fetch.MSI_NAV_SEARCH",
    "service.fetch.dinsQueryWeb",
]

# Collect core runtime assets, C-extensions, Playwright driver & Camoufox metadata
for pkg in ("shapely", "playwright", "camoufox", "browserforge", "language_tags", "certifi"):
    try:
        datas += collect_data_files(pkg)
    except Exception:
        pass
    try:
        binaries += collect_dynamic_libs(pkg)
    except Exception:
        pass
    try:
        hiddenimports += collect_submodules(pkg)
    except Exception:
        pass
    try:
        datas += copy_metadata(pkg)
    except Exception:
        pass

# Collect pywebview + platform GUI bridges (Cocoa / WinForms / GTK) when installed
for gui_pkg in ("webview", "bottle", "proxy_tools"):
    try:
        datas += collect_data_files(gui_pkg)
    except Exception:
        pass
    try:
        binaries += collect_dynamic_libs(gui_pkg)
    except Exception:
        pass
    try:
        hiddenimports += collect_submodules(gui_pkg)
    except Exception:
        pass
    try:
        datas += copy_metadata(gui_pkg)
    except Exception:
        pass

if is_macos:
    for mac_mod in (
        "objc",
        "Foundation",
        "CoreFoundation",
        "AppKit",
        "WebKit",
        "Quartz",
        "Security",
        "UniformTypeIdentifiers",
        "PyObjCTools",
        "PyObjCTools.AppHelper",
    ):
        hiddenimports.append(mac_mod)
        try:
            binaries += collect_dynamic_libs(mac_mod)
        except Exception:
            pass
        try:
            hiddenimports += collect_submodules(mac_mod)
        except Exception:
            pass

# Exclude heavy data-science/GUI toolkits not needed by runtime
excludes = [
    "pandas",
    "scipy",
    "matplotlib",
    "IPython",
    "notebook",
    "pytest",
    "PySide6",
    "PyQt5",
    "PyQt6",
    "tkinter" if is_macos else "_unused_exclude_placeholder",
]

a = Analysis(
    [str(project_root / "main.py")],
    pathex=[str(project_root)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=excludes,
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe_name = "notamChecker" if is_windows else "notams"
raw_ico = project_root / "icon.ico"
icon_file = (
    _prepare_macos_icns(raw_ico, project_root / "build")
    if is_macos
    else (str(raw_ico) if raw_ico.exists() else None)
)

# Use console=False for GUI bundles on Windows/macOS unless NOTAMS_BUILD_CONSOLE=1
show_console = os.environ.get("NOTAMS_BUILD_CONSOLE", "0") == "1" or sys.platform.startswith("linux")

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name=exe_name,
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    console=show_console,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon=icon_file,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=True,
    upx_exclude=[],
    name=exe_name,
)

if is_macos:
    app = BUNDLE(
        coll,
        name="NOTAMS.app",
        icon=icon_file,
        bundle_identifier="cn.edu.hust.notams",
        info_plist={
            "CFBundleName": "NOTAMS",
            "CFBundleDisplayName": "NOTAMS 航图态势台",
            "CFBundleShortVersionString": "2.0.0",
            "CFBundleVersion": "2.0.0",
            "NSHighResolutionCapable": True,
            "NSAppTransportSecurity": {
                "NSAllowsArbitraryLoads": True,
            },
        },
    )
