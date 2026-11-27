# -*- mode: python ; coding: utf-8 -*-
"""Cross-platform PyInstaller --onedir specification for NOTAMS Tactical Console."""

import os
import sys
from pathlib import Path

from PyInstaller.utils.hooks import (
    collect_data_files,
    collect_dynamic_libs,
    collect_submodules,
    copy_metadata,
)

project_root = Path(SPECPATH).resolve()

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

# Optional pywebview desktop window support when installed on build machine
try:
    datas += collect_data_files("webview")
    hiddenimports += collect_submodules("webview")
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

is_macos = sys.platform == "darwin"
is_windows = sys.platform == "win32"
exe_name = "notamChecker" if is_windows else "notams"
icon_file = str(project_root / "icon.ico") if (project_root / "icon.ico").exists() else None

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
        },
    )
