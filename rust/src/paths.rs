//! Cross-platform path resolution matching `service/paths.py`.
//!
//! Separates read-only bundled assets (`web/`, `icon.ico`, `service/fetch/dod-root-ca-6.pem`)
//! from writable user data (`config.ini`, JSON caches).

use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

pub const APP_NAME: &str = "notams";

/// Strip Windows verbatim path prefixes (`\\?\C:\...` -> `C:\...`, `\\?\UNC\...` -> `\\...`)
/// produced by `std::fs::canonicalize` on Windows so paths match standard OS & Python `Path.resolve()`.
pub fn strip_windows_verbatim_prefix(path: PathBuf) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{unc}"));
    }
    if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        return PathBuf::from(stripped);
    }
    path
}

pub fn clean_canonicalize(path: PathBuf) -> PathBuf {
    let resolved = path.canonicalize().unwrap_or(path);
    strip_windows_verbatim_prefix(resolved)
}

/// Returns the platform tag matching Python's `sys.platform` (`darwin`, `win32`, `linux`).
pub fn platform_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "windows") {
        "win32"
    } else {
        "linux"
    }
}

/// Detect whether the binary is running as a packaged/frozen desktop bundle
/// (e.g., inside a macOS `.app`, installed Windows dir, or next to bundled `web/`),
/// or from a Cargo source checkout (`rust/target/{debug,release}/notams`).
pub fn is_frozen() -> bool {
    if let Ok(val) = env::var("NOTAMS_MODE") {
        let low = val.trim().to_ascii_lowercase();
        if low == "frozen" {
            return true;
        }
        if low == "source" {
            return false;
        }
    }
    if let Ok(exe) = env::current_exe() {
        let norm = exe.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
        if norm.contains(".app/contents/") {
            return true;
        }
        if let Some(parent) = exe.parent() {
            // Packaged onedir layout: executable sits right beside `web/` or `_internal/web/`
            if parent.join("web").is_dir() || parent.join("_internal").join("web").is_dir() {
                // Distinguish from source checkout where exe is in `rust/target/...`
                if !norm.contains("/target/debug/") && !norm.contains("/target/release/") {
                    return true;
                }
            }
        }
    }
    false
}

/// Locate the repository root when running in source mode, or the bundle root in frozen mode.
pub fn get_bundle_dir() -> PathBuf {
    if let Ok(explicit) = env::var("NOTAMS_BUNDLE_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.exists() {
                return clean_canonicalize(p);
            }
        }
    }

    if let Ok(exe) = env::current_exe() {
        let exe = clean_canonicalize(exe);
        if let Some(exe_dir) = exe.parent() {
            // 1. macOS .app/Contents/MacOS/notams -> Contents/Resources
            if let Some(contents_dir) = exe_dir.parent() {
                let res = contents_dir.join("Resources");
                if res.join("web").is_dir() {
                    return res;
                }
            }
            // 2. Same dir or `_internal/`
            if exe_dir.join("web").is_dir() {
                return exe_dir.to_path_buf();
            }
            if exe_dir.join("_internal").join("web").is_dir() {
                return exe_dir.join("_internal");
            }
            // 3. Walk upwards to find source repo root containing `web/templates/index.html`
            let mut cur: Option<&Path> = Some(exe_dir);
            while let Some(dir) = cur {
                if dir.join("web").join("templates").join("index.html").is_file() {
                    return dir.to_path_buf();
                }
                cur = dir.parent();
            }
        }
    }

    // 4. Current working directory fallback
    if let Ok(cwd) = env::current_dir() {
        if cwd.join("web").join("templates").join("index.html").is_file() {
            return cwd;
        }
        if let Some(parent) = cwd.parent() {
            if parent
                .join("web")
                .join("templates")
                .join("index.html")
                .is_file()
            {
                return parent.to_path_buf();
            }
        }
        return cwd;
    }

    PathBuf::from(".")
}

pub fn get_executable_dir() -> PathBuf {
    if is_frozen() {
        if let Ok(exe) = env::current_exe() {
            let exe = clean_canonicalize(exe);
            if let Some(parent) = exe.parent() {
                return parent.to_path_buf();
            }
        }
    }
    get_bundle_dir()
}

pub fn get_web_dir() -> PathBuf {
    get_bundle_dir().join("web")
}

pub fn get_icon_path() -> PathBuf {
    get_bundle_dir().join("icon.ico")
}

pub fn get_resource_path(relative_path: &str) -> PathBuf {
    let rel = PathBuf::from(relative_path.replace('\\', "/"));
    let base = get_bundle_dir();
    let candidate = base.join(&rel);
    if candidate.exists() {
        return candidate;
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            for alt_base in [
                exe_dir.join("_internal"),
                exe_dir
                    .parent()
                    .map(|p| p.join("Resources"))
                    .unwrap_or_default(),
                exe_dir
                    .parent()
                    .map(|p| p.join("Frameworks"))
                    .unwrap_or_default(),
            ] {
                if !alt_base.as_os_str().is_empty() {
                    let alt = alt_base.join(&rel);
                    if alt.exists() {
                        return alt;
                    }
                }
            }
        }
    }
    candidate
}

pub fn is_restricted_install_path(
    path: &Path,
    plat: &str,
    env_map: &HashMap<String, String>,
) -> bool {
    let norm_posix = path.to_string_lossy().replace('\\', "/");
    let lower_posix = norm_posix.to_ascii_lowercase();

    if env_map
        .get("APPIMAGE")
        .map(|s| !s.is_empty())
        .unwrap_or(false)
        || lower_posix.contains("/tmp/.mount_")
    {
        return true;
    }

    if lower_posix.contains(".app/contents") || lower_posix.ends_with(".app") {
        return true;
    }
    if plat == "darwin"
        && (norm_posix.starts_with("/Applications/")
            || norm_posix == "/Applications"
            || norm_posix.starts_with("/System/"))
    {
        return true;
    }

    if plat.starts_with("linux") {
        for prefix in ["/opt/", "/usr/", "/snap/", "/var/lib/flatpak/"] {
            if norm_posix.starts_with(prefix) || norm_posix == prefix.trim_end_matches('/') {
                return true;
            }
        }
    }

    if plat == "win32" {
        let prog_files = [
            env_map
                .get("ProgramFiles")
                .cloned()
                .unwrap_or_else(|| r"C:\Program Files".to_string()),
            env_map
                .get("ProgramFiles(x86)")
                .cloned()
                .unwrap_or_else(|| r"C:\Program Files (x86)".to_string()),
            env_map
                .get("SystemRoot")
                .cloned()
                .unwrap_or_else(|| r"C:\Windows".to_string()),
        ];
        for pf in prog_files {
            let pf_norm = pf
                .replace('\\', "/")
                .trim_end_matches('/')
                .to_ascii_lowercase();
            if !pf_norm.is_empty()
                && (lower_posix == pf_norm || lower_posix.starts_with(&format!("{pf_norm}/")))
            {
                return true;
            }
        }
    }

    false
}

fn is_dir_writable(dir: &Path) -> bool {
    if !dir.exists() || !dir.is_dir() {
        return false;
    }
    let cfg = dir.join("config.ini");
    if cfg.exists() {
        if let Ok(meta) = fs::metadata(&cfg) {
            if meta.permissions().readonly() {
                return false;
            }
        }
    }
    let probe = dir.join(format!(".notams_write_probe_{}", std::process::id()));
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

pub fn get_os_user_data_dir(
    plat: &str,
    env_map: &HashMap<String, String>,
    home_dir: Option<&Path>,
) -> PathBuf {
    let home = home_dir
        .map(PathBuf::from)
        .or_else(|| env_map.get("HOME").map(PathBuf::from))
        .or_else(|| env_map.get("USERPROFILE").map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("."));

    if plat == "darwin" {
        return home
            .join("Library")
            .join("Application Support")
            .join(APP_NAME);
    }
    if plat == "win32" {
        let base = env_map
            .get("APPDATA")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Roaming"));
        return base.join(APP_NAME);
    }
    let base = env_map
        .get("XDG_CONFIG_HOME")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".config"));
    base.join(APP_NAME)
}

pub fn resolve_data_dir(
    env_map: &HashMap<String, String>,
    frozen: bool,
    exec_dir: &Path,
    project_root: &Path,
    plat: &str,
    home_dir: Option<&Path>,
) -> PathBuf {
    if let Some(explicit) = env_map
        .get("NOTAMS_DATA_DIR")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        let target = PathBuf::from(explicit);
        let _ = fs::create_dir_all(&target);
        return clean_canonicalize(target);
    }

    if frozen {
        if !is_restricted_install_path(exec_dir, plat, env_map)
            && exec_dir.join("config.ini").exists()
            && is_dir_writable(exec_dir)
        {
            return exec_dir.to_path_buf();
        }
    } else if !is_restricted_install_path(project_root, plat, env_map)
        && is_dir_writable(project_root)
    {
        return project_root.to_path_buf();
    }

    let user_dir = get_os_user_data_dir(plat, env_map, home_dir);
    if fs::create_dir_all(&user_dir).is_ok() {
        return user_dir;
    }

    let fallback = env::temp_dir().join(APP_NAME);
    let _ = fs::create_dir_all(&fallback);
    fallback
}

pub fn get_data_dir() -> PathBuf {
    let env_map: HashMap<String, String> = env::vars().collect();
    let frozen = is_frozen();
    let exec_dir = get_executable_dir();
    let bundle_dir = get_bundle_dir();
    resolve_data_dir(
        &env_map,
        frozen,
        &exec_dir,
        &bundle_dir,
        platform_name(),
        None,
    )
}

pub fn get_config_path() -> PathBuf {
    get_data_dir().join("config.ini")
}

pub fn get_cache_path(filename: &str) -> PathBuf {
    get_data_dir().join(filename)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restricted_locations_fallback_to_os_user_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("mock_home");

        let mac = resolve_data_dir(
            &HashMap::new(),
            true,
            Path::new("/Applications/NOTAMS.app/Contents/MacOS"),
            tmp.path(),
            "darwin",
            Some(&home),
        );
        assert_eq!(mac, home.join("Library/Application Support/notams"));

        let appdata = home.join("AppData/Roaming");
        let mut win_env = HashMap::new();
        win_env.insert("APPDATA".into(), appdata.to_string_lossy().into_owned());
        win_env.insert("ProgramFiles".into(), r"C:\Program Files".into());
        let win = resolve_data_dir(
            &win_env,
            true,
            Path::new(r"C:\Program Files\NOTAMS"),
            tmp.path(),
            "win32",
            Some(&home),
        );
        assert_eq!(win, appdata.join("notams"));

        let xdg = home.join(".xdg_cfg");
        let mut lin_env = HashMap::new();
        lin_env.insert("XDG_CONFIG_HOME".into(), xdg.to_string_lossy().into_owned());
        lin_env.insert("APPIMAGE".into(), "/opt/notams.AppImage".into());
        let lin = resolve_data_dir(
            &lin_env,
            true,
            Path::new("/opt/notams"),
            tmp.path(),
            "linux",
            Some(&home),
        );
        assert_eq!(lin, xdg.join("notams"));
    }

    #[test]
    fn portable_mode_and_explicit_env_override() {
        let tmp = tempfile::tempdir().unwrap();
        let custom = tmp.path().join("custom_data");
        let mut env_map = HashMap::new();
        env_map.insert(
            "NOTAMS_DATA_DIR".into(),
            custom.to_string_lossy().into_owned(),
        );
        let res = resolve_data_dir(&env_map, true, tmp.path(), tmp.path(), "darwin", None);
        assert_eq!(res, custom.canonicalize().unwrap());

        let portable = tmp.path().join("portable");
        fs::create_dir_all(&portable).unwrap();
        fs::write(portable.join("config.ini"), "[SERVER]\nport=5000\n").unwrap();
        let res_p = resolve_data_dir(
            &HashMap::new(),
            true,
            &portable,
            tmp.path(),
            "win32",
            Some(&tmp.path().join("home")),
        );
        assert_eq!(res_p, portable);
    }

    #[test]
    fn strip_windows_verbatim_prefix_handles_drive_and_unc() {
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from(r"\\?\C:\Users\demo\AppData")),
            PathBuf::from(r"C:\Users\demo\AppData")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from(r"\\?\UNC\server\share\dir")),
            PathBuf::from(r"\\server\share\dir")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from("/tmp/notams")),
            PathBuf::from("/tmp/notams")
        );
    }
}
