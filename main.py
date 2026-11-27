import os
import signal
import socket
import sys
import threading
import time
import webbrowser

import config
from service.server import start_flask


def _should_skip_browser_open(host: str) -> bool:
    no_open = os.environ.get("NOTAMS_NO_OPEN_BROWSER", "").strip().lower()
    if no_open in ("1", "true", "yes", "on"):
        return True
    return host == "0.0.0.0" and os.path.exists("/.dockerenv")


def run_browser_mode(host: str, port: int) -> None:
    display_host = "127.0.0.1" if host == "0.0.0.0" else host
    url = f"http://{display_host}:{port}"
    stop_event = threading.Event()

    def _handle_sig(_signum, _frame):
        stop_event.set()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            signal.signal(sig, _handle_sig)
        except (ValueError, OSError):
            pass

    try:
        if not _should_skip_browser_open(config.HOST):
            webbrowser.open(url)
        print(f"服务已启动，请在浏览器中访问 {url} （监听 {config.HOST}:{config.PORT}）")
        print("按 Ctrl-C 可退出程序")
        while not stop_event.is_set():
            stop_event.wait(1.0)
    except KeyboardInterrupt:
        pass
    finally:
        print("收到退出信号，程序已停止")
        sys.exit(0)


def wait_for_server(host: str, port: int, timeout: float = 5.0) -> bool:
    probe_host = "127.0.0.1" if host == "0.0.0.0" else host
    start_time = time.time()
    while time.time() - start_time < timeout:
        try:
            sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            sock.settimeout(0.1)
            result = sock.connect_ex((probe_host, port))
            sock.close()
            if result == 0:
                return True
            time.sleep(0.05)
        except OSError:
            time.sleep(0.05)
    return False


def main() -> None:
    flask_thread = threading.Thread(target=start_flask, daemon=True)
    flask_thread.start()

    host, port = config.HOST, config.PORT
    webview_host, webview_port = config.WEBVIEW_HOST, config.WEBVIEW_PORT

    print("正在启动航图态势服务...")
    if wait_for_server(host, port):
        print("服务器已就绪，启动界面...")
    else:
        print("服务器启动等待超时，继续尝试打开界面...")
        time.sleep(0.5)

    if config.BROWSER_MODE:
        run_browser_mode(webview_host, webview_port)
    else:
        try:
            import webview

            webview.create_window(
                "NOTAMS 航图态势台",
                f"http://{webview_host}:{webview_port}/placeholder",
                width=1440,
                height=900,
                min_size=(960, 640),
            )
            webview.start()
        except ImportError:
            print("未检测到 pywebview，自动切换为系统浏览器模式...")
            run_browser_mode(webview_host, webview_port)
        except KeyboardInterrupt:
            pass
        finally:
            print("窗口已关闭，程序退出")
            sys.exit(0)


if __name__ == "__main__":
    main()
