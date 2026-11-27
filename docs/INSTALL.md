# 安装、多端打包与使用文档

本文档说明 `notams`（航行通告与海事航警落区解析 & 高密度航图态势台）的源码部署、跨平台桌面打包、Docker 容器化共享运行、数据目录规范及离线验证方法。

---

## 1. 环境要求

- **操作系统**：Windows 10/11、macOS（Apple Silicon / Intel）或 Linux（x86_64 / arm64）
- **Python 版本**：Python 3.10 及以上（建议 3.10 ~ 3.12；已移除冗余 `pandas` 依赖，安装包体积大幅缩减）
- **网络环境**：实时抓取在线 FAA NOTAM、中国海事局 MSA 航行警告或加载高德瓦片时需联网；**无内核或完全离线模式下，「手动绘区」与本地已有缓存查看始终 100% 可用**。

---

## 2. 安装与启动方式

### 方式一：源码直接运行（跨平台通用）

1. **克隆仓库并进入目录**
   ```bash
   git clone https://git.hust.edu.cn/U202311386/notams.git
   # 或 GitHub 镜像: git clone https://github.com/FallingFengre/notams.git
   cd notams
   ```

2. **创建虚拟环境并安装精简依赖**
   ```bash
   python3 -m venv .venv
   source .venv/bin/activate   # Windows PowerShell: .venv\Scripts\Activate.ps1
   pip install -r requirements.txt
   ```

3. **启动应用（支持免命令行一键安装浏览器内核）**
   ```bash
   python3 main.py
   ```
   > **免命令行内核初始化**：若本机尚未下载 Camoufox 无头浏览器内核，界面左上角态势胶囊会显示 `NEED KERNEL` 与 **「一键下载内核」** 按钮，点击即可在后台自动下载并实时回显日志，也可提前执行 `python3 -m camoufox fetch`。

### 方式二：`uvx` / `pipx` 命令行直接启动

仓库内置标准 PEP 621 `pyproject.toml` 与 `notams` 命令入口：

```bash
# 使用 uvx 零全局污染运行
uvx --from . notams

# 或使用 pipx 安装为全局命令
pipx install .
notams
```

### 方式三：跨平台桌面独立打包（macOS / Windows / Linux）

项目提供 `notams.spec`（`--onedir` 目录模式，冷启动快、杀软误报低）与统一构建脚本 `scripts/build_desktop.py`：

```bash
pip install pyinstaller
python3 scripts/build_desktop.py --clean
```

各平台自动生成的发行产物位于 `dist/`：
- **macOS**：生成 `dist/NOTAMS.app` 标准应用包，并自动调用系统 `hdiutil` 压制 `dist/NOTAMS-macOS-<arch>.dmg` 镜像。
- **Windows**：生成 `dist/notamChecker/` 便携目录与 `dist/NOTAMS-Windows-<arch>-portable.zip`。
- **Linux**：生成 `dist/notams/` 与 `dist/NOTAMS-Linux-<arch>-portable.tar.gz`，自动写入 `browser_mode = true` 以规避不同发行版 `webkit2gtk` ABI 差异。

### 方式四：Docker / NAS 容器化部署（多设备浏览器零安装共享）

仓库提供开箱即用的 `Dockerfile` 与 `compose.yaml`（镜像构建阶段已预拉取 Camoufox 内核，默认监听 `0.0.0.0:5000`）：

```bash
docker compose up -d --build
```

启动后，局域网内任意 Windows / Mac / Linux / 平板 / 手机浏览器访问 `http://<宿主机IP>:5000` 即可共享使用航图态势台，配置与缓存持久化在 `notams_data` 数据卷（`/data`）。

---

## 3. 配置与跨平台数据目录规则（`service/paths.py`）

程序自动区分**只读静态资源**（`web/`、`icon.ico`）与**用户可写数据**（`config.ini`、`notam_results.json`），按以下优先级解析可写目录：

1. **显式环境变量**：若设置 `NOTAMS_DATA_DIR=/path/to/dir`，强制使用该目录。
2. **便携模式（Portable）**：在非受限目录（非 `/Applications/*.app`、`Program Files`、`/opt`、`AppImage`）下，若项目根目录或可执行文件旁存在可写的 `config.ini`，直接就地读写。
3. **系统标准用户目录（只读安装位置自动回退，杜绝 `PermissionError`）**：
   - **macOS**：`~/Library/Application Support/notams`
   - **Windows**：`%APPDATA%\notams`
   - **Linux**：`$XDG_CONFIG_HOME/notams`（默认 `~/.config/notams`）

此外支持环境变量覆盖服务监听参数：`NOTAMS_HOST`、`NOTAMS_PORT`、`NOTAMS_BROWSER_MODE`、`NOTAMS_NO_OPEN_BROWSER`。

---

## 4. 航图态势台核心功能与快捷键

- **左上角「态势顶栏胶囊」**：实时双时钟对照（`UTC (Z)` 与 `UTC+8 北京时间`）、活跃发射窗口与落区统计、采集阶段内联滚动日志、免命令行内核下载与一键刷新（`R`）。
- **左下角「悬浮指令坞」**：
  - **底图三态秒切（快捷键 `1` / `2` / `3`）**：`暗夜航图`（深空蓝战术滤镜，默认）/ `浅色矢量` / `高清卫星`，落区高对比度色板随底图自动适配。
  - **态势辅助开关**：发射场/回收场矢量地标开关、同窗口多落区**大圆航迹引导虚线（Trajectory Guide）**、实时光标 `DMS + 十进制度` 经纬度读数器。
  - **高清导图 Popover**：支持当前视野 / 全部可见落区（含实时、历史归档与手动绘区）/ 框选区域及 `x1~x4` 超采样导出。
  - **终端日志抽屉（`L`）** 与 **快捷键帮助浮层（`?`）**。
- **右侧「可折叠三合一情报工作台」（快捷键 `[` 折叠释放 100% 画布，窄屏自适应底部抽屉）**：
  - **`实时态势`**：关键词/FIR 搜索（`/` 聚焦）、来源/生效状态胶囊筛选、近期窗口时间轴条（Mini Timeline Strip）、发射任务窗口组卡片（方位提示、跳秒倒计时、球面面积 `km²` 与包络尺度 `km`）。
  - **`历史归档`**：内嵌快捷日期胶囊（昨天 / 3天前 / 7天前）、日历与 FIR 边界预览。
  - **`手动绘区`**：内置单落区与跨区多落区 2 个一键示例胶囊，后端 `NotamParser` + 前端多格式双保险解析（支持跨 180° 日界线与自交多边形修复），地图弹窗支持一键复制 `原始报文` / `标准坐标串` / `GeoJSON`。

---

## 5. 离线单元测试验证

无需联网即可运行全量单元测试（覆盖 `NotamParser`、几何重叠、跨平台路径解析、`POST /api/parse_manual` 及无 `pandas` 排序去重逻辑）：

```bash
python3 -m unittest discover -s tests -v
```
