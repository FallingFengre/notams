"""
FAA NOTAM 浏览器会话管理器（可选扩展：仅用于历史归档检索 / FNS 备用源）。

实时态势默认使用纯 HTTP DAIP + 中国海事局 MSA，零浏览器内核依赖。
当源码环境安装了 `pip install ".[archive]"`（playwright + camoufox>=0.5.9）时：
  1. 兼容 camoufox 0.5.9+ 内置扩展架构（不再强导入已移除的 maybe_download_addons）；
  2. 所有 Playwright 操作绑定在单工作线程 ThreadPoolExecutor 内执行，避免跨线程 greenlet 报错；
  3. 轻量桌面包未安装 playwright/camoufox 时优雅返回 package_installed=False。
"""

from __future__ import annotations

import importlib.util
import sys
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Dict, Optional

import config

NSAPP_URL = 'https://notams.aim.faa.gov/notamSearch/'


class CamoufoxKernelMissingError(RuntimeError):
    """Raised when Playwright/Camoufox packages or browser binaries are not installed."""

    code = "CAMOUFOX_KERNEL_MISSING"

    def __init__(self, detail: str = "", *, package_missing: bool = False):
        self.package_missing = package_missing
        self.detail = detail
        if package_missing:
            msg = (
                "[CAMOUFOX_KERNEL_MISSING] 当前为轻量纯 HTTP 运行环境（未安装 playwright/camoufox 可选归档扩展）。"
                "实时态势已通过 DAIP + MSA 全量覆盖；如需检索已过期的历史归档，可在源码环境执行 "
                '`pip install ".[archive]"` 并运行 `python -m camoufox fetch`。'
            )
        else:
            msg = (
                "[CAMOUFOX_KERNEL_MISSING] 未检测到已初始化的 Camoufox 浏览器内核，"
                "请先执行 `python -m camoufox fetch` 或在历史归档面板点击初始化内核。"
            )
        if detail:
            msg = f"{msg} ({detail})"
        super().__init__(msg)


_setup_lock = threading.Lock()
_setup_state: Dict[str, Any] = {
    "installing": False,
    "last_error": None,
    "last_completed": None,
}


def has_archive_packages() -> bool:
    """Return True if both `camoufox` and `playwright` Python packages are importable."""
    try:
        return (
            importlib.util.find_spec("camoufox") is not None
            and importlib.util.find_spec("playwright") is not None
        )
    except Exception:
        return False


def check_camoufox_status() -> Dict[str, Any]:
    """Check whether optional Camoufox + Playwright packages and browser kernel are ready."""
    pkg_installed = has_archive_packages()
    status: Dict[str, Any] = {
        "package_installed": pkg_installed,
        "lightweight_mode": not pkg_installed,
        "installed": False,
        "ready": False,
        "path": None,
        "version": None,
        "installing": _setup_state["installing"],
        "error": _setup_state["last_error"],
    }
    if not pkg_installed:
        status["error"] = None
        return status

    try:
        from camoufox.exceptions import CamoufoxNotInstalled, UnsupportedVersion
        from camoufox.pkgman import camoufox_path, installed_verstr, launch_path

        folder = camoufox_path(download_if_missing=False)
        exe_path = launch_path(folder)
        status["installed"] = True
        status["ready"] = True
        status["path"] = str(exe_path)
        try:
            status["version"] = installed_verstr()
        except Exception:
            status["version"] = folder.name if folder else None
        status["error"] = None
    except (CamoufoxNotInstalled, UnsupportedVersion, FileNotFoundError) as exc:
        status["installed"] = False
        status["ready"] = False
        if not status["error"]:
            status["error"] = str(exc)
    except Exception as exc:
        status["installed"] = False
        status["ready"] = False
        status["error"] = str(exc)
    return status


def install_camoufox_kernel(force: bool = False) -> Dict[str, Any]:
    """Download and initialize Camoufox browser kernel (compatible with camoufox 0.5.9+ and 0.4.x)."""
    if not has_archive_packages():
        err_msg = '当前轻量环境未安装可选归档依赖，请在源码环境执行: pip install ".[archive]"'
        return {"status": "error", "error": err_msg, "camoufox": check_camoufox_status()}

    with _setup_lock:
        if _setup_state["installing"]:
            return {"status": "installing", "camoufox": check_camoufox_status()}
        _setup_state["installing"] = True
        _setup_state["last_error"] = None

    try:
        print("[进度] [内核安装] 正在连接仓库同步 Camoufox 浏览器内核...")
        import camoufox.pkgman as pm
        from camoufox.geolocation import ALLOW_GEOIP, download_mmdb

        # Redirect rich console output into sys.stdout so LogCapture streams progress to UI
        try:
            from rich.console import Console

            pm.console = Console(file=sys.stdout, force_terminal=False, color_system=None)
        except Exception:
            pass

        used_cli_fetch = False
        if not force:
            try:
                from camoufox.__main__ import fetch as cli_fetch_cmd

                fetch_fn = getattr(cli_fetch_cmd, "callback", None)
                if callable(fetch_fn):
                    fetch_fn(None)
                    used_cli_fetch = True
            except (Exception, SystemExit) as cli_exc:
                print(f"[警告] [内核安装] camoufox.__main__.fetch 回退至 pkgman 路径: {cli_exc}")

        if not used_cli_fetch:
            if force:
                fetcher = pm.CamoufoxFetcher()
                fetcher.install(replace=True)
            else:
                folder = pm.camoufox_path(download_if_missing=True)
                print(f"[进度] [内核安装] 浏览器主程序已就绪: {folder}")

            if ALLOW_GEOIP:
                try:
                    print("[进度] [内核安装] 正在检查 GeoIP 数据库...")
                    download_mmdb()
                except Exception as geo_exc:
                    print(f"[警告] [内核安装] GeoIP 下载跳过: {geo_exc}")

            # camoufox >= 0.5.9: fingerprint generator model initialization
            try:
                from camoufox.fpgen_model import ensure_fpgen_model

                ensure_fpgen_model()
            except ImportError:
                pass
            except Exception as fp_exc:
                print(f"[警告] [内核安装] fpgen 模型检查跳过: {fp_exc}")

            # camoufox < 0.5.9 legacy addon downloader (addons are bundled in >= 0.5.9)
            try:
                import camoufox.addons as addons_mod

                legacy_dl = getattr(addons_mod, "maybe_download_addons", None)
                default_addons = getattr(addons_mod, "DefaultAddons", None)
                if callable(legacy_dl) and default_addons is not None:
                    legacy_dl(list(default_addons))
            except Exception as addon_exc:
                print(f"[警告] [内核安装] 扩展组件检查跳过: {addon_exc}")

        reset_session()
        with _setup_lock:
            _setup_state["installing"] = False
            _setup_state["last_error"] = None
            _setup_state["last_completed"] = time.time()

        final_status = check_camoufox_status()
        print(f"[进度] [内核安装] Camoufox 内核安装完成 ({final_status.get('version') or 'ready'})！")
        return {"status": "ready", "camoufox": final_status}
    except (Exception, SystemExit) as exc:
        err_msg = str(exc)
        print(f"[错误] [内核安装] Camoufox 内核自动下载失败: {err_msg}")
        traceback.print_exc()
        with _setup_lock:
            _setup_state["installing"] = False
            _setup_state["last_error"] = err_msg
        return {"status": "error", "error": err_msg, "camoufox": check_camoufox_status()}


def start_camoufox_setup_async(force: bool = False) -> Dict[str, Any]:
    """Start Camoufox kernel installation in a background daemon thread."""
    current = check_camoufox_status()
    if not current.get("package_installed"):
        return {
            "status": "unavailable",
            "message": '当前轻量版未内置 playwright/camoufox，请在源码环境执行 pip install ".[archive]"',
            "camoufox": current,
        }
    if current["installing"]:
        return {
            "status": "installing",
            "message": "Camoufox 浏览器内核正在后台下载中，请稍候...",
            "camoufox": current,
        }
    if current["ready"] and not force:
        return {
            "status": "ready",
            "message": "Camoufox 浏览器内核已就绪",
            "camoufox": current,
        }

    worker = threading.Thread(
        target=install_camoufox_kernel,
        kwargs={"force": force},
        daemon=True,
        name="camoufox-kernel-installer",
    )
    worker.start()
    return {
        "status": "started",
        "message": "已在后台启动 Camoufox 浏览器内核下载，可在终端日志查看进度",
        "camoufox": check_camoufox_status(),
    }


# 页面内 fetch 脚本：单次查询
FETCH_JS = r"""
async (payload) => {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(payload)) {
        body.append(k, v);
    }
    const r = await fetch('/notamSearch/search', {
        method: 'POST',
        headers: {'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'},
        body: body.toString()
    });
    if (r.status === 200) return {status: r.status, data: await r.json()};
    return {status: r.status, data: null};
}
"""

# 页面内批量 fetch 脚本：多个查询在浏览器 JS 中并行执行
BATCH_FETCH_JS = r"""
async (queries) => {
    const results = {};
    const promises = [];
    for (const [key, payload] of Object.entries(queries)) {
        promises.push((async (k, p) => {
            const body = new URLSearchParams();
            for (const [kv, v] of Object.entries(p)) {
                body.append(kv, v);
            }
            const r = await fetch('/notamSearch/search', {
                method: 'POST',
                headers: {'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'},
                body: body.toString()
            });
            if (r.status === 200) {
                results[k] = {status: 200, data: await r.json()};
            } else {
                results[k] = {status: r.status, data: null};
            }
        })(key, payload));
    }
    await Promise.all(promises);
    return results;
}
"""


class FaaBrowserSession:
    """FAA NOTAM 浏览器会话（单线程 Executor 隔离 Playwright greenlet）。"""

    def __init__(self):
        self._lock = threading.Lock()
        self._executor: Optional[ThreadPoolExecutor] = None
        self._pw = None
        self._browser = None
        self._context = None
        self._page = None
        self._initialized = False

    def _submit(self, operation, *args):
        with self._lock:
            if self._executor is None:
                self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="faa-browser")
            return self._executor.submit(operation, *args)

    def warm_up(self):
        """可选后台预热查询页。"""
        if not has_archive_packages():
            return
        self._submit(self._warm_up)

    def _warm_up(self):
        try:
            self._ensure_ready()
        except Exception as exc:
            print(f"[FAA] 后台初始化失败，历史查询时将重试：{exc}")

    def _launch(self):
        """启动 Camoufox 无头浏览器，完成 Akamai challenge。必须在同一工作线程调用。"""
        launch_started = time.perf_counter()
        self._close_unsafe()

        kernel_status = check_camoufox_status()
        if not kernel_status.get("package_installed"):
            raise CamoufoxKernelMissingError(package_missing=True)
        if not kernel_status["ready"]:
            raise CamoufoxKernelMissingError(kernel_status.get("error") or "", package_missing=False)

        from camoufox.exceptions import CamoufoxNotInstalled, UnsupportedVersion
        from camoufox.utils import launch_options
        from playwright.sync_api import sync_playwright

        self._pw = sync_playwright().start()

        try:
            opts = launch_options(headless=True)
            self._browser = self._pw.firefox.launch(**opts)
            print("[FAA] 已启动 Camoufox 无头浏览器")
        except (CamoufoxNotInstalled, UnsupportedVersion, FileNotFoundError) as exc:
            self._close_unsafe()
            raise CamoufoxKernelMissingError(str(exc), package_missing=False) from exc
        except Exception as e:
            self._close_unsafe()
            err_str = str(e)
            if "not installed" in err_str.lower() or "camoufox fetch" in err_str.lower():
                raise CamoufoxKernelMissingError(err_str, package_missing=False) from e
            raise RuntimeError(f"无法启动 Camoufox: {e}") from e

        try:
            context = self._browser.new_context()
            page = context.new_page()

            page.goto(NSAPP_URL, timeout=60000, wait_until="domcontentloaded")
            self._wait_for_page_idle(page)
            content = page.content()
            if "Access Denied" in content:
                raise RuntimeError("页面仍被 Akamai 拒绝，可能需要更换网络出口")

            print(f"[FAA] 查询页就绪，浏览器启动耗时 {time.perf_counter() - launch_started:.1f}s")
        except Exception:
            self._close_unsafe()
            raise

        self._context = context
        self._page = page
        self._initialized = True

    @staticmethod
    def _wait_for_page_idle(page):
        from playwright.sync_api import TimeoutError as PlaywrightTimeoutError

        try:
            page.wait_for_load_state(
                "networkidle",
                timeout=max(1, config.PW_PAGE_WAIT * 1000),
            )
        except PlaywrightTimeoutError:
            pass

    def _do_single(self, payload):
        for attempt in range(1, config.PW_MAX_RETRIES + 1):
            try:
                result = self._page.evaluate(FETCH_JS, payload)
                if result is None:
                    raise Exception("page.evaluate 返回 None")

                if result.get("status") == 200:
                    return result["data"]

                if result.get("status") == 403:
                    print(f"[FAA] 403 (第{attempt}次)，重新过 challenge...")
                    self._rechallenge()
                    continue

                raise RuntimeError(f'FAA 服务端错误 status={result.get("status")}')

            except RuntimeError:
                raise
            except Exception as e:
                if self._is_network_error(str(e)):
                    if attempt < config.PW_MAX_RETRIES:
                        print(f"[FAA] 网络异常 (第{attempt}次)，重启重试...")
                        self._restart()
                        continue
                if attempt >= config.PW_MAX_RETRIES:
                    raise RuntimeError(f"FAA 请求在 {config.PW_MAX_RETRIES} 次尝试后仍失败: {e}")
                continue

        raise RuntimeError("FAA 请求失败")

    def _do_batch(self, queries):
        batch_size = 15
        keys = list(queries.keys())
        all_results = {}

        for batch_start in range(0, len(keys), batch_size):
            batch_keys = keys[batch_start:batch_start + batch_size]
            batch = {k: queries[k] for k in batch_keys}

            for attempt in range(1, config.PW_MAX_RETRIES + 1):
                try:
                    results = self._page.evaluate(BATCH_FETCH_JS, batch)
                    if results is None:
                        raise Exception("batch evaluate 返回 None")

                    batch_ok = True
                    for k in batch_keys:
                        r = results.get(k)
                        if r and r.get("status") == 200:
                            all_results[k] = r["data"]
                        elif r and r.get("status") == 403:
                            batch_ok = False
                            break
                        else:
                            all_results[k] = None

                    if batch_ok:
                        break

                    print(f"[FAA] 批量请求 403 (第{attempt}次)，重新过 challenge...")
                    self._rechallenge()
                    continue

                except Exception as e:
                    if self._is_network_error(str(e)):
                        if attempt < config.PW_MAX_RETRIES:
                            print(f"[FAA] 批量网络异常 (第{attempt}次)，重启重试...")
                            self._restart()
                            continue
                    if attempt >= config.PW_MAX_RETRIES:
                        raise RuntimeError(f"批量请求在 {config.PW_MAX_RETRIES} 次尝试后仍失败: {e}")
                    continue

        return all_results

    def _ensure_ready(self):
        if not self._initialized or self._browser is None or not self._browser.is_connected():
            self._restart()
            return
        try:
            content = self._page.content()
            if "Access Denied" in content:
                print("[FAA] 会话过期，重新 challenge...")
                self._rechallenge()
        except Exception:
            self._restart()

    def _restart(self):
        print("[FAA] 启动浏览器会话...")
        self._launch()

    def _rechallenge(self):
        try:
            self._page.goto(NSAPP_URL, timeout=60000, wait_until="domcontentloaded")
            self._wait_for_page_idle(self._page)
            if "Access Denied" in self._page.content():
                print("[FAA] challenge 仍然失败，完整重启...")
                self._restart()
            else:
                print("[FAA] challenge 重新通过")
        except Exception:
            self._restart()

    def _is_network_error(self, msg):
        msg_lower = msg.lower()
        return any(kw in msg_lower for kw in [
            "connection", "timeout", "protocol", "network",
            "target closed", "browser has been closed", "websocket",
            "eof", "reset", "refused", "tunneling",
            "page crashed", "target crashed", "ns_error",
        ])

    def _close_unsafe(self):
        try:
            if self._browser:
                self._browser.close()
        except Exception:
            pass
        try:
            if self._pw:
                self._pw.stop()
        except Exception:
            pass
        self._browser = self._context = self._page = self._pw = None
        self._initialized = False

    def close(self):
        with self._lock:
            if self._executor is not None:
                self._executor.submit(self._close_unsafe)
                self._executor.shutdown(wait=True)
                self._executor = None

    def search(self, payload):
        if not has_archive_packages():
            raise CamoufoxKernelMissingError(package_missing=True)
        data = self._submit(self._search, payload).result()
        time.sleep(0.1)
        return data

    def _search(self, payload):
        self._ensure_ready()
        return self._do_single(payload)

    def batch_search(self, queries):
        if not has_archive_packages():
            raise CamoufoxKernelMissingError(package_missing=True)
        return self._submit(self._batch_search, queries).result()

    def _batch_search(self, queries):
        self._ensure_ready()
        return self._do_batch(queries)

    def search_with_pagination(self, payload, max_pages=100):
        if not has_archive_packages():
            raise CamoufoxKernelMissingError(package_missing=True)
        return self._submit(self._search_with_pagination, payload, max_pages).result()

    def _search_with_pagination(self, payload, max_pages):
        self._ensure_ready()
        all_notams = []
        num = 30
        page = 0
        while num == 30 and page < max_pages:
            p = dict(payload)
            p["offset"] = str(page * 30)
            data = self._do_single(p)
            notams = data.get("notamList", [])
            num = len(notams)
            all_notams.extend(notams)
            page += 1
        return {"notamList": all_notams}


_session: Optional[FaaBrowserSession] = None
_session_lock = threading.Lock()


def get_session() -> FaaBrowserSession:
    """获取全局单例会话。"""
    global _session
    if _session is None:
        with _session_lock:
            if _session is None:
                _session = FaaBrowserSession()
    return _session


def reset_session() -> None:
    """关闭并重置全局会话。"""
    global _session
    with _session_lock:
        if _session is not None:
            _session.close()
            _session = None
