# NOTAMS Rust 核心服务重写：同条件实测与验证报告

本文档记录 `xin700/rust-service-rewrite` 分支上 Python 基线与 Rust 核心服务（及原生 macOS WKWebView 轻量包）在**同一硬件、同一数据集、同一离线回放条件**下的实测对比与验证结果。

## 1. 测试环境与版本

| 项目 | 记录 |
| --- | --- |
| 测量时间 (UTC) | `2026-12-01` |
| 硬件与系统 | Apple M2 Pro, 16 GB RAM, `macOS-26.2-arm64` (Darwin 25.2.0) |
| Python 基线 | Python 3.11.7 (`/opt/anaconda3/bin/python3`), Flask + Shapely + requests + BeautifulSoup, 基线 `194875de` / 文档提交 `5c32caed` |
| Rust 产物 | `rustc 1.100.1` (`aarch64-apple-darwin`), `release` (`opt-level=3`, `lto=true`, `strip=true`), `dist/NOTAMS-Rust.app` |
| 冻结样例集 | `tests/fixtures/rust_rewrite_golden.json`（15 组手动/区域几何成功与拒绝样例 + `browser_boundary_rules` + DAIP + MSI v1/v2/v3 缓存 + 聚类去重） |

## 2. 实测性能对比（同机同数据）

| 指标 | Python 基线 (源码) | Rust 轻量包 (`NOTAMS-Rust.app`) | 对比变化 |
| --- | --- | --- | --- |
| macOS 安装包体积 | 历史参考 DMG 约 20–35 MB（本次未重打 PyInstaller，待 CI 对照） | **DMG `4.22 MB`** / `.app` **`7.63 MB`**（含 `.icns` 多分辨率图标、`muda` 原生菜单与 `arboard` 图片剪贴板；无 Python / PyInstaller） | 摆脱 Python/PyInstaller 运行时 |
| Windows x64 安装包体积 | 历史参考 PyInstaller 安装包 | **Inno Setup `4.72 MB`** / 便携 ZIP **`3.55 MB`**（无黑框控制台、嵌入 `icon.ico` PE 图标、WebView2 + 原生保存/剪贴板） | 摆脱 Python/PyInstaller 运行时 |
| 冷启动到 `/api/runtime_status` 200（n=10） | p50 **`610.62 ms`**（min 533.67 / max 666.67） | p50 **`27.16 ms`**（min 21.59 / max 704.63 含首轮 OS 缓存冷态） | **p50 快 22.5×** |
| 冷启动到 `/` HTML 返回（n=10） | p50 **`614.66 ms`**（min 537.92 / max 670.86） | p50 **`33.06 ms`**（min 22.85 / max 710.04） | **p50 快 18.6×** |
| 服务空闲内存 RSS（浏览器模式, n=10） | 中位数 **`153.66 MB`**（max 154.58 MB） | 中位数 **`11.06 MB`**（max 11.12 MB） | **降低 92.8%（13.9× 更省）** |
| 本地解析压测后服务 RSS | `103.86 MB` | `36.12 MB` | **降低 65.2%** |
| 原生窗口模式进程 RSS（含 WKWebView） | 待同机 PyInstaller + pywebview 对照 | 主进程 `105.73 MB`（30.0 ms 就绪，已实测启动） | 原生 WKWebView，免捆绑 Chromium |
| `POST /parse_areas` HTTP Keep-Alive（n=360） | p50 **`9.39 ms`** / p95 `13.09 ms` / p99 `20.11 ms` | p50 **`0.173 ms`** / p95 `0.388 ms` / p99 `2.19 ms` | **p50 快 54.2×** |
| `POST /api/parse_manual` HTTP Keep-Alive（n=360） | p50 **`10.25 ms`** / p95 `14.40 ms` / p99 `19.35 ms` | p50 **`0.212 ms`** / p95 `0.439 ms` / p99 `2.39 ms` | **p50 快 48.4×** |
| 短连接 HTTP（每请求新建 TCP, n=180） | `/parse_areas` p50 `6.75 ms`；`/api/parse_manual` p50 `7.68 ms` | `/parse_areas` p50 `6.42 ms`；`/api/parse_manual` p50 `6.57 ms` | 受客户端短连接建连/延迟 ACK 主导，Rust 尾延迟更稳 |
| 错误数 (`api_errors`) | `0` | `0` | 全部正确样例通过 |

> 原始 JSON 数据见 `benchmarks/baseline_python.json` 与 `benchmarks/baseline_rust.json`。

### 在线实时源并排校验（同网络条件）

在同一网络下对 DAIP（全球 54 个 FIR，内置 `dod-root-ca-6.pem` 严格 TLS 校验证书）+ MSA 执行 `/fetch?force=1`：

- **Rust**：`10.72 s`（网络主导），返回 `NUM=3`, `CLUSTERS=3`, `SOURCES={'DAIP': 3}`，`ERRORS={'MSA': '中国海事局目录请求失败 (HTTP 403)'}`
- **Python**：`6.13 s`（网络主导），返回 `NUM=3`, `CLUSTERS=3`, `SOURCES={'DAIP': 3}`，`ERRORS={'MSA': '中国海事局目录请求失败 (HTTP 403)'}`
- **落区 `CODE` 集合**：**100% 一致 (`True`)**，且两端在 MSA 返回 403 时均遵循「含错误不写 MSA 缓存、DAIP 命中缓存」规则。

## 3. 功能与回归验证矩阵

| 验证项 | 状态 | 证据 / 说明 |
| --- | --- | --- |
| Python 既有离线单测（34 项） | **已通过** | `python3 -m unittest discover -s tests -v`（34/34 OK） |
| Rust 单元与冻结契约对照测试（10 项，覆盖 15 组手动/边界样例、`browser_boundary_rules`、DAIP、MSI v1/v2/v3 旧缓存与 `IN`/`WITHIN`、聚簇去重、高度、路径、HTTP 路由） | **已通过** | `cd rust && cargo test`（10/10 OK，含 `--no-default-features` 零警告通过） |
| Playwright 浏览器端到端回归（针对 Rust `release` 二进制，在线 + 断网离线回退模式） | **已通过** | `python3 -m pytest tests/browser/test_rust_e2e.py -v`（2/2 PASSED，无 `pageerror`；覆盖双区域渲染、不完整边界/无效圆弧拒绝、多边形/扇形绘制、离线 3D 地球切换、手动 WGS84 测距、无自动航迹） |
| macOS arm64 Rust `.app` / `.dmg` 构建、签名、架构与只读挂载冒烟 | **已通过** | `python3 scripts/build_rust_desktop.py` + `hdiutil verify` + `codesign --verify --deep --strict` + `lipo -verify_arch arm64` + `python3 scripts/smoke_desktop.py` |
| macOS 真实系统 WKWebView 原生独立窗口启动 | **已通过** | `NOTAMS_BROWSER_MODE=false` 下 30.0 ms 服务就绪并拉起原生窗口，无崩溃 |
| Windows x64 WebView2 原生窗口与 Inno Setup 安装包实测 | **待 CI / Windows 实机验证** | 已提供 `scripts/notams-rust-windows.iss` 与 `.github/workflows/rust-desktop.yml`（`windows-2025` runner 构建、安装、`smoke_desktop.py`、卸载） |
| Linux 原生 WebKitGTK 窗口 | **待测（默认浏览器模式）** | `scripts/build_rust_desktop.py` 在 Linux 默认 `--headless` 并写 `browser_mode=true` |

## 4. 复现命令

```bash
# 1. 运行 Python 离线回归
python3 -m unittest discover -s tests -v

# 2. 运行 Rust 单元测试与冻结契约对照测试
(cd rust && cargo check --no-default-features && cargo test)

# 3. 打包 macOS Rust 轻量桌面包（无 Python / PyInstaller）
python3 scripts/build_rust_desktop.py

# 4. 针对 Rust 二进制运行上游桌面冒烟与 Playwright 浏览器端到端回归
python3 scripts/smoke_desktop.py dist/NOTAMS-Rust.app/Contents/MacOS/notams
python3 -m pytest tests/browser/test_rust_e2e.py -v

# 5. 复现冷启动、内存与 HTTP 基准
python3 benchmarks/freeze_and_bench.py --bench-python --cold-runs 10 --api-iters 180 --out benchmarks/baseline_python.json
python3 benchmarks/freeze_and_bench.py --bench-binary dist/NOTAMS-Rust.app/Contents/MacOS/notams --label rust-macos-arm64-app --cold-runs 10 --api-iters 180 --out benchmarks/baseline_rust.json
```
