# AI 网关：设计、移植范围与接口说明

ClipNest 的 AI 网关参考 [chao-eng/CalmBar](https://github.com/chao-eng/CalmBar) 的 AI Gateway（`app/Sources/CalmBar/Services/AIGateway/` 与 PRD《MiniGateway 轻量级 AI API Gateway》）实现：在本机回环地址上提供一个 OpenAI 兼容接口，客户端只需把 API Base URL 改成 `http://127.0.0.1:8317/v1`，即可在多个上游渠道之间按模型别名路由、自动故障切换，并记录每次请求的耗时、Token 与速度统计。

本文说明 CalmBar 的技术选型、核心模块与关键逻辑，ClipNest 的对应实现，明确移植/未移植范围，以及新增的 HTTP 接口、Tauri 命令与配置格式。

---

## 1. CalmBar 的实现分析

### 1.1 技术选型

| 维度 | CalmBar 的选择 |
|------|----------------|
| 语言与形态 | Swift 6 + SwiftUI/Combine，作为主 App 进程内的 Feature（`AIGatewayFeature`）随 App 启停，无独立进程、无后台守护 |
| 本机 HTTP 服务 | **Network.framework**（`NWListener` / `NWConnection`），只提供连接能力；HTTP/1.1 解析、Keep-Alive、chunked、SSE 写入由 `GatewayHTTPServer` 自行实现（不引入 Vapor/Hummingbird/swift-nio） |
| 上游请求 | `URLSession` + `URLSessionDataDelegate` 流式回调（`GatewayUpstreamConnection`），`connectionProxyDictionary` 支持渠道级 HTTP / SOCKS5 代理；禁止跟随重定向 |
| 存储 | 配置存 `AppSettings`（UserDefaults）；渠道 Key、网关访问密钥、代理密码存 `AppSecretStore`（0600 JSON 文件，早期为 Keychain，后收敛为文件）；请求历史与统计存 SQLite3（WAL，`~/Library/Application Support/CalmBar/aigateway.db`） |
| 依赖约束 | 除 Sparkle 外不新增第三方依赖，HTTP 协议层与业务分层以便单测 |
| 界面 | 设置窗口「AI 网关」Tab（服务配置 / 模型别名 / 渠道）、菜单栏面板网关分区（速率折线图 + 渠道排行）、独立请求历史窗口 |

### 1.2 核心模块划分

| 模块（Swift 文件） | 职责 |
|--------------------|------|
| `GatewayConfig.swift` | 渠道 / 模型别名 / 代理 / 协议模式数据模型；校验器；运行时快照 `GatewaySnapshot`（解析密钥、仅保留启用渠道、解析别名 → 渠道顺序与上游模型） |
| `GatewayHTTPServer.swift` | 回环 HTTP/1.1 服务：请求行与头部解析、CL/TE 冲突拒绝、chunked 解码、请求体 20MB 上限、头部 32KB/100 字段上限、Keep-Alive 与空闲超时、chunked 响应写入 |
| `GatewayProxy.swift` | `GatewayUpstreamRequestBuilder`（Base URL 规范化与 `/v1` 去重、鉴权头类型）与 `GatewayUpstreamConnection`（`URLSession` 流式读取、三段超时、不跟随重定向、代理字典、非流式响应体上限） |
| `GatewaySSE.swift` | 增量 SSE 解析器（跨 chunk、CRLF/CR/LF、多行 data、注释、1MB 单事件上限）、Token 估算器、`GatewayStreamAnalyzer`（Chat Completions 与 Responses 两种协议的首内容判定、usage 捕获、错误与终止事件、输出 Token 估算） |
| `GatewayRouter.swift` | 别名 → 候选渠道排序：粘性优先 → 配置顺序 → 冷却过滤（全部冷却时回退全量） |
| `GatewayFailover.swift` | 失败判定（连接 / 超时 / 3xx / 4xx / 429 / 5xx / 2xx 错误体）、切换动作（下一渠道 / 透传 / 中止）、配额冷却存储、`response_id → 渠道` 粘性映射、统一错误体 |
| `GatewayRequestProcessor.swift` | 单请求处理：路径规范化、跨源防护、鉴权、路由、上游尝试（流式 / 非流式）、故障切换循环、指标计算与请求记录 |
| `GatewayDatabase.swift` | SQLite 读写：请求记录、游标分页、筛选、汇总、按时间桶聚合折线图数据、渠道排行 |
| `GatewayConnectionTester.swift` | 渠道连接测试：`GET <base_url>/models`，独立超时与 1MB 响应上限，不计入统计 |
| `GatewaySecretStore.swift` / `AppSecretStore.swift` | 密钥读写门面（0600 文件） |
| `GatewayService.swift` / `AIGatewayFeature.swift` | 生命周期（配置监听、启停、状态广播）、并发名额、落库；命令与面板入口 |
| `AIGatewaySettingsTab.swift` 等 UI | 设置页、面板分区、历史窗口 |

### 1.3 关键实现逻辑

1. **请求主链路**：`/health` → 路径白名单 → 跨源与 Host 校验 → 网关密钥（恒定时间比较）→ 方法/Content-Type/JSON/`model` 校验 → 路由 → 逐渠道尝试 → 落库。
2. **SSE 原始字节转发 + 旁路解析**：上游字节原样转发给客户端；解析器只旁路观察事件，用于判断首个有效内容（提交点）、统计 TTFT / 生成耗时 / Token / usage。提交前不向客户端写响应头，失败可安全切换；提交后失败只补流内错误事件并结束，不拼接、不伪造 `[DONE]`。
3. **提交点与暂存**：首个有效输出（文本 / 推理 / 工具调用 delta）触发提交；只有状态事件与终止事件时兜底一次性提交暂存；提交前暂存有上限；心跳与 role-only chunk 不算有效内容。
4. **三段超时**：连接 10s / 首内容 300s（仅有效内容重置）/ 空闲读 120s（提交后只关连接不切换）。
5. **错误分级与切换**：连接类、408、429、5xx、3xx、402、配额类 403 切换下一渠道；400/401/404/413/415/422/451 与权限类 403 原样透传；配额类 429/402/403 额外打 `(渠道, 上游模型)` 冷却标记（默认 300s），后续请求跳过冷却渠道，全部冷却时按原顺序尝试。
6. **有状态请求**：成功响应记录 `response_id → 渠道` 映射（容量 1024 LRU、24h 过期）；携带 `previous_response_id` 的请求优先粘性到映射渠道，映射渠道不可用或失败返回 `502 stateful_channel_unavailable`，不跨渠道切换。
7. **指标口径**：流式 TTFT = 首个有效内容时间 − 请求接收时间；Generation = 最后有效内容时间 − 首个有效内容时间；Output TPS = 输出 Token ÷ Generation（仅流式且 Generation > 0）；非流式 TPS 落库 NULL。usage 合法（含 0）优先采用，缺失或非法时按 `CJK 字数 + ceil(拉丁字符数 / 4)` 估算并标记来源。
8. **统计与历史**：SQLite 记录请求状态（success / failed / cancelled / rejected）、Token 及来源、耗时、TPS、重试原因；历史按 `(created_at, id)` 倒序游标分页；统计支持「近 1 小时 / 今天 / 近 30 天 / 全部」与「速度 / Token / 请求」口径，按 `渠道|模型` 取 Top 4 序列，速度取桶内均值，空桶不画点。

---

## 2. ClipNest 的对应实现

### 2.1 技术选型（与现有项目保持一致）

| 维度 | ClipNest 实现 |
|------|---------------|
| 语言与形态 | Tauri 2 桌面壳（Rust 后端 + 原生 JS 前端）。**网关 HTTP 服务随常驻端（`tray::run` → `Host::listen`）运行**，面板关闭后仍继续监听；面板进程（`--panel`）负责配置编辑、连接测试、统计与历史查询 |
| 本机 HTTP 服务 | `std::net::TcpListener`（仅绑定 `127.0.0.1`）+ 自研 HTTP/1.1 协议层（`gateway/http.rs`），不引入 hyper/axum 等新依赖 |
| 上游请求 | 复用现有 `ureq` 3（macOS 默认 rustls，Windows native-tls），开启 `socks-proxy` feature（空 feature，无新依赖）支持渠道级 HTTP / SOCKS5 代理；阻塞流式读取 + 配置化超时，`http_status_as_error(false)`、`max_redirects(0)` |
| 存储 | 配置 `gateway.json`、密钥 `gateway-secrets.json`（0600）、运行状态 `gateway-status.json`、历史 `aigateway.db`（rusqlite，WAL），均位于 `dirs::data_dir()/app.clipnest.mac/`，与 `translate.json`、`history.sqlite3` 同目录 |
| 前端 | 侧栏独立入口「AI 网关」（`desktop/gateway.js`，按需加载），沿用设置页卡片、`switch`、`btn`、`setting-input` 等现有样式与 `ClipNestNative.call` 调用约定 |
| 新增依赖 | 无（仅调整 `Cargo.toml` 中 `ureq` 的 `socks-proxy` feature） |

### 2.2 模块映射

| CalmBar | ClipNest | 说明 |
|---------|----------|------|
| `GatewayConfig.swift` | `src-tauri/src/gateway/config.rs` | 数据模型、校验、快照、配置/密钥持久化 |
| `GatewayHTTPServer.swift` | `src-tauri/src/gateway/http.rs` | 回环 HTTP/1.1 服务、协议解析、连接与监听器 |
| `GatewayProxy.swift` | `src-tauri/src/gateway/upstream.rs` | URL 拼接、Agent/代理构造、流式与非流式尝试 |
| `GatewaySSE.swift` | `src-tauri/src/gateway/sse.rs` | SSE 解析、Token 估算、流分析器 |
| `GatewayRouter.swift` + 冷却/映射 | `src-tauri/src/gateway/router.rs` | 路由、`CooldownStore`、`ResponseChannelMap` |
| `GatewayFailover.swift` | `src-tauri/src/gateway/failover.rs` | 错误分类、统一错误体、流内错误事件 |
| `GatewayRequestProcessor.swift` | `src-tauri/src/gateway/processor.rs` | 单请求处理与记录构建、并发/暂存守卫 |
| `GatewayDatabase.swift` | `src-tauri/src/gateway/db.rs` | 请求记录、分页、汇总、时间桶聚合、渠道排行 |
| `GatewayConnectionTester.swift` | `src-tauri/src/gateway/tester.rs` | 渠道连接测试 |
| `GatewaySecretStore.swift` | `config.rs` 的 `Secrets` / `save_secrets_to` | 0600 JSON，密钥不回传页面 |
| `GatewayService.swift` / `AIGatewayFeature.swift` | `src-tauri/src/gateway/host.rs` + `gateway/mod.rs` | 常驻端运行时（启停/热更新/状态文件）+ Tauri 命令 |
| 设置 Tab / 面板分区 / 历史窗口 | `desktop/gateway.js` + `desktop/index.html` 的 `#view-gateway` | 单页完成服务配置、模型别名、渠道、统计与历史 |

### 2.3 生命周期

1. 常驻端启动：`Host::listen` 调用 `gateway::host::start()`，初始化数据库，读取 `gateway.json` 与密钥；`enabled=false` 时不监听任何端口（默认状态）。
2. 启用且配置可用：`ServerHandle::start` 绑定 `127.0.0.1:<port>`，把 `{state, port, error}` 原子写入 `gateway-status.json`。
3. 面板保存配置/密钥后：向标准输出写入 `gateway-reload`（复用面板 → 常驻端已有的状态管道），常驻端重新读取配置：
   - 端口未变且正在运行：只替换请求快照（`ServerHandle::update_context`），不打断进行中的请求，冷却标记与 `response_id` 映射保留；
   - 端口变化、被停用或校验失败：停止旧监听并按新状态写入状态文件。
4. 面板每 2 秒读取 `gateway-status.json`（`gateway_status`）刷新状态；面板关闭不影响网关；应用退出后端口随进程释放。

### 2.4 关键实现细节与常量

| 项目 | 取值 |
|------|------|
| 监听地址 | 固定 `127.0.0.1`（无配置项） |
| 默认端口 | `8317`（1–65535） |
| 请求体上限 / 头部上限 | 20 MB / 32 KB 且最多 100 个字段（超限 413 / 431） |
| 超时 | 头部接收 15s、请求体接收 60s、Keep-Alive 空闲 60s、单连接最多 1000 请求、连接数上限 64 |
| 上游超时 | 连接 10s、响应头/首内容 300s、单次读取（空闲）120s |
| 上游上限 | 非流式响应体 64 MB、提交前暂存 8 MB、SSE 单事件 1 MB、错误体 1 MB |
| 并发与内存 | 并发代理请求 64（超出 503 `server_busy`）；全局暂存预算 256 MB（超出 503 `overloaded`） |
| 冷却与粘性 | 配额冷却 300s，键为 `渠道ID|上游模型`；`response_id` 映射容量 1024、过期 24h，`store=false` 不记录 |
| 连接测试 | `GET <base_url>/models`，连接 10s / 响应 15s / 总 20s / 响应体 1 MB，不计入统计 |
| 请求记录 | `requests` 表字段与 CalmBar 对齐（含 `token_source`、`speed_source`、`retry_reason`、`client_cancelled`），并建立 `created_at`、`(requested_model, created_at)`、`(channel_name, created_at)`、`(status, created_at)` 索引 |

相对 CalmBar 代码的几处细化（按 PRD 边界闭合评审实现）：

- 3xx 不跟随并按连接类故障切换（`retry_reason` 记录重定向原因），避免把 API Key 带给其他主机；
- 403 按错误体区分配额类（切换 + 冷却）与权限类（透传）；402 视为配额耗尽；
- `previous_response_id` 请求不跨渠道切换，映射渠道不可用时返回 `502 stateful_channel_unavailable`；
- 提交前暂存超过 8 MB 切换下一渠道（`retry_reason` 含「提交前暂存超过 8MB 限制」）；终止事件在从未提交时兜底提交全部暂存；
- Responses 多模态 `*.delta` 事件触发传输提交但不计入 Token 与速度；`response.incomplete` 记为成功并在 `error_message` 保存 `incomplete: <reason>`；
- 保存配置时只拦截结构性错误（空名称、非法 Base URL、重复别名等）；「至少一个可用模型别名与渠道」由运行期判定并显示为「启动失败」，因此可以先加渠道再加别名。

---

## 3. 移植范围

### 3.1 已移植（与 CalmBar 功能等价）

- 回环 HTTP 服务与安全加固：路径白名单（`/health`、`/v1/models`、`/v1/chat/completions`、`/v1/responses`，兼容省略 `/v1`）、Host/Origin/Sec-Fetch-Site 防护、`OPTIONS` 405、`Content-Type` 415、网关访问密钥（Bearer，恒定时间比较）；
- 渠道与模型别名：渠道多上游模型（首项为主模型）、鉴权头类型（bearer / api-key / x-api-key）、上游协议锁定（auto / chat / responses）、渠道级 HTTP/SOCKS5 代理与认证、模型别名按渠道绑定顺序故障切换、可选显式上游模型绑定；
- 流式透传（Chat Completions 与 Responses 的 SSE 原始字节转发 + 旁路解析）、非流式整包转发、usage 校准与估算兜底、TTFT / 生成耗时 / Output TPS；
- 故障切换与配额冷却、`response_id` 粘性映射、统一错误体与流内错误事件；
- 渠道连接测试（RTT + 模型列表，不计入统计）；
- 请求历史（筛选、游标分页、删除单条、清空）、请求统计（四档窗口 × 三种口径、汇总卡片、Top 4 折线图、渠道排行）；
- 设置页交互：总开关、端口、访问密钥（保存 / 随机生成 / 清除）、端点复制、渠道与模型别名增删改、渠道启停与连接测试、密钥只回显末四位。

### 3.2 适配差异

| 项目 | CalmBar | ClipNest |
|------|---------|----------|
| 密钥存储 | `AppSecretStore` 0600 JSON | `gateway-secrets.json` 0600 JSON（同样的文件方案，未引入 Keychain 依赖） |
| 进程模型 | 主 App 进程内 | 常驻端运行服务、面板进程编辑配置，通过 `gateway-reload` 通知热更新 |
| 统计图表 | Swift Charts | 原生 SVG 折线图（按桶取均值、空桶断开） |
| 历史窗口 | 独立窗口 | 网关页内「请求历史」分区 |

### 3.3 未移植（不在本次范围）

- Responses API 的查询 / 取消 / 输入项接口、`background=true`、WebSocket 模式；
- Anthropic、Gemini 等非 OpenAI 协议及协议互转；
- 渠道健康探测、熔断、限流配额、请求重放 / 缓存 / 去重；
- 配置 JSON 导入导出、加权平均 TPS 口径切换、历史趋势图、历史自动清理策略；
- 连接测试取消按钮（测试自带 15s/20s 超时，不会长时间挂起）。

---

## 4. 接口设计

### 4.1 HTTP 接口（面向 OpenAI 兼容客户端）

| 方法与路径 | 说明 |
|------------|------|
| `GET /health` | 返回 `{status:"ok", enabled, models}`，不需要访问密钥 |
| `GET /v1/models` | 返回已配置且至少有一个启用渠道的模型别名列表（`owned_by: "clipnest"`） |
| `POST /v1/chat/completions` | Chat Completions 透传（流式 / 非流式），仅改写 `model` 为上游模型 |
| `POST /v1/responses` | Responses 创建接口透传（流式 / 非流式），支持 `previous_response_id` 粘性路由 |

统一错误体：`{"error":{"message","type":"gateway_error","code"}}`。常见 `code`：`invalid_api_key`(401)、`forbidden`(403)、`not_found`(404)、`method_not_allowed`(405)、`unsupported_media_type`(415)、`invalid_request_error`(400)、`model_not_found`(404)、`no_available_channel`(503)、`protocol_mismatch`(400)、`stateful_channel_unavailable`(502)、`server_busy`(503)、`overloaded`(503)、`upstream_error`(502)。

### 4.2 Tauri 命令（面板进程，`ClipNestNative.call` 自动把 camelCase 转为命令名与 snake_case 参数）

| 前端调用 | 参数 | 返回 |
|----------|------|------|
| `gatewayConfigGet` | — | `GatewayView` |
| `gatewayConfigSet` | `{config}` | `GatewayView`（`saved=false` 表示校验未通过且未写盘，`issues` 为逐项问题） |
| `gatewayEnabledSet` | `{enabled}` | `GatewayView` |
| `gatewaySecretSet` | `{kind, channelId?, secret}`，`kind` ∈ `server` / `apiKey` / `proxyPassword` | `GatewayView` |
| `gatewaySecretClear` | `{kind, channelId?}` | `GatewayView` |
| `gatewayStatus` | — | `{state, port, error, updatedAt}` |
| `gatewayChannelTest` | `{channel, apiKey?}` | `{latencyMs, models}`；失败返回错误文本 |
| `gatewayStats` | `{range, metric}`，`range` ∈ `hour` / `today` / `month` / `all`，`metric` ∈ `speed` / `tokens` / `requests` | `{range, metric, summary, series, channels}` |
| `gatewayHistoryList` | `{query:{model?, channel?, status?, beforeCreatedAt?, beforeId?, limit?, offset?}}` | `{items, hasMore, total}` |
| `gatewayHistoryDelete` | `{id}` | — |
| `gatewayHistoryClear` | — | — |
| `gatewayHistoryFacets` | — | `{models, channels}` |

`GatewayView` = 配置字段（`version`、`enabled`、`port`、`channels`、`models`）展开 + `issues`、`hasServerKey`、`serverKeyHint`、`channelSecrets`（`{channelId: {hasKey, keyHint, hasProxyPassword}}`）、`status`、`endpoint`、`saved`。

### 4.3 配置文件

`gateway.json`（`camelCase`，缺省字段自动补齐）：

```json
{
  "version": 1,
  "enabled": false,
  "port": 8317,
  "channels": [
    {
      "id": "ch-...", "name": "DeepSeek", "baseUrl": "https://api.deepseek.com/v1",
      "models": ["deepseek-chat", "deepseek-reasoner"], "authHeader": "bearer",
      "enabled": true, "protocolMode": "auto",
      "proxy": {"mode": "direct", "host": "", "port": 0, "username": ""}
    }
  ],
  "models": [
    {"alias": "deepseek-chat", "bindings": [{"channelId": "ch-...", "upstreamModel": null}]}
  ]
}
```

`gateway-secrets.json`（0600）：`{"serverKey","apiKeys":{"<channelId>":"..."},"proxyPasswords":{"<channelId>":"..."}}`。

`gateway-status.json`：`{"state":"stopped|starting|running|failed","port":8317,"error":null,"updatedAt":0}`。

`aigateway.db`：`requests` 表（字段见 `db.rs`，与 CalmBar 对齐）+ 四个索引，WAL 模式。

### 4.4 前端接入

- `desktop/registry.mjs` 新增独立导出 `gateway`（不进入工具箱 `tools` 列表，保持首页四项工具布局与快捷键不变）；
- `desktop/desktop.mjs` 在 `navigate` 中识别 `gateway`，按需加载 `desktop/gateway.js`；`handleKey` 在确认框之后优先调用 `window.Gateway.handleKey`（弹窗打开时 Esc 先关弹窗）；
- `desktop/index.html` 新增 `#view-gateway` 与侧栏入口；`desktop/desktop.css` 新增 `#view-gateway` 相关样式；
- 运行状态用现有 `window.toolbox.createSampler` 每 2 秒轮询 `gatewayStatus`，离开页面自动停止。

---

## 5. 测试

- Rust：`cargo test --manifest-path src-tauri/Cargo.toml gateway`
  - 单元测试：配置校验与 URL 拼接、快照与上游模型解析、SSE 解析与流分析（Chat / Responses / 多模态 / incomplete / 错误 usage）、错误分类、路由与冷却、粘性映射 LRU 与过期、SQLite 分页/筛选/汇总/分桶、HTTP 解析（头部与体上限、chunked、CL+TE、Keep-Alive）、连接测试；
  - 端到端（`gateway/tests.rs`，本地假上游）：流式 Chat 透传与指标落库、非流式 5xx 切换与重试原因、429 配额冷却跳过、401 透传不重试、协议锁定 400、Responses 粘性路由与有状态 502、`response.incomplete` 落库、鉴权/跨源防护/模型列表、Keep-Alive 复用、密钥不泄漏、并发与暂存守卫。
- 前端：`node --test scripts/clipboard.test.mjs scripts/desktop.test.mjs scripts/shot.test.mjs`、`node scripts/desktop-ui.mjs`（含网关渠道新增、连接测试、密钥保存/清除、启用状态、历史筛选删除、Esc 关闭弹窗、渠道启停与删除场景）、`node scripts/check.mjs`、`node scripts/build.mjs`。

## 6. 已知边界

- 网关在常驻端进程内运行，应用完全退出后停止；若面板进程被单独启动（例如开发模式直接 `--panel`），保存配置只会写盘并输出 `gateway-reload`，不会启动监听；
- 历史统计的「今天 / 近 30 天 / 全部」按当前本地时区偏移计算自然日边界，跨夏令时切换当天的小时桶可能偏移 1 小时；
- `response.incomplete` 不提供流内错误事件，仅在请求历史中标注截断原因。
