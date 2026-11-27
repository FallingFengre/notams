"""
FAA NOTAM 浏览器会话管理器与 Camoufox 内核运行时检测/下载器。

方案（Camoufox）：
  1. Camoufox 是基于 Firefox 的反检测无头浏览器，能稳定通过 Akamai challenge；
  2. 查询用 page.evaluate() 在浏览器 JS 中 fetch（真实网络栈+TLS指纹）；
  3. 批量查询用 Promise.all() 在浏览器内部并行，避免 Playwright greenlet 跨线程问题；
  4. 支持应用内检测内核状态并通过 Camoufox Python API 免命令行后台拉取内核。
"""

from __future__ import annotations

import sys
import threading
import time
import traceback
from typing import Any, Dict, Optional

import config

NSAPP_URL = 'https://notams.aim.faa.gov/notamSearch/'


class CamoufoxKernelMissingError(RuntimeError):
    """Raised when the Camoufox browser binary is not installed yet."""

    code = "CAMOUFOX_KERNEL_MISSING"

    def __init__(self, detail: str = ""):
        msg = (
            "[CAMOUFOX_KERNEL_MISSING] 未检测到 Camoufox 无头浏览器内核。"
            "可在界面左上角点击「一键下载内核」自动完成安装；离线手动绘区与本地缓存查看不受影响。"
        )
        if detail:
            msg = f"{msg} ({detail})"
        super().__init__(msg)
        self.detail = detail


_setup_lock = threading.Lock()
_setup_state: Dict[str, Any] = {
    "installing": False,
    "last_error": None,
    "last_completed": None,
}


def check_camoufox_status() -> Dict[str, Any]:
    """Check whether Camoufox browser kernel is installed and ready on disk."""
    status: Dict[str, Any] = {
        "installed": False,
        "ready": False,
        "path": None,
        "version": None,
        "installing": _setup_state["installing"],
        "error": _setup_state["last_error"],
    }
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
    """Download and initialize Camoufox browser kernel directly via Python API."""
    with _setup_lock:
        if _setup_state["installing"]:
            return {"status": "installing", "camoufox": check_camoufox_status()}
        _setup_state["installing"] = True
        _setup_state["last_error"] = None

    try:
        print("[进度] [内核安装] 正在连接仓库同步 Camoufox 浏览器内核元数据...")
        import camoufox.pkgman as pm
        from camoufox.addons import DefaultAddons, maybe_download_addons
        from camoufox.geolocation import ALLOW_GEOIP, download_mmdb

        # Redirect rich console output into sys.stdout so LogCapture streams progress to UI
        try:
            from rich.console import Console

            pm.console = Console(file=sys.stdout, force_terminal=False, color_system=None)
        except Exception:
            pass

        if force:
            fetcher = pm.CamoufoxFetcher()
            print(f"[进度] [内核安装] 正在重新拉取 Camoufox v{fetcher.verstr}...")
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

        try:
            print("[进度] [内核安装] 正在检查默认扩展组件...")
            maybe_download_addons(list(DefaultAddons))
        except Exception as addon_exc:
            print(f"[警告] [内核安装] 扩展组件下载跳过: {addon_exc}")

        reset_session()
        with _setup_lock:
            _setup_state["installing"] = False
            _setup_state["last_error"] = None
            _setup_state["last_completed"] = time.time()

        final_status = check_camoufox_status()
        print(f"[进度] [内核安装] Camoufox 内核安装完成 ({final_status.get('version') or 'ready'})！")
        return {"status": "ready", "camoufox": final_status}
    except Exception as exc:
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
        "message": "已在后台启动 Camoufox 浏览器内核下载，可在顶栏或终端日志查看进度",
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
    """FAA NOTAM 浏览器会话。"""

    def __init__(self):
        self._lock = threading.Lock()
        self._pw = None
        self._browser = None
        self._context = None
        self._page = None
        self._challenge_page = None
        self._initialized = False
        self._owner_thread: Optional[threading.Thread] = None

    def _launch(self):
        """启动 Camoufox 无头浏览器，完成 Akamai challenge。必须在同一线程调用。"""
        self._close_unsafe()

        kernel_status = check_camoufox_status()
        if not kernel_status["ready"]:
            raise CamoufoxKernelMissingError(kernel_status.get("error") or "")

        from camoufox.exceptions import CamoufoxNotInstalled, UnsupportedVersion
        from camoufox.utils import launch_options
        from playwright.sync_api import sync_playwright

        self._pw = sync_playwright().start()

        browser = None
        try:
            opts = launch_options(headless=True)
            browser = self._pw.firefox.launch(**opts)
            print('[FAA] 已启动 Camoufox 无头浏览器')
        except (CamoufoxNotInstalled, UnsupportedVersion, FileNotFoundError) as exc:
            try:
                if self._pw:
                    self._pw.stop()
            except Exception:
                pass
            self._pw = None
            raise CamoufoxKernelMissingError(str(exc)) from exc
        except Exception as e:
            try:
                if self._pw:
                    self._pw.stop()
            except Exception:
                pass
            self._pw = None
            err_str = str(e)
            if "not installed" in err_str.lower() or "camoufox fetch" in err_str.lower():
                raise CamoufoxKernelMissingError(err_str) from e
            raise RuntimeError(f'无法启动 Camoufox: {e}') from e

        try:
            context = browser.new_context()
            page = context.new_page()

            page.goto(NSAPP_URL, timeout=60000, wait_until='domcontentloaded')
            page.wait_for_timeout(config.PW_PAGE_WAIT * 1000)
            content = page.content()
            if 'Access Denied' in content:
                browser.close()
                raise RuntimeError('页面仍被 Akamai 拒绝，可能需要更换网络出口')

            print('[FAA] Akamai challenge 通过，会话已就绪')

        except Exception:
            try:
                browser.close()
            except Exception:
                pass
            raise

        self._browser = browser
        self._context = context
        self._page = page
        self._initialized = True
        self._owner_thread = threading.current_thread()

    def _do_single(self, payload):
        """执行单次查询（必须在持有 lock 的 owner thread 中调用）。"""
        for attempt in range(1, config.PW_MAX_RETRIES + 1):
            try:
                result = self._page.evaluate(FETCH_JS, payload)
                if result is None:
                    raise Exception('page.evaluate 返回 None')

                if result.get('status') == 200:
                    return result['data']

                if result.get('status') == 403:
                    print(f'[FAA] 403 (第{attempt}次)，重新过 challenge...')
                    self._rechallenge()
                    continue

                raise RuntimeError(f'FAA 服务端错误 status={result.get("status")}')

            except RuntimeError:
                raise
            except Exception as e:
                if self._is_network_error(str(e)):
                    if attempt < config.PW_MAX_RETRIES:
                        print(f'[FAA] 网络异常 (第{attempt}次)，重启重试...')
                        self._restart()
                        continue
                if attempt >= config.PW_MAX_RETRIES:
                    raise RuntimeError(
                        f'FAA 请求在 {config.PW_MAX_RETRIES} 次尝试后仍失败: {e}')
                continue

        raise RuntimeError('FAA 请求失败')

    def _do_batch(self, queries):
        """执行批量查询。queries = {key: payload}。"""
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
                        raise Exception('batch evaluate 返回 None')

                    batch_ok = True
                    for k in batch_keys:
                        r = results.get(k)
                        if r and r.get('status') == 200:
                            all_results[k] = r['data']
                        elif r and r.get('status') == 403:
                            batch_ok = False
                            break
                        else:
                            all_results[k] = None

                    if batch_ok:
                        break

                    print(f'[FAA] 批量请求 403 (第{attempt}次)，重新过 challenge...')
                    self._rechallenge()
                    continue

                except Exception as e:
                    if self._is_network_error(str(e)):
                        if attempt < config.PW_MAX_RETRIES:
                            print(f'[FAA] 批量网络异常 (第{attempt}次)，重启重试...')
                            self._restart()
                            continue
                    if attempt >= config.PW_MAX_RETRIES:
                        raise RuntimeError(f'批量请求在 {config.PW_MAX_RETRIES} 次尝试后仍失败: {e}')
                    continue

        return all_results

    def _ensure_ready(self):
        """确保浏览器就绪。"""
        if not self._initialized or self._browser is None or not self._browser.is_connected():
            self._restart()
            return
        try:
            content = self._page.content()
            if 'Access Denied' in content:
                print('[FAA] 会话过期，重新 challenge...')
                self._rechallenge()
        except Exception:
            self._restart()

    def _restart(self):
        """重启浏览器。"""
        print('[FAA] 启动浏览器会话...')
        self._launch()

    def _rechallenge(self):
        """重新过 Akamai challenge。"""
        try:
            self._page.goto(NSAPP_URL, timeout=60000, wait_until='domcontentloaded')
            self._page.wait_for_timeout(config.PW_PAGE_WAIT * 1000)
            if 'Access Denied' in self._page.content():
                print('[FAA] challenge 仍然失败，完整重启...')
                self._restart()
            else:
                print('[FAA] challenge 重新通过')
        except Exception:
            self._restart()

    def _is_network_error(self, msg):
        msg_lower = msg.lower()
        return any(kw in msg_lower for kw in [
            'connection', 'timeout', 'protocol', 'network',
            'target closed', 'browser has been closed', 'websocket',
            'eof', 'reset', 'refused', 'tunneling',
            'page crashed', 'target crashed', 'ns_error',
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
            self._close_unsafe()

    def search(self, payload):
        """单次 FAA search API 调用。线程安全（排队等锁）。"""
        with self._lock:
            self._ensure_ready()
            data = self._do_single(payload)
        time.sleep(0.1)
        return data

    def batch_search(self, queries):
        """批量 FAA search API 调用。"""
        with self._lock:
            self._ensure_ready()
            results = self._do_batch(queries)
        return results

    def search_with_pagination(self, payload, max_pages=100):
        """带分页的查询，返回聚合结果列表。"""
        with self._lock:
            self._ensure_ready()
            all_notams = []
            num = 30
            page = 0
            while num == 30 and page < max_pages:
                p = dict(payload)
                p['offset'] = str(page * 30)
                data = self._do_single(p)
                notams = data.get('notamList', [])
                num = len(notams)
                all_notams.extend(notams)
                page += 1
            return {'notamList': all_notams}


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
