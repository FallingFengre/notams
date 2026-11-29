# 安装、轻量多端打包与使用文档

本文档说明 `notams`（航行通告与海事航警落区解析 & 高密度航图态势台）的源码运行、轻量跨平台桌面打包、Docker 容器化部署、数据目录规范及离线验证方法。

---

## 1. 环境与架构亮点

- **操作系统**：Windows 10/11、macOS（Apple Silicon / Intel）或 Linux（x86_64 / arm64）
- **Python 版本**：Python 3.10 及以上（建议 3.10 ~ 3.12）
- **纯 HTTP 轻量双源引擎（零无头浏览器依赖）**：
  - 实时态势默认通过内置 DoD Root CA 6 证书以标准 HTTPS 直连 **`DAIP` 全球重点飞行情报区** + **`中国海事局 MSA` 近海火箭残骸航行警告**，启动即用，无需下载 300MB 无头浏览器内核。
  - 几何引擎原生支持 **多边形（`polygon`）、圆形禁航区（`circle`）、扇形（`sector`）、圆弧边界（`arcPath`）** 以及跨 180° 日界线连续展开。
  - 若需按历史日期回溯已过期的 FAA 归档记录，可在源码环境按需安装可选扩展 `pip install ".[archive]"`。

---

## 2. 安装与启动方式

### 方式一：源码轻量运行（推荐）

```bash
python3 -m venv .venv
source .venv/bin/activate   # Windows PowerShell: .venv\Scripts\Activate.ps1
pip install -r requirements.txt
python3 main.py
```

> **可选启用历史归档检索扩展**：
> ```bash
> pip install ".[archive]"
> python3 -m camoufox fetch
> ```

### 方式二：`uvx` / `pipx` 命令行直接启动

```bash
uvx --from . notams
# 或全局安装
pipx install .
notams
```

### 方式三：跨平台轻量桌面打包（macOS / Windows / Linux）

默认构建剥离了庞大的 `playwright` / `camoufox` 驱动，macOS `.dmg` 体积仅约 `20~35 MB`，内置 `dod-root-ca-6.pem` 证书开箱直连 `DAIP + MSA`：

```bash
pip install -r requirements.txt pyinstaller
python3 scripts/build_desktop.py --clean
# 如需构建包含 Playwright/Camoufox 归档驱动的完整包，可附加 --with-camoufox
```

各平台自动生成的发行产物位于 `dist/`：
- **macOS**：`dist/NOTAMS.app` 与 `dist/NOTAMS-macOS-<arch>.dmg`
- **Windows**：`dist/notamChecker/` 与 `dist/NOTAMS-Windows-<arch>-portable.zip`
- **Linux**：`dist/notams/` 与 `dist/NOTAMS-Linux-<arch>-portable.tar.gz`

在 Windows x64 构建当前用户安装包，使用 PowerShell、64 位 Python 和 Inno Setup 6：

```powershell
python -m pip install -r scripts/requirements-build.txt
.\scripts\install_inno.ps1 "$env:TEMP\notams-inno"
$env:NOTAMS_ISCC = "$env:TEMP\notams-inno\ISCC.exe"
python scripts/build_desktop.py --installer
```

运行 `dist/NOTAMS-Windows-x64-setup.exe` 安装并从开始菜单打开 NOTAMS。原生窗口需要 Microsoft Edge WebView2 Runtime。安装版默认在 `%APPDATA%\notams` 保存配置与缓存。便携 ZIP 继续使用可执行文件旁的配置。

推送到 `dev` 后，GitHub Actions 先运行离线回归，再在 Windows 和 macOS 上构建、安装或挂载并启动程序。可在该提交的 **Dev desktop builds** 运行页下载带提交 SHA 的安装包与 DMG。正式版本沿用仓库已有的 tag 和 GitHub Releases。

### 方式四：Docker / NAS 轻量容器部署

```bash
docker compose up -d --build
```

启动后局域网浏览器访问 `http://<宿主机IP>:5000` 即可使用航图态势台。

---

## 3. 配置与跨平台数据目录规则（`service/paths.py`）

程序严格分离**只读打包资源**（`web/`、`icon.ico`、`service/fetch/dod-root-ca-6.pem`）与**用户可写数据**（`config.ini`、缓存文件）：

1. **显式环境变量**：`NOTAMS_DATA_DIR=/path/to/dir`
2. **便携模式（Portable）**：非受限目录且存在可写 `config.ini` 时就地读写（旧版默认 32 FIR 配置自动平滑升级至最新全球 FIR 集合，自定义 FIR 列表原样保留）
3. **系统标准用户目录（只读挂载 `.dmg` / `/Applications` 自动回退，零 `PermissionError`）**：
   - **macOS**：`~/Library/Application Support/notams`
   - **Windows**：`%APPDATA%\notams`
   - **Linux**：`$XDG_CONFIG_HOME/notams`（默认 `~/.config/notams`）

---

## 4. 航图态势台核心功能与快捷键

- **左上角「态势顶栏胶囊」**：`LIVE / SYNCING / CACHE` 状态指示、实时 `UTC (Z)` 与 `UTC+8` 双时钟、窗口与落区统计、一键强制刷新（`R`）。
- **左下角「悬浮指令坞」**：
  - **底图三态秒切（`1` / `2` / `3`）**：`暗夜航图` / `浅色矢量` / `高清卫星`
  - **态势图层与测距（`M`）**：发射场/回收场地标开关、**WGS84 测地线多点测距与方位角量算（`km` / `NM` / `AZ °`，支持吸附发射场与落区顶点，右键或 `Esc` 结束）**、实时光标经纬度读数器
  - **高清导图（`x1~x4` 超采样）**、**终端日志（`L`）** 与 **帮助浮层（`?`）**
- **右侧「三合一情报工作台」（`[` 折叠/展开）**：
  - **`实时态势`**：搜索（`/`）、`全部 / 生效·待发 / 航空 NOTAM / 海事 MSA` 胶囊筛选、时间轴条、窗口聚类卡片
  - **`历史归档`**：轻量包优雅提示源码归档扩展安装方式；源码归档环境支持按日期与 FIR 回溯
  - **`手动绘区`**：内置单落区、跨区双落区、**圆形禁航区** 3 个一键示例胶囊，支持多边形/圆形/扇形/圆弧及跨 180° 日界线连续渲染

---

## 5. 离线单元测试验证

```bash
python3 -m unittest discover -s tests -v
```
