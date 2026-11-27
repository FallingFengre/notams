#!/bin/bash
# =============================================
#  NOTAMS 航图态势台 - 功能引导菜单脚本
#  选择功能后输出推荐命令，不直接修改系统环境
# =============================================

print_menu() {
    echo ""
    echo "=============================================="
    echo "  NOTAMS 航图态势台 - 请选择功能"
    echo "=============================================="
    echo "  1) 安装精简依赖 & 浏览器内核"
    echo "  2) 测试 FAA 连通性"
    echo "  3) 直接运行应用 (源码 / uvx)"
    echo "  4) 跨平台桌面打包 (macOS .app/.dmg · Win .zip · Linux)"
    echo "  5) Docker 容器化部署 (多设备 Web 共享)"
    echo "  6) 运行离线单元测试"
    echo "  0) 退出"
    echo "=============================================="
}

while true; do
    print_menu
    read -r -p "请输入功能序号: " choice
    case "$choice" in
        1)
            echo ""
            echo ">>> 安装 Python 依赖 (已移除冗余 pandas/numpy，体积轻量):"
            echo "    pip install -r requirements.txt"
            echo ""
            echo ">>> 下载 Camoufox 无头浏览器内核 (任选其一):"
            echo "    方式 A (应用内免命令行): 直接启动应用，点击左上角状态栏「一键下载内核」"
            echo "    方式 B (命令行预拉取):   python3 -m camoufox fetch"
            ;;
        2)
            echo ""
            echo ">>> 测试 FAA 连通性:"
            echo "    python3 service/fetch/self_test.py"
            ;;
        3)
            echo ""
            echo ">>> 源码直接运行:"
            echo "    python3 main.py"
            echo ""
            echo ">>> 或通过 uv / pipx 运行:"
            echo "    uvx --from . notams"
            echo ""
            echo ">>> 说明: 默认浏览器模式访问 http://127.0.0.1:5000 ；"
            echo "    设置 config.ini 中 browser_mode=false 可启用 pywebview 独立桌面窗口。"
            ;;
        4)
            echo ""
            echo ">>> 一键构建当前平台桌面发行包 (--onedir 快速冷启动):"
            echo "    pip install pyinstaller"
            echo "    python3 scripts/build_desktop.py --clean"
            echo ""
            echo ">>> 平台产物说明:"
            echo "    - macOS:   dist/NOTAMS.app 与 dist/NOTAMS-macOS-<arch>.dmg"
            echo "    - Windows: dist/notamChecker/ 与 dist/NOTAMS-Windows-<arch>-portable.zip"
            echo "    - Linux:   dist/notams/ 与 dist/NOTAMS-Linux-<arch>-portable.tar.gz (默认 browser_mode=true)"
            ;;
        5)
            echo ""
            echo ">>> Docker Compose 一键启动 (预置 Camoufox 内核，监听 0.0.0.0:5000):"
            echo "    docker compose up -d --build"
            echo ""
            echo ">>> 局域网/本机浏览器访问:"
            echo "    http://127.0.0.1:5000"
            ;;
        6)
            echo ""
            echo ">>> 运行离线单元测试:"
            echo "    python3 -m unittest discover -s tests -v"
            ;;
        0)
            echo "退出。"
            exit 0
            ;;
        *)
            echo "无效输入，请重新选择。"
            ;;
    esac
    echo ""
    read -r -p "按回车键继续..."
done
