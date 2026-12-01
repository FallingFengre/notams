# NOTAMS 开发与本分支目标

先阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 的项目规范、公开数据源与许可要求，运行/打包说明见 [docs/INSTALL.md](docs/INSTALL.md)。

本分支 `xin700/rust-service-rewrite` 从已核对的 dev `194875deab44ea86dcb0bb6d6fde18d1731036d5` 开始，目标是用 Rust 重写 Python 核心服务，在核心功能无退化的前提下，以可复现数据证明更轻、更快。完整范围、实际模块/API、验收与实施顺序见 **[docs/RUST_REWRITE.md](docs/RUST_REWRITE.md)**；2026-12-01 的准备工作仅增加目标文档，尚未启动重写。

- 后续第一步是该文档第 7 节的 Python 基线量测、接口/正确样例冻结，再对齐 Rust 服务行为，最后接桌面/发行并复测；技术选型待验证，先不锁定框架或额外工具链。
- 保留现有 UI、2D/离线 3D、手动绘区、可选历史能力、导图/GeoJSON、手动测距、来源/时间和旧缓存/用户路径兼容；默认包目标为无 Python/PyInstaller 的 Rust 服务与系统 WebKit/WebView2 独立窗口，浏览器模式可配置。
- 按原文边界分区，各区时段不得混配；不完整边界明确拒绝，不推算补全。用户已去掉自动航迹和自动发射场推断，后续不得重新引入；固定地标与用户主动测距不属于自动推断。
- 核心入口为 `main.py`、`config.py`、`service/server.py`、`service/area_geometry.py`、`service/notam.py`、`service/fetch/`，前端在 `web/`。修改后使用现有离线/浏览器回归与固定样例验证，桌面壳另在真实系统 webview 验证；未测项标待测，不编造性能效果。
- 仅在本工作区/分支继续；保留本机主工作区、其他分支与配置供用户使用。发布、push 或创建 PR 另按用户当时的指令处理。
