"""Cross-platform path resolution for frozen bundles and writable user data."""

from __future__ import annotations

import os
import re
import sys
import tempfile
from pathlib import Path, PureWindowsPath
from typing import Mapping, Optional

APP_NAME = "notams"


def is_frozen(frozen_override: Optional[bool] = None) -> bool:
    """Return True when running inside a PyInstaller or frozen bundle."""
    if frozen_override is not None:
        return bool(frozen_override)
    return bool(getattr(sys, "frozen", False))


def get_project_root() -> Path:
    """Return repository root when running from source."""
    return Path(__file__).resolve().parent.parent


def get_bundle_dir(
    frozen_override: Optional[bool] = None,
    meipass_override: Optional[str | Path] = None,
    exec_path_override: Optional[str | Path] = None,
) -> Path:
    """Return directory containing read-only bundled assets (`web/`, `icon.ico`)."""
    if is_frozen(frozen_override):
        if meipass_override is not None:
            return Path(meipass_override).resolve()
        meipass = getattr(sys, "_MEIPASS", None)
        if meipass:
            return Path(meipass).resolve()
        exe = Path(exec_path_override or sys.executable).resolve()
        return exe.parent
    return get_project_root()


def get_executable_dir(
    frozen_override: Optional[bool] = None,
    exec_path_override: Optional[str | Path] = None,
) -> Path:
    """Return directory of the executable (or project root in source mode)."""
    if is_frozen(frozen_override):
        raw_exe = exec_path_override or sys.executable
        raw_str = str(raw_exe)
        if os.name != "nt" and re.match(r"^(?:[A-Za-z]:[\\/]|\\\\)", raw_str):
            return Path(PureWindowsPath(raw_str).parent.as_posix())
        exe = Path(raw_exe).resolve()
        return exe.parent
    return get_project_root()


def get_web_dir() -> Path:
    """Return absolute path to the read-only `web/` assets directory."""
    return get_bundle_dir() / "web"


def get_icon_path() -> Path:
    """Return absolute path to bundled `icon.ico`."""
    return get_bundle_dir() / "icon.ico"


def get_resource_path(
    relative_path: str | Path,
    *,
    frozen_override: Optional[bool] = None,
    meipass_override: Optional[str | Path] = None,
    exec_path_override: Optional[str | Path] = None,
) -> Path:
    """Resolve a bundled read-only resource (e.g. CA PEM) in source and PyInstaller _MEIPASS."""
    rel = Path(str(relative_path).replace("\\", "/"))
    base = get_bundle_dir(
        frozen_override=frozen_override,
        meipass_override=meipass_override,
        exec_path_override=exec_path_override,
    )
    candidate = base / rel
    if candidate.exists():
        return candidate
    if is_frozen(frozen_override):
        for alt_base in (base / "_internal", base.parent / "Resources", base.parent / "Frameworks"):
            alt = alt_base / rel
            if alt.exists():
                return alt
    return candidate


def _is_restricted_install_path(
    path: Path,
    platform_name: str,
    env: Mapping[str, str],
) -> bool:
    """Detect OS system/read-only application locations where portable writes are unsafe."""
    path_str = str(path)
    norm_posix = path_str.replace("\\", "/")
    lower_posix = norm_posix.lower()

    # Linux AppImage mount or env marker
    if env.get("APPIMAGE") or "/tmp/.mount_" in lower_posix:
        return True

    # macOS .app bundle or /Applications
    if ".app/contents" in lower_posix or lower_posix.endswith(".app"):
        return True
    if platform_name == "darwin" and (
        norm_posix.startswith("/Applications/")
        or norm_posix == "/Applications"
        or norm_posix.startswith("/System/")
    ):
        return True

    # Linux system directories
    if platform_name.startswith("linux"):
        for prefix in ("/opt/", "/usr/", "/snap/", "/var/lib/flatpak/"):
            if norm_posix.startswith(prefix) or norm_posix == prefix.rstrip("/"):
                return True

    # Windows Program Files / Windows directory
    if platform_name == "win32":
        prog_files = [
            env.get("ProgramFiles", r"C:\Program Files"),
            env.get("ProgramFiles(x86)", r"C:\Program Files (x86)"),
            env.get("SystemRoot", r"C:\Windows"),
        ]
        for pf in prog_files:
            if pf:
                pf_norm = pf.replace("\\", "/").rstrip("/").lower()
                if pf_norm and (lower_posix == pf_norm or lower_posix.startswith(pf_norm + "/")):
                    return True

    return False


def _is_dir_writable(directory: Path) -> bool:
    """Verify actual filesystem write permission via an atomic probe file."""
    try:
        if not directory.exists() or not directory.is_dir():
            return False
        config_candidate = directory / "config.ini"
        if config_candidate.exists() and not os.access(config_candidate, os.W_OK):
            return False
        fd, probe_path = tempfile.mkstemp(prefix=".notams_write_probe_", dir=str(directory))
        os.close(fd)
        os.unlink(probe_path)
        return True
    except OSError:
        return False


def get_os_user_data_dir(
    platform_name: Optional[str] = None,
    env: Optional[Mapping[str, str]] = None,
    home_dir: Optional[str | Path] = None,
) -> Path:
    """Return standard OS per-user configuration/data directory for `notams`."""
    plat = platform_name or sys.platform
    environ = env if env is not None else os.environ
    home = Path(home_dir).expanduser() if home_dir is not None else Path.home()

    if plat == "darwin":
        return home / "Library" / "Application Support" / APP_NAME
    if plat == "win32":
        appdata = environ.get("APPDATA")
        base = Path(appdata) if appdata else (home / "AppData" / "Roaming")
        return base / APP_NAME
    xdg_config = environ.get("XDG_CONFIG_HOME")
    base = Path(xdg_config) if xdg_config else (home / ".config")
    return base / APP_NAME


def get_data_dir(
    *,
    env: Optional[Mapping[str, str]] = None,
    frozen_override: Optional[bool] = None,
    exec_path_override: Optional[str | Path] = None,
    project_root_override: Optional[str | Path] = None,
    platform_name: Optional[str] = None,
    home_dir: Optional[str | Path] = None,
) -> Path:
    """Resolve writable directory for `config.ini` and runtime JSON caches.

    Priority:
    1. Explicit `NOTAMS_DATA_DIR` environment variable.
    2. Portable mode: if not in a restricted install location (`/Applications/*.app`,
       `Program Files`, `/opt`, `AppImage`) AND:
       - Frozen mode: `config.ini` exists next to executable and directory is writable.
       - Source mode: project root is writable (with or without existing `config.ini`).
    3. Standard OS user directory (`~/Library/Application Support/notams`,
       `%APPDATA%\\notams`, or `$XDG_CONFIG_HOME/notams` / `~/.config/notams`).
    """
    environ = env if env is not None else os.environ
    plat = platform_name or sys.platform
    frozen = is_frozen(frozen_override)

    explicit = environ.get("NOTAMS_DATA_DIR", "").strip()
    if explicit:
        target = Path(explicit).expanduser().resolve()
        target.mkdir(parents=True, exist_ok=True)
        return target

    if frozen:
        candidate = get_executable_dir(frozen_override=True, exec_path_override=exec_path_override)
        if not _is_restricted_install_path(candidate, plat, environ):
            if (candidate / "config.ini").exists() and _is_dir_writable(candidate):
                return candidate
    else:
        candidate = (
            Path(project_root_override).resolve()
            if project_root_override is not None
            else get_project_root()
        )
        if not _is_restricted_install_path(candidate, plat, environ) and _is_dir_writable(candidate):
            return candidate

    user_dir = get_os_user_data_dir(platform_name=plat, env=environ, home_dir=home_dir)
    try:
        user_dir.mkdir(parents=True, exist_ok=True)
        return user_dir
    except OSError:
        fallback = Path(tempfile.gettempdir()) / APP_NAME
        fallback.mkdir(parents=True, exist_ok=True)
        return fallback


def get_config_path(**kwargs) -> Path:
    """Return writable path to `config.ini`."""
    return get_data_dir(**kwargs) / "config.ini"


def get_cache_path(filename: str = "notam_results.json", **kwargs) -> Path:
    """Return writable path for a cache file inside the active data directory."""
    return get_data_dir(**kwargs) / filename
