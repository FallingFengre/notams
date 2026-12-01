# Rust 核心服务重写目标与接手入口

## 1. 本分支的任务与基线

用 Rust 重写当前 Python 核心服务，在保留现有正确行为和核心功能的前提下，使整个程序更轻、更快。优先保留现有 HTML/CSS/JavaScript UI，以可复现量测证明收益，再完成轻量桌面集成与发行。

**当前进展（2026-12-01）：** 已完成阶段 0（接口冻结与 Python 基线量测）、阶段 1（`rust/` 核心服务、解析器、DAIP+MSA 采集与旧缓存重解析对齐并通过契约/E2E 对照）、阶段 2（`tao` + `wry` 系统 WebView 独立窗口、`scripts/build_rust_desktop.py` 与 Windows Inno Setup/CI 流水线）及阶段 3 的 macOS arm64 同条件复测。详细基准与验证结果见 **[RUST_REWRITE_BENCHMARK.md](RUST_REWRITE_BENCHMARK.md)**；Windows x64 WebView2 实机与安装卸载由 CI `windows-2025` runner 验证。

| 项目 | 准备时记录（2026-12-01） |
| --- | --- |
| 仓库 | `FallingFengre/notams`；本机主工作区 `/Users/xin/Documents/notams` |
| 新工作区 | `/Users/xin/orca/workspaces/notams/rust-service-rewrite` |
| Orca 显示名 / 父级 | `NOTAMS · Rust 核心服务重写`；本机 NOTAMS 主工作区的子工作区 |
| 分支 | `xin700/rust-service-rewrite` |
| Git 基线 | `origin/dev`，完整提交 `194875deab44ea86dcb0bb6d6fde18d1731036d5` |
| 远端核对 | 本次执行 `git fetch origin dev` 后，`origin/dev` 与上述基线一致，没有更新提交 |

该 dev 是任务交接指定的双平台已实测版本；本次没有重新运行双平台实测，也没有新增性能实测结果。Orca 父子关系只表示工作区归属，Git 基线仍为 dev，与主工作区当前分支无关。后续不要覆盖主工作区、其他分支或共享配置；先阅读根目录 [AGENTS.md](../AGENTS.md)、[CONTRIBUTING.md](../CONTRIBUTING.md) 和 [INSTALL.md](INSTALL.md)。既有文档保留作者原文；其中旧架构/性能描述需结合本基线代码理解。

## 2. 范围与不可退回的约束

- **按公开报文原文边界显示。** 各 `AREA` / `ZONE` 是独立区域，不把不同区域的顶点连成大多边形，不用包围盒、凸包或推算形状替代原文边界。Q 行参考点不能充当正文缺失顶点；通告编号、引用编号和航路编号不能误当坐标。
- 完整保留原文有效顶点与精度；支持多边形、明确圆心/半径的圆、明确范围和方向的扇形与圆弧，以及跨 180° 日界线。对缺失顶点、无效/截断坐标、不完整命名区、无法完整解析的曲线应拒绝该不完整区域并提示，不能静默拼接或猜补。已有自交修复应按正确样例核对，不能借修复跨区连线。
- **每区的时间必须与该区边界绑定。** 区分全通告共同时间和区域专属时间，保留限定词、日期、时区、每日多段/跨日信息；不能把 A 区边界配 B 区时段，或把不同窗口拼成虚假的连续生效期。无依据的时段保持未知。窗口聚类仅用于列表/颜色展示，不证明区域属于同一次发射。
- 用户已移除**自动航迹生成和自动发射场推断**，后续不得重新引入其算法、字段消费或 UI。2D、3D、历史与导出均只描绘原文边界；3D 边界弧线不表示飞行航迹。现有固定发射场/回收场地标与用户主动手动测距可保留。
- 桌面目标默认独立窗口，并保留可配置的浏览器模式。实时获取失败时仍可使用已加载 UI 的手动绘区、测距、离线 3D 等本地能力，并明确来源、缓存/降级状态；不能把旧数据标成新数据。
- 延续 CONTRIBUTING 的公开数据源、禁止敏感目标推演及许可要求。重写不顺带重做 UI、增加新采集源或扩大推断能力。

## 3. 当前代码地图：先读这些入口

### 后端 HTTP、采集、解析与缓存

| 层次 | 实际模块与职责 | Rust 对齐重点 |
| --- | --- | --- |
| 启动/配置 | `main.py` 启动 Flask 线程，探测 `/api/runtime_status` 后打开界面；端口占用时在未强制 `NOTAMS_PORT` 的情况下换端口。`config.py` / `config.ini` 加载 FIR、服务地址、窗口模式与源开关 | 保留配置语义、监听/窗口地址关系、就绪探测、端口处理、关闭窗口退出与浏览器模式退出行为 |
| HTTP/聚合 | `service/server.py` 的 `start_flask`、`fetch`、`fetch_archive`、`parse_manual_notam`；包括静态资源、日志、跨源去重、排除区过滤、`classify_data` 时间聚类、高度提取、导图保存 | 先冻结现有前端使用的接口，再按正确样例逐层替换；不要把所有算法都视作同一个几何引擎 |
| 默认实时航空 | `service/fetch/daip.py` 的 `current_notams`：纯 HTTPS DAIP，按 FIR 分批查询、超时/重试、响应校验；使用内置 `dod-root-ca-6.pem` | 保留证书校验与资源路径、FIR 查询/过滤、来源和错误；不能关闭 TLS 校验来换兼容 |
| 默认实时海事 | `service/fetch/MSA_NAV_SEARCH.py` 的 `MSA_NAV_SEARCH`、`parse_msa_time`：requests/BeautifulSoup 读取公开列表和正文，按原文分区、时间转换并报告 HTTP 错误 | 保留公开原文、区域拆分、北京时间到 UTC 的转换、部分失败提示 |
| 共享航空解析 | `service/fetch/aviation_parser.py` 的相关性/无限高过滤、`parse_aviation_records`；`FNS_NOTAM_SEARCH.py` 的 `parse_current_notams` 供 DAIP 复用 | 同一报文按区域展开；保留 `_AREA<n>` 等标识、事务 ID 排序/去重、`TRANSID` 到聚合层 `PLATID` 的映射 |
| 几何/手动元数据 | `service/area_geometry.py` 的 `boundary_sections`、`parse_areas`、`browser_boundary_rules`；`service/notam.py` 的 `NotamParser`、坐标/高度解析和 Shapely 几何；`server.py` 还有独立的标准化、修复及重叠计算 | 对齐坐标顺序、单位、精度、分区规则及错误语义；航空自动过滤与允许有限高度的手动解析不可混用 |
| 可选历史/兼容源 | `FNS_NOTAM_ARCHIVE_SEARCH.py` + `faa_browser.py`：FAA 历史查询，懒加载 Playwright/Camoufox 会话及内核状态/初始化；`FNS_NOTAM_SEARCH.py`、`MSI_NAV_SEARCH.py`、`dinsQueryWeb.py` 仍在仓库 | 默认 `FETCH_DAIP=True`、`FETCH_MSA=True`，FNS/MSI/DINS 实时开关为 False；MSI 分区时段/旧缓存兼容仍需保留，不能误认为默认实时依赖浏览器内核 |
| 路径 | `service/paths.py`：只读 bundle/web/证书/图标与可写 config/cache 分离 | 兼容现有用户数据与安装方式，见下表 |

当前默认依赖是 Flask、requests、BeautifulSoup、Shapely、Pillow、pywebview（Windows 还有 pywin32）；见 `requirements.txt`、`pyproject.toml`。Python 解析/HTTP 服务、前端渲染和桌面壳是不同层，不能以仅替换启动器或把 Python 藏进子进程作为完成 Rust 重写。

| 缓存/路径现状 | 兼容要求 |
| --- | --- |
| DAIP 是按规范化 FIR 列表区分的进程内缓存；MSA 是 `server.py` 中的进程内 TTL 缓存；默认 TTL 600 秒，强制刷新绕过 | 缓存命中、正常刷新与强制刷新分开验证；重启不保证恢复这些内存缓存。不要把 `notam_results.json` 当作默认 DAIP 的磁盘缓存 |
| FNS 的 `notam_results.json` 存 `timestamp/results/stats`；新鲜且无失败时复用；缺失 Camoufox 时可回退旧缓存并置 `FROM_CACHE/KERNEL_MISSING` | 旧缓存从原文重新解析，保留来源/时间/过期含义；不能悄悄当成实时数据或要求用户先删除数据 |
| MSI 的 `msi_result.json` 含时间戳、列式 `data`，当前 `geometry_version=4` | 兼容无版本、v2、v3 缓存；重解析命名区域与各区时间，避免恢复已修复的合区/时段混配错误；使用已有三个 fixture |
| `NOTAMS_DATA_DIR` 优先，其次符合条件的可写便携目录/源码根目录，再到系统用户目录；用户目录不可用时，当前实现会回退到临时目录 | 保留显式覆盖和既有配置；旧默认 FIR 集合可平滑升级，自定义 FIR 不得被默认值覆盖 |
| 用户目录为 macOS `~/Library/Application Support/notams`、Windows `%APPDATA%\notams`、Linux `$XDG_CONFIG_HOME/notams`（缺省 `~/.config/notams`） | DMG、`.app`、`/Applications`、Program Files 等受限位置不写资源目录；Windows 安装版与便携版各按现有目录语义工作 |

### 前端、桌面窗口与发行

- 前端入口为 `web/templates/index.html`；`placeholder.html` 是窗口启动占位页。`scripts.js`、`sidebar.js`、`dataFetching.js` 负责共享地图/列表/聚合响应与状态；`notamPopup.js` 提供原文、坐标、GeoJSON 复制等详情。
- `notamsDrawer.js` 调用手动解析 API，并在服务不可用时用页面注入的 `manualBoundaryRules` 做本地回退；API 明确返回 400/422 时不能绕过拒绝。模板注入规则也是兼容面，不能只搬静态 HTML。当前客户端回退的时间/元数据提取少于服务端，不能将其当成全量解析替代方案。
- 2D 使用本地 Leaflet 和在线底图瓦片；`globeView.js` 用 WebGL/Canvas 与内置 `world-topo.json`、`earth-satellite.jpg` 实现离线 3D。离线 3D 不意味着离线获取航警或拥有离线 2D 瓦片库。
- `measureGeodesic.js` + 本地 GeographicLib 负责用户手动 WGS84 测距；`exportImage.js`、`customAreaSelect.js`、本地 `leaflet-image.js` 与 `geojson.js` 负责图片/几何导出。它们主要在前端运行。
- `main.py` 当前用 pywebview 默认独立窗口，`[SERVER] browser_mode` / `NOTAMS_BROWSER_MODE` 可切浏览器，`NOTAMS_NO_OPEN_BROWSER` 可抑制自动打开。导出桥接通过 `window.pywebview` 判断；更换壳时要一起适配，避免桌面保存能力失联。
- 当前 `scripts/build_desktop.py` + `notams.spec` 用 PyInstaller 打包 Python 与资源，默认排除 Playwright/Camoufox；可选 `--with-camoufox`。Windows Inno Setup 脚本为 `scripts/notams-windows.iss`；现有流水线 `.github/workflows/dev-desktop.yml` 覆盖 Windows x64 安装包、macOS arm64 DMG 和离线回归。Linux 便携包脚本目前写入浏览器模式；不能把它等同于已验证的 Linux 原生窗口。
- `Dockerfile` / `compose.yaml` 目前是 Python 浏览器服务部署，使用 `/data`；后续服务替换时保持配置/数据卷兼容。此分支准备阶段不变更现有发行路径。

## 4. 需要先冻结的 HTTP 与数据契约

以下是入口索引，完整请求/响应样例和错误矩阵是阶段 0 的交付物，不能把此表当作已完成冻结。

| 方法/路径 | 当前关键输入、输出及使用者 |
| --- | --- |
| `GET /`、`/placeholder`、`/statics/<path>`、`/scripts/<path>`、`/favicon.ico` | 现有页面/本地资源；`/` 注入 `browser_boundary_rules()` 结果供离线手动解析 |
| `GET /config` | `icao_codes`、`server.host/port` |
| `GET /api/runtime_status` | 启动就绪探测及 UI：`mode/platform/browser_mode`、bundle/data/config/cache/CA 路径及存在状态、`realtime_sources`、`archive_available/lightweight_bundle/camoufox`；当前 `archive_available` 仅代表包安装，内核就绪还看 `camoufox.ready` |
| `GET /fetch`、`/fetch?force=1` | 实时聚合；force 还接受 `true/yes`。并列数组 `CODE/COORDINATES/GEOMETRY/TIME/PLATID/ALTITUDE/RAWMESSAGE/SOURCE`，以及 `NUM/CLASSIFY/FROM_CACHE/KERNEL_MISSING`、按需 `ERRORS`；UI 区分 LIVE/CACHE/DEGRADED/OFFLINE |
| `POST /fetch_archive` | JSON `{date, region}`，`region="internal"` 或 FIR；成功返回同类列式数据/聚类；缺参数 400，归档扩展/内核缺失 503 并带 `kernel_missing/archive_unavailable_lightweight`，其他异常 500 |
| `POST /api/setup_browser` | JSON 可带 `force`；源码可选归档内核初始化，ready 为 200、进行中 202、unavailable 为 503；轻量包不能默认拉取内核 |
| `POST /parse_areas` | JSON `{text}`；返回 `areas` 和兼容别名 `GEOMETRY`；缺输入 400，不完整/无有效区域 422 |
| `POST /api/parse_manual` | JSON `{raw}` 或 `{text}`；返回 `success/parser/base_code/fir/time/schedule/altitude/source_type/count`、`GEOMETRY/COORDINATES/areas/items`；每项含 geometry、latlngs、顶点数、面积、跨日界线/修复标记等；无效输入 400，异常 500 |
| `GET /logs`、`POST /logs/clear` | 日志数组 `{timestamp, level, message}` 与清空；刷新进度/错误点和日志面板依赖它 |
| `POST /save_image` | JSON `{default_name, data_url}`；返回 `success/filePath`、取消消息或 `fallback_download`，缺图片 400，异常 500；当前 Windows 可用保存对话框/剪贴板，其他平台下载回退 |

冻结时尤其注意：数组索引必须对齐；`GEOMETRY` 可为空/缺失，旧响应仅 `COORDINATES` 时前端仍能绘制；区域 ID、`CLASSIFY` 和来源标签影响列表和颜色。服务几何 `points/center/latlngs` 为 `[lat, lon]`，`COORDINATES` 是兼容坐标串，GeoJSON 是 `[lon, lat]`；圆半径用米。保留原文和 UTC 时间表达、空值与未知语义，避免坐标轴颠倒或用显示字符串代替结构化几何。

`mode`、归档安装状态等 Python 特有字段将来可重新定义，但须列出兼容适配与前端同步变更，不能让 Rust 默认包伪报 Python/Camoufox 状态。服务端手动解析目前按通告提取共用 `time/schedule`；遇到区域专属复杂时段，要在冻结样例时显式核对并登记差异，按第 2 节正确性约束处理，不能因旧输出有误而复制时段混配。

## 5. 功能与验收映射

验收以基线的**正确样例**与原文为准。阶段 0 发现的既有缺陷单列，区分现有兼容行为和需修正行为；不得为追求输出逐字一致保留错误边界/时段，也不得借重写放宽拒绝条件。

| 能力 | Rust 替换后的最低验收 | 现有入口/证据 |
| --- | --- | --- |
| 现有 UI 与实时态势 | 顶栏、UTC/UTC+8、列表搜索/筛选、窗口分组颜色、显隐/聚焦、弹窗固定、原文与坐标复制、快捷键正常；默认源、强刷、空结果和部分失败有明确状态 | `dataFetching.js`、`sidebar.js`、`notamPopup.js`；`tests/test_map_interactions.py`、`tests/browser/test_window_boundaries.py` |
| 原文边界与区域时间 | 航空当前/历史、MSA/MSI、手动 API/离线回退对相同区域给出一致几何；分区不合并、所有有效顶点保留；不同区域时段不互借，IN/WITHIN、DAILY、跨日/年和限定词有正确样例；不出现自动航迹/发射场推断 | `tests/test_area_geometry.py`，尤其 `test_routes_share_geometry_across_fetch_archive_parse_manual_and_parse_areas`、`test_msi_times_stay_with_their_published_boundaries`；浏览器边界/无轨迹断言 |
| 2D / 离线 3D | 视图切换、地标、落区交互/定位、跨日界线连续显示和世界副本定位正常；断外网仍能从本地资源显示 3D 和已提供的区域；不把在线瓦片缺失视为已具备离线 2D 底图 | `globeView.js`、`worldLayers.js`、本地 globe/Leaflet 资源；浏览器跨日界线与 2D/3D 导出回归 |
| 手动绘区 | 原始 NOTAM、海警、多格式坐标、多区/圆/扇形/圆弧均可输入；服务正常与接口不可用时均验边界；不完整区域明确报错且不新增错误图层；元数据回退范围如实显示 | `notamsDrawer.js`、`/api/parse_manual`、`/parse_areas`；`tests/test_core.py`、`tests/test_area_geometry.py`、浏览器 `test_manual_partition_inputs` 等 |
| 历史归档 | 保留日期/FIR 与 internal 查询入口、原文/几何/时间/来源、列表及导出；默认轻量包清晰提示不可用，安装归档包但无内核、初始化中、可用及上游失败分别处理 | 当前需源码可选 `.[archive]` 或含归档驱动的重型构建，并均需可用 Camoufox 内核及上游连通；`archiveSearch.js`、`FNS_NOTAM_ARCHIVE_SEARCH.py`、`faa_browser.py`。Rust 的可选实现/外接适配方式待验证，不能默默删功能或把 Python 塞回默认包 |
| 导图 / GeoJSON | 当前/全区域/自选范围，x1–x4，PNG/JPEG，2D/3D，实时+历史+手动的可见区域保持；保存/取消/错误/下载回退正常；GeoJSON 闭环、轴顺序、Polygon/MultiPolygon 及日界线裁切正确，不引入区域间连接线 | `exportImage.js`、`customAreaSelect.js`、`geojson.js`、`scripts.js`；浏览器导图瓦片对齐/日界线/凹多边形回归 |
| 手动测距 | WGS84 多点距离/方位角、km/NM、吸附、撤销/续量、端点拖动和触屏操作保留；只能由用户操作产生 | `measureGeodesic.js`、本地 GeographicLib；`tests/test_map_interactions.py` |
| 来源、时间、旧缓存 | 原文、来源标签、时间段、未知时间、缓存标志/错误不丢失；FNS 旧缓存回退与 MSI 无版本/v2/v3 重解析不恢复合区或错配时间 | `tests/fixtures/msi-area-times-*.json`、`tests/test_area_geometry.py`、`tests/test_core.py`、浏览器旧响应/缓存回归 |
| 用户路径/桌面/发行 | 安装路径只读也能启动；原配置、自定义 FIR 与缓存可用；窗口默认独立、浏览器模式可配，端口冲突/关闭退出/保存桥接可用；Windows x64 与 macOS arm64 先与现行包对照 | `service/paths.py`、`config.py`、`main.py`；`tests/test_core.py` 路径/配置用例、`scripts/smoke_desktop.py` 和现有 desktop workflow |

## 6. 目标发行形态与待验证技术方案

目标默认发行包是 **Rust 核心服务 + 现有 web 资源 + 轻量独立窗口**，不携带或依赖 Python/PyInstaller 运行时，也不默认打包/下载 Playwright、Camoufox 或额外浏览器内核。历史归档如暂需 Python 外接适配，应作为显式可选组件单独说明、单独量测，不可让默认实时、手动解析或启动依赖它。

窗口方向是复用系统 WebKit（macOS）/ WebView2（Windows）；Linux 的系统 WebKitGTK 依赖和浏览器回退需另行验证。缺失系统运行时、版本差异、离线安装、原生保存/下载/剪贴板、WebGL 及关闭后的服务生命周期都需要真实发行包验证。默认不捆绑整套 Chromium；系统运行时的安装成本不能藏在包体积指标外。

**这不是已定架构。** 先用最小实验比较本地 HTTP 服务配系统 webview 与浏览器入口；具体 HTTP/异步、TLS/证书、HTML/文本解析、几何库和窗口封装在行为对齐与量测后再定。Tauri、wry 等若参与评估也只是候选，不预先锁定框架、插件、Node 前端构建链或额外 GIS 原生工具链。记录候选的依赖/许可、包体积、平台可用性与维护代价，再作选择；优先复用现有资源和既有系统打包能力。

## 7. 分阶段实施与第一步

1. **阶段 0：量测 Python 基线，冻结接口与正确样例。** 从上面的入口整理请求/响应、状态码、模板规则与错误矩阵；固定原文、源响应、FIR、参考时刻/时区、旧缓存及预期每区几何/时段。先复用既有测试/fixture，逐项核对第 5 节并标记未覆盖与既有缺陷；记录 Windows/macOS 现行包的环境、构建 SHA 和性能。产出可回放样例、契约清单、基线量测记录；完成后再选最小技术方案。
2. **阶段 1：Rust 服务逐层对齐。** 先对齐离线解析/几何/时间/数据结构与错误，再接静态页面和 HTTP 兼容接口，随后接 DAIP/MSA、缓存/路径、聚合/去重/分类。用同一固定输入并排比较 Python 与 Rust；网络问题和本地解析差异分开定位。历史/兼容源的可选边界显式记录，不让核心链路依赖旧 Python。
3. **阶段 2：桌面和默认轻量包。** 服务正确后接系统窗口、就绪/退出、原生保存/下载桥接与浏览器模式；先覆盖 Windows x64、macOS arm64 的安装/DMG/便携与用户路径，复用第 5 节验收，再评估其他平台。不以窗口能打开代替核心功能验收。
4. **阶段 3：同条件复测与交付。** 依第 8 节比较包体积、启动、内存、解析/API 与刷新性能，定位瓶颈并复测；提交原始数据、复现步骤、功能对照及已知限制后，才判断是否达标。实现阶段如需调整测试/打包/CI，应服务于上述验证；本次准备提交不搭建它们。

**xin 接手可立即开始的第一项任务：** 在此分支为阶段 0 整理一份「基线量测与接口样例记录」，先以 `tests/test_area_geometry.py` 的共享路由用例、MSI 三个旧缓存 fixture，以及浏览器双区域样例为最小回放集，列出 `/fetch`、`/fetch_archive`、两个手动解析接口的成功/拒绝/降级响应。固定一个参考时刻，将每区坐标、所属时段、来源和预期拒绝理由逐项核对；记录现行 Python 安装包的量测环境与下表待测项。该任务无需先建 Cargo 工程或选择桌面框架。

必要验证沿用已有入口：在准备好的 Python 环境运行 `python3 -m unittest discover -s tests -v` 核心离线回归；已有 pytest + Playwright Chromium 环境运行 `python3 -m pytest -q` 覆盖浏览器交互/导出。Rust 实现后用冻结输入做契约对比，并在系统 WebKit/WebView2 上实测；Chromium 测试不能代替原生窗口测试。`scripts/smoke_desktop.py` 当前验证打包服务/资源/手动接口并强制浏览器模式，不证明真实窗口、保存对话框或性能已通过。未执行或缺依赖的验证标待测，不据此声称通过。

## 8. 性能量测、历史参考与完成标准

**当前 Python 基线数值与 Rust 数值均待测。** 以下改善方向都是目标，不是已经获得的效果或加速保证；阶段 0 取得基线与测量波动后，再制定可检验的数值门槛。

| 指标 | 同条件比较方法 | 目标 / 当前记录 |
| --- | --- | --- |
| 安装包体积 | 分平台记录安装包/DMG/便携压缩包字节数与安装后占用；同功能资源与构建类型；可选归档、额外系统运行时下载量另列 | 默认包更小、无 Python/PyInstaller；Python/Rust 均待测 |
| 冷启动到可交互 | 从启动安装后的可执行文件，到窗口/页面可操作且能手动绘区或测距；另记服务就绪、首屏及首批实时数据完成，避免将 `/api/runtime_status` 200 等同于可交互 | 冷启动更快；两端均待测 |
| 空闲/刷新峰值内存 | 统一稳定等待时长、数据集、2D/3D 状态与刷新次数/采样间隔；记录服务进程和整个桌面进程树（含 webview）的空闲与峰值，浏览器模式另表；注明 RSS/私有工作集等 OS 口径 | 整体内存更低；两端均待测 |
| 本地解析耗时 / API 响应分位 | 固定原文/源响应及旧缓存，断外网回放，分小/多区/曲线/日界线样例批量测解析与本地接口；记录样本数、p50/p95/p99 与错误数，不把错误/丢区当提速 | 保持正确性的同时降低本地耗时；两端均待测 |
| 刷新耗时 | 同 FIR/源/数据量/网络条件，分别测冷缓存、缓存命中、强制刷新、部分源失败；从请求到数据返回及 UI 绘制完成分别计时 | 刷新更快且不阻塞本地操作；两端均待测 |

每次记录 OS/CPU/内存/架构、电源状态、软件/系统 webview 版本、构建配置、Python/Rust SHA、数据/缓存标识、网络/代理条件、原始采样和复现命令。冷启动注明 OS 文件缓存处理，不能拿 Rust 热启动与 Python 冷启动比较。建议启动至少 10 次，接口/解析每类至少 100 次并给出样本数和波动；样本不足的 p99 明确标注参考意义有限。

将 DNS/TLS、连接/等待/下载、重试等**网络时间**与解码/解析/几何/聚合/序列化、前端绘制等**本地开销**分段记录；固定响应离线回放用于比较本地性能，在线轮次交替重复用于观察端到端体验。上游返回内容变动时不能把不同数据的总耗时当作 Rust 加速证据；并发请求应记录各段/关键路径，不能机械相加成总耗时。

保留但不作为本次基准的历史参考（来源均为上述基线中的仓库记录）：

- [CHANGELOG.md](../CHANGELOG.md)「2026-04 ~ 2026-08 主干演进」记载旧 Camoufox 方案完整抓取 `27.2s → 21.4s`、全文批查询 `18.6s → 6.0s`，关联 `7350dc6`；[ISSUES_SUMMARY.md](ISSUES_SUMMARY.md) 也记录该时期的完整抓取耗时。这是旧 FNS/无头浏览器方案的历史结果，缺少本次同硬件/同数据条件，不代表默认 DAIP+MSA，更不是 Rust 收益。
- [INSTALL.md](INSTALL.md) 与 `notams.spec` 在本次准备时保留「macOS DMG 约 20–35 MB」的旧描述，文中未给出完整测量环境/产物 SHA，**本次未复测**；它是历史参考，不是当前包的保证大小。归档内核「约 300 MB」也是既有说明，不替代实际安装成本量测。

完成必须同时满足：第 5 节核心功能无退化、现行正确样例/回归与冻结契约兼容、错误和可选能力边界说明清楚；默认发行包不带 Python/PyInstaller；桌面/浏览器及用户路径通过实测；在同条件可复现原始数据中证明轻量化与速度收益。只有编译成功、包更小、某一轮刷新更快或删功能后内存下降，都不足以宣布完成。
