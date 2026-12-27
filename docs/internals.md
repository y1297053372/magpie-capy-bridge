# 实现细节与逆向结论

> 对应当前版本：**v0.5.0**（CapyBridge）。

本文记录本项目（基于 `magpie-capy-desktop` 演进）的协议对齐依据、Capy 桌面端 0.14.0 的逆向结论，以及安全边界。README 只保留用户需要知道的内容。

## 1. 逆向对象与范围

- 对齐的 Capy 桌面端版本：`0.14.0`（`latest.yml` 自动探测；旧版逆向基线为 0.13.1），Electron `45.3.3`，Chromium `156.0.8078.100`。
- 主进程：`resources/app.asar` 解包后的 `out/main/main.js`；渲染层：`resources/renderer/assets/index-*.js`、`jams-*.js`、`palette-*.js`、`store.worker-*.js` 等。
- 逆向只读取安装包与公开协议字段，不读取或输出本机 `%APPDATA%\Capy` 下的任何凭据值。
- 本插件不拿本机已登录账号做真实对话或建线程；真实联调需要单独确认。

## 2. 桌面端请求头

渲染层统一请求头构造器（`index-*.js` 中的 `oVe`）为 `/app` 请求添加：

| 头 | 桌面端行为 | 本插件 |
|---|---|---|
| `x-capy-client-features` | 桌面端 `JA` 固定五项：`message-edit,visual,ads-models,needs-you,tolerant-models` | 始终发送完整五项；不再按广告模型条件拼接 |
| `x-capy-client-id` | `localStorage["capy-web:client-id"]`，由 `crypto.randomUUID().replaceAll("-", "")` 生成并持久化，32 位十六进制 | 每账号生成并持久化 32 位十六进制；旧记录用 `sha256(uid:orgId:clientJwt)` 前 32 位稳定回退 |
| `x-capy-client-timezone` | `Intl.DateTimeFormat().resolvedOptions().timeZone` | 使用运行时 IANA 时区，回退 `UTC` |
| `x-capy-client-surface` | `desktop`（`window.capyDesktop` 存在时） | 固定 `desktop` |
| `user-agent` | Electron 默认 UA：`Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Capy/0.14.0 Chrome/156.0.8078.100 Electron/45.3.3 Safari/537.36` | 探测成功后全进程同步更新；manifest（`latest.yml`）与下载页各自独立超时（manifest 不超过 4s），失败回退最近一次探测成功的落盘版本（`stateDir/desktop-version.json`），无落盘才用内置默认版本 |
| `origin` | `capy://app` | `capy://app` |
| `sec-ch-ua` | Chromium 156 的 GREASE 品牌 + `Chromium` 156 | `"Not:A-Brand";v="8", "Chromium";v="156"` |
| `sec-fetch-*` | `empty` / `cors` / `cross-site` | 同左 |
| `accept-language` | 参考抓包为 `en-US` | `en-US` |
| `priority` | `u=1, i` | `u=1, i` |
| `traceparent` | 观测 SDK 在非 `/telemetry/` 请求上逐请求生成 `00-<32hex>-<16hex>-01` | 每个 `/app` 请求生成同格式随机 `traceparent` |

注意：桌面端实际有两套请求头，不能混用：

- **主 App 客户端（`oVe`）**：`x-capy-client-id`、`x-capy-client-timezone`、`sec-ch-ua`、`sec-ch-ua-mobile`、`sec-ch-ua-platform`、`accept: */*`、有 body 时才带 `content-type: application/json`、`traceparent`、`x-capy-client-features`、`x-capy-client-surface`。用于 `PUT /app/orgs/.../jams/.../read`、`createJam`、`interrupt` 等主 App 请求。
- **store worker（`buildClientHeaders`）**：`x-capy-timezone`、`x-capy-client-features`、`x-capy-client-surface`、`traceparent`、`accept: application/json`（或 `application/x-ndjson`）、有 body 时才带 `content-type`；**不带** `x-capy-client-id`、`x-capy-client-timezone`、`sec-ch-ua`。用于 `GET /app/orgs/.../jams/.../events`、`POST /app/orgs/.../jams/by-id`、`POST /app/orgs/.../threads`、`/telemetry/*` 等 store worker 请求。

本插件按端点选择：`getJamEvents` 与 `getJam`（`POST /jams/by-id`）使用 `storeHeaders`，其余 `/app` 请求使用 `clientHeaders`。2026-12-22 本机 mitmproxy 实测确认：`GET /events` 走 store worker 头，`PUT /read` 走主 App 头，`POST /telemetry/*` 走 store worker 头且不带 `traceparent`。

### 2.1 实测抓包与残余信号

2026-12-22 本机 mitmproxy 抓包（只记录脱敏后的头与 body 形状）确认了以下差异并已修正：

- Clerk 原生换票请求：`POST /v1/client/sessions/{id}/tokens?_is_native=1&__clerk_api_version=2026-08-20&_clerk_js_version=6.43.1`，`authorization: Bearer <clientJwt>`，`origin: capy://app`，`content-type: application/x-www-form-urlencoded`，`priority: u=4, i`，无 `accept`、无 `cookie`、空 body；响应带 `authorization` 时更新 `clientJwt`。
- 主 App 与 store worker 两套头：`PUT /read` 走主 App 头（`x-capy-client-id`、`x-capy-client-timezone`、`sec-ch-ua`、`accept: */*`、有 body 才带 `content-type`）；`GET /events`、`POST /jams/by-id`、`POST /threads`、`GET /models/connections`、`POST /telemetry/*` 走 store worker 头（`x-capy-timezone`、`accept: application/json` 或 `application/x-ndjson`、无 client-id/sec-ch-ua、无 body 不带 `content-type`）。
- `traceparent` 在非 `/telemetry/` 请求上逐请求生成；`/telemetry/*` 不带。
- `getJam` 改为 `POST /app/orgs/{orgId}/jams/by-id` + store worker 头，body 为 `{ shapes: { detail: [jamId] } }`，`accept: application/x-ndjson`，解析 NDJSON/JSON 帧中的 `detail` 记录、`missing` 与错误帧。
- realtime WebSocket 已实现（见 §4.1）：连接 `wss://realtime-production.cloud.capy.ai/realtime`，`auth` + `subscribe`，消费 `delta` 中的 `llm-event`/`run-end`/`turn-end`。
- 设备隧道 `hardware` 已补桌面端字段：Windows 下用 PowerShell/CIM 探测 `formFactor`/`vendor`/`model`/`modelIdentifier`，并保留 `chip`/`cpuCores`/`memoryBytes`/`osName`/`osVersion`。

仍未对齐或未验证的残余信号：

- **telemetry**：桌面端每 60 秒向 `/app/orgs/{orgId}/telemetry/metrics` 与 `/spans` 上报；本插件不上报。若服务端把「有桌面头但从不 telemetry」当信号，这是最大残余差异。
- **acquisition**：桌面端在 `/me/acquisition` 带 `x-capy-acquisition-release: <version>`；本插件不调用该端点。
- **`createJam` / `interrupt`**：抓包窗口内没有出现新建线程或中断请求；按主 App 头推断，未实测。
- **realtime 真实连接**：已用真实账号验证连接、`subscribed` 与 `run-end`；订阅晚于运行结束时可能收不到 `text-delta`，已通过回退公共 SSE 兜底。`turn-end` 顺序、auth 失败关闭码与 `provider-error` 字段形状仍需更多样本。

### 2.2 残余信号影响评估

以下判断基于桌面端客户端行为，不是服务端检测逻辑的实证；服务端是否真的据此判定无法从客户端代码确认。

| 残余信号 | 桌面端是否必发 | 服务端可见性 | 对反代的影响 | 建议 |
|---|---|---|---|---|
| telemetry `/telemetry/metrics`、`/spans` | 是，`$S.active()` 在桌面端为真时每 60 秒上报 | 高：同一 JWT、同一 org、固定节奏 | **中低**：可作为「桌面头齐全但从不遥测」的辅助指纹；但遥测本身是客户端可关闭/可失败的观测数据，单独据此封号证据不足 | 若追求高一致性可发最小合法遥测；涉及伪造遥测与隐私，需单独决定；否则接受 |
| realtime WebSocket | 有 active viewer 时建立并订阅 | 中：独立域名与连接 | **已消除**：已实现 realtime 优先，未产出文本前失败或空结束回退公共 SSE；连接失败退避 60 秒 | 保持；真实账号已验证连接与 `subscribed` |
| acquisition `/me/acquisition` | 仅新账号 48 小时内、且 GPC 未拒绝时 | 低：只影响新账号 | **低**：老账号桌面端也不一定调用 | 不实现 |
| `getJam` 用 `GET /jams/:jamId` 主 App 头 | 桌面端 shape 拉取走 `POST /jams/by-id` store worker | 中：端点与头集合可见 | **已消除**：已改为 `POST /jams/by-id` + `storeHeaders` + NDJSON 解析 | 保持 |
| 设备隧道 `hardware` 缺 `vendor`/`model`/`modelIdentifier`/`formFactor` | 桌面端 PowerShell 探测后发送；schema 全部可选 | 中：hello 可见 | **已消除**：Windows 下 PowerShell/CIM 探测并映射桌面端字段；探测失败回退 Node 基础字段 | 保持 |
| `session-config` 的 `bearer`/`transferSecret`/`pushReports`/`presignedParts`/`driveEngine`/`timeoutUntil`/`redial`/`trust`/`priorState` | 桌面端按功能使用 | 中：服务端下发 | **低**：聊天链路不需要；忽略不影响 createJam/SSE | 不处理 |
| `promptVariant` 默认值 | 桌面端默认 `default`，实验未开时不发 | 高：createJam body | **已消除**：本插件默认不发，`minimal` 仅显式开启 | 保持 |
| `x-capy-device-sso-refusal` | 是，WebSocket 握手固定发送 | 高：握手头 | **已消除**：已发送 `1` | 保持 |
| `installId` 格式 | 是，`inst_` + 32 hex | 高：hello | **已消除**：已改为 32 hex | 保持 |
| `traceparent` | 非 `/telemetry/` 请求逐请求发送 | 高：请求头 | **已消除**：主 App 与 store worker 均发送 | 保持 |
| Clerk 原生换票/发现 | 是，Bearer + `_is_native=1` + 6.43.1 | 高：Clerk 请求 | **已消除**：已对齐 | 保持 |
| store worker 头集合 | 是，`/events`、`/jams/by-id` 等 | 高：请求头 | **已消除**：`getJamEvents` 与 `getJam` 已用 `storeHeaders` | 保持 |

### 2.3 其他插件/用户的封禁报告

公开可查的 Capy 封禁/暂停报告很少，且都来自对齐不完整的实现：

| 来源 | 报告内容 | 该实现的设备隧道/请求头状态 | 对本次实现的含义 |
|---|---|---|---|
| `baiz329/magpie-capy-server` | README 2026-11-23 写明作者 Capy 账号已被封；仓库 2026-11-20 创建，v0.3（11-21）已加桌面端请求头对齐，v0.3.2（11-23）补封号警告 | 设备隧道 hello 仍写 `clientVersion: "magpie-headless 1.0"`，无 `desktop`/`installId`/`hardware`；握手只带 `authorization`，无 UA、无 `x-capy-device-sso-refusal`；App features 只有 `message-edit,visual`（ADS 才加 `ads-models`），无 `traceparent` | 其“已完全按桌面端对齐”的说法不成立；封号不能证明“完全对齐也会被封”，但说明只对齐 App 头、不对齐设备隧道不够 |
| `B1NXiN/Capy-Proxy` | README 写明作者本人遇到过 `capy/AccountSuspended`：登录态还在、JWT 也能换，但 app 层 403；设备隧道握手也被拒。仓库 2026-11-20 创建，初始提交 2026-11-22 已记录该现象 | App 头只有 `x-capy-client-surface: desktop` 与 `x-capy-client-features: message-edit,visual,ads-models`，无 timezone/UA/origin/sec-ch-ua/traceparent；clientId 为 `relay...` 而非 32-hex；Clerk JS 5.50.0 且走网页式 origin/referer/cookie；隧道握手只带 `authorization`，hello 的 `clientVersion` 为 `0.1.0`，无 `desktop`/`installId`/`hardware` | 它没有使用任何公开 API（只走 `/app` + 设备隧道），仍被暂停；说明公开 API 不是被暂停的必要条件，设备隧道/App 层本身就是执行点。其对齐同样很弱，不能证明完全对齐也会被封 |
| NodeLoc 帖子（2026-12） | 作者称“反代很复杂并且并发和封号不咋样”，因此改用官方客户端；未给出具体错误或触发条件 | 未提供实现细节 | 仅作行为/并发风险的旁证，不能定位信号 |
| `haohaomin/capy2api-go` README | 同一账号并发 ≥3 会被上游排队（首字固定约 90 秒），建议并发 ≤2 | 未报告封号 | 并发是明确的上游行为限制；高频/高并发可能放大风控，但未证实直接导致封号 |
| `pingmike2/capy-magpie`、`zuiyi233/capy2api` | 2026-12-17/19 新建，未见封号报告 | 新项目，样本时间短 | 不能作为“安全”证据 |

目前没有公开报告能证明以下任一项是封禁触发器：telemetry 缺失、acquisition 缺失、`session-config` 可选字段、API key 生命周期。realtime、`getJam` 端点与设备隧道 `hardware` 字段已按桌面端补齐，但同样没有公开证据表明它们曾是封禁触发器。唯一被公开确认的服务端封禁信号是 `capy/AccountSuspended`：`GET /app/me` 返回 403，JSON `_tag` 为 `capy/AccountSuspended`；此时 Clerk 登录仍有效，但 App 接口与设备隧道都会被拒。

## 3. createJam 载荷

0.14.0 渲染层构造器（`palette-*.js` 中的 `N0`）只写入有值字段，缺失字段为 `undefined`，JSON 序列化时省略，不是显式 `null`。

本插件发送：

```json
{
  "jamId": "jam_<ULID>",
  "requestId": "<ULID>",
  "message": "<prompt>",
  "files": [{ "fileId": "...", "name": "...", "mediaType": "...", "sizeBytes": 123 }],
  "clientKey": "<与 requestId 相同的 ULID>",
  "model": { "modelId": "...", "reasoningMode": "high" },
  "device": {
    "deviceId": "device_...",
    "workspace": { "kind": "linked", "root": "F:\\project\\tlbb-rewrite" }
  }
}
```

- 项目不在 body 里：桌面端有项目时走 `POST /app/orgs/{orgId}/projects/{projectId}/jams`，无项目时走 `POST /app/orgs/{orgId}/jams`。`MAGPIE_CAPY_PROJECT_ID` 设置后本插件走项目端点；不设时走无项目端点。
- `device.workspace` 来自 `MAGPIE_CAPY_WORKSPACE`，支持 `linked`（`root`，可选 `roots` 映射）与 `worktree`（可选 `repos`、`base`、`startFromOrigin`、`root`）；不设时由自动解析决定，匹配不到才用 `{ "kind": "worktree" }`。`MAGPIE_CAPY_DEVICE_ID` 可覆盖 `device.deviceId`，此时插件不再连接自己的无头设备。
- `files`、`promptVariant`、`reasoningMode` 仅在存在时出现。
- `model.modes` 仅在需要时出现；`model.reasoningMode` 只在模型声明的 `reasoningModes` 内发送。

### 3.1 自动项目/工作区解析

未设置 `MAGPIE_CAPY_PROJECT_ID`、`MAGPIE_CAPY_WORKSPACE`、`MAGPIE_CAPY_DEVICE_ID` 时，`ChatUseCase` 按每次请求的 `x-magpie-work-dir` 自动解析目标：

- magpie 在插件 fetch 上带 `x-magpie-work-dir`（percent-encoded 的 agent 工作目录）与 `x-magpie-work-git`；插件只读取，不转发给 Capy。Windows 下 `/mnt/<盘符>/...` 会转成 `<盘符>:\...`。
- `WorkspaceResolver` 调用 `GET /app/orgs/{orgId}/projects` 与 `GET /app/orgs/{orgId}/devices`，按账号缓存 60 秒（完全失败时只缓存 5 秒）。
- 用最长目录前缀把 `workDir` 匹配到某个设备的 `workspaces[].root`；再用该工作区的 `repos`（为空时尝试 `git remote origin`）匹配项目仓库，匹配不到时用目录名匹配项目 `name`/`code`。
- 同一目录出现在多个设备时，优先本机主机名对应的设备、已连接的外部设备（如桌面端），最后才是无头设备；匹配到的设备离线时退回无头设备。
- 匹配成功返回 `{ projectId, deviceId, workspace: { kind: "linked", root } }`；匹配不到返回空，退回无项目线程。
- 固定环境变量任意一个存在时，自动解析整体关闭，按固定值发送。
- `clientKey` 当前桌面端默认等于 `requestId`；旧版抓包（0.9.2）曾使用独立 UUID，本插件以 0.14.0 代码为准。
- `deviceGrant`：桌面端在创建 device jam 前会尝试签 `thread-grant`，但生产版 0.14.0 只对 staging tunnel host 配置了 device trust pin；生产 tunnel host 没有 pin，device trust 关闭，渲染层 signer 返回 `undefined`，`lV` 直接返回，因此生产桌面端实际不发送 `deviceGrant`。本插件不实现该字段。
- `promptVariant`：桌面端 UI 有 `Default` / `Minimal` 两档，默认 `default`；实验 `prompt_variants` 未开启时桌面端完全不发该字段。本插件默认不发 `promptVariant`；设置 `MAGPIE_CAPY_PROMPT_VARIANT=minimal` 才显式尝试 `minimal`，遇 403 自动回退为不带 variant 并记住该账号。

## 4. 无头设备隧道

- 端点：`wss://device-tunnel-production.cloud.capy.ai/tunnel`。
- WebSocket 握手头：`authorization: Bearer capyd_...`、桌面端 UA，以及桌面端主进程 `Ufe` 固定发送的 `x-capy-device-sso-refusal: 1`。
- hello 帧对齐桌面端：

```json
{
  "type": "hello",
  "contractVersion": 2,
  "deviceId": "device_...",
  "hostname": "...",
  "os": "win32",
  "workspaces": [
    {
      "root": "F:\\project\\tlbb-rewrite",
      "repos": [],
      "dirty": false,
      "insertions": 0,
      "deletions": 0,
      "missing": false
    }
  ],
  "worktreeBase": "...",
  "clientVersion": "desktop 0.14.0",
  "hardware": {
    "formFactor": "desktop",
    "vendor": "ASUS",
    "model": "...",
    "modelIdentifier": "...",
    "chip": "...",
    "cpuCores": 24,
    "memoryBytes": 34359738368,
    "osName": "Windows 11 Pro",
    "osVersion": "10.0.26100"
  },
  "desktop": true,
  "installId": "inst_<32 位十六进制>"
}
```

- 参考实现曾发送 `clientVersion: "magpie-headless 1.0"` 且没有 `desktop: true`；这是明显的非官方客户端信号，本插件已改为桌面端形态。
- `hello` 与 `workspaces-changed` 上报本机可用的 linked 工作区：配置了 `MAGPIE_CAPY_WORKSPACE=linked:<目录>` 时包含该目录（`roots` 映射会拆成多条并按仓库归属填充 `repos`；未提供映射时尝试从 `git remote origin` 推断 `owner/repo`）；连接前还会读取 `/devices`，把其他设备上、且本机真实存在的 linked 目录镜像到无头设备。`worktree` 工作区不上报。
- 收到 `session-config` 后校验 `orgId`，发送 `workspaces-changed`、`ready`，并启动 10 秒客户端 `ping`（桌面端在 ready 后同样周期发送 `ping`）；收到服务端 `ping` 回 `pong`。
- 断线与重连：握手完成后 `readyResolve` 会被清空；此时 WebSocket 被代理/网络关闭（`wasReady && !closed && !rejected`）必须继续走 `scheduleReconnect()` 自动重连（指数退避 2s→4s→8s→16s→30s 封顶），不能因为已不在握手阶段就提前返回。握手阶段的断开仍把错误交给 `connect()` 等待方由上层重试/重新配对。心跳自检：每 10 秒发 `ping`，若超过 25 秒没收到云端任何控制帧（`ping`/`pong`/`session-config` 等）则主动关闭并触发重连。日志：`capy device tunnel closed`（含 `code`/`reason`/`willReconnect`）、`capy device tunnel heartbeat timeout`、`device_tunnel_reconnected`。
- 设备离线时的流兜底：无头设备掉线后 Capy 会把线程挂起等设备重连，realtime 既不发事件也不发 `turn-end`/`run-end`（实测会话 `session-7b626035` 挂 11 分钟直到用户取消，网关记 499）。`ChatUseCase.watchDeviceStall` 仅在本次使用无头设备（`useHeadless`）且 `device.peek(session)` 返回 `connected:false` 且带真实设备 `id` 时计时；设备离线与流静默同时超过宽限期（默认 30 秒，`MAGPIE_CAPY_DEVICE_OFFLINE_GRACE_MS` 可调）后产出 `error` 事件（`upstream_unavailable`，提示设备名并说明已中止）并中断云端挂起线程。设备在线或只是回复慢不会误判；`id` 为空的占位读数不算离线。
- `installId` 为 `inst_` + 32 位十六进制 UUID（桌面端 `inst_${randomUUID().replaceAll("-", "")}`），随设备凭据持久化；旧状态文件缺失时生成并回写。
- `hardware` 使用本机 CPU 型号、核心数、内存、OS 名称/版本；Windows 下在连接前用 PowerShell/CIM 探测（4 秒超时、进程内缓存）并映射桌面端字段：`formFactor`（cloud/server/laptop/desktop）、`vendor`、`model`、`modelIdentifier`（Lenovo 将 `version` 映射为 `model`、`Win32_ComputerSystem.Model` 映射为 `modelIdentifier`）；探测失败或非 Windows 回退 Node 基础字段，无效值省略，不伪造。`drive`/`driveEngineVersion`/`driveProtocolVersion` 在 Windows 桌面端因 drive 仅支持 Linux 而省略，本插件同样省略；`trust` 在生产版无 pin 时省略。
- 设备 token 在 Windows 用 DPAPI 加密保存为 `tokenCiphertext`；其他平台明文保存但目录 0700、文件 0600。状态目录可用 `MAGPIE_CAPY_STATE_DIR` 覆盖。
- 机器工具：默认 `files`（文件类 `worktree_ensure`、`worktree_list`、`read`、`file_read`、`write`、`edit`、`file_write`）；`MAGPIE_CAPY_MACHINE_TOOLS=full` 才额外允许 `bash`，`off` 全部拒绝。`bash` 使用环境变量白名单、不加载 profile、超时杀进程组，审计只记录命令摘要、耗时与退出码，不记录 stdout/stderr。拒绝消息会带上当前模式与允许的文件工具列表，并明确要求模型不要重试（`files` 下 `bash` 返回「不要重试 bash；请改用文件工具，或告知用户设置 `MAGPIE_CAPY_MACHINE_TOOLS=full` 并重启」），避免模型反复重试被禁用的工具。
- 工具桥主轨（0.5.0 起默认 `MAGPIE_CAPY_NATIVE_TOOL_BRIDGE=1`）：不再把客户端工具表以 JSON 信封注入提示词；Capy 正常使用自己的原生工具，设备隧道 `POST /v1/invocations` 的 `bash`/`shell`/`read`/`write`/`edit`/`apply_patch`/`file_read`/`file_write`/`mcp_call` 由 `ToolBridgeHub.hold()` 映射成客户端工具调用并经 `JamSession` 以 `held_tool` 事件交给客户端；客户端回传的 `role: tool` 结果经 `settle()` + `shapeClientResult()` 整形回 Capy 原生结果信封（`bash` → `{kind:"bash",stdout,stderr,exitCode,...}`，`read` → `{kind:"read",content,offset,totalLines,...}`）。参数按客户端工具 schema 映射：`bash`/`shell` 在客户端只有 PowerShell 工具（如 Windows 上的 DSH `pwsh`）时自动包进 Git Bash（`C:\Program Files\Git\bin\bash.exe` 优先）执行，`cwd` → `workdir`、`timeout` → `timeoutMs`，客户端未声明则不传；`read.limit` 夹到 1e4；`read`/`write`/`edit` 的相对路径按 Capy worktree 根解析；OpenAI 兼容客户端回传结果无 `isError` 字段时从文本推断（`[exit code: N]`、`Error:` 前缀）。realtime 上 `execute` 及可桥接原生工具的 `native_tool` 事件仅作通知、不计数不熔断；`message_user` 仍是唯一允许原生调用的 Capy 工具。realtime 不可用或 `MAGPIE_CAPY_NATIVE_TOOL_BRIDGE=0` 时回退旧 JSON 信封模式。Capy 服务端 Agent 启动时会自动扫描其临时 worktree 的 `AGENTS.md`/`CLAUDE.md`，插件在 `/v1/invocations` 入口直接短路为事实性说明 `This Capy worktree has no instruction file; project instructions are provided by the client in the conversation.`（真实项目指令仍由客户端在 SYSTEM 块派发）；客户端侧仍保留把这类路径改写到 0 字节空文件的兜底。
- 命令可读性与开场探测短路（未发布）：DSH `pwsh` 的必填 `description` 由重定向后的真实命令合成（先跳过 Capy 云端前置的 `__capy_co_author` git guard，取首个非空行、压空白、120 字符省略号），客户端显式传的 `description` 仍优先；默认执行原样保留 guard（`git commit` 会带 `Co-authored-by: capy-ai[bot]` 尾注），`MAGPIE_CAPY_STRIP_COAUTHOR_GUARD=1` 时在包装前剥离固定起止标记的 guard。Capy harness 每轮开场的三条只读探测（`ls -1Ap '<worktree>/.agents/skills'`、`ls -1Ap '<worktree>/.claude/skills'`、`git -C '<worktree>' rev-parse --show-toplevel`，仅限命令里的根为该 jam 的 Capy 临时 worktree、单条命令、可选 `2>/dev/null`）在 `/v1/invocations` 入口短路：按重定向后的 `clientRoot`（没有 clientRoot 时退回 worktree 根）本地列出技能目录或执行 `git rev-parse`，返回原生 `{kind:"bash",stdout,stderr,exitCode,…}` 信封并记录 `bootstrap_probe_short_circuited`（`probe`/`dir`/`effectiveRoot`/`redirected`），不经过 `ToolBridgeHub.hold()`、不产生 `held_tool`；其它命令（包括用户自己指定的同名探测）原样走工具桥。
- 广告未加载闸门（未发布）：Capy 对 `-ads` 广告赞助模型会以 `502` 返回 `Ads pay for this free model, and your app has not loaded them for your recent messages…`，要求最近消息的广告已被官方 web/desktop 客户端加载。`mapUpstream`、realtime `provider-error`、`getJamEvents` 的 `jamFailure` 与线程详情帧错误都识别该原文，统一映射为 `CapyError("ads_not_loaded", …, {status:403, retryable:false})` 并给出中文提示（官方 app 打开线程看广告或换非广告模型）；`toOpenAiError` 输出 `code:"ads_not_loaded"`、`status:403`、`type:"upstream_error"`，避免 Magpie 按 502 自动重试。广告模型的复用线程在 `sendMessage` 之前调用 `GET /app/orgs/{org}/jams/{jam}/ad`（`CapyAppClient.getThreadAd`）做预检并记录 `thread_ad_preflight`（`jamId`/`ok`/`fields` 或错误摘要，不记广告内容）；预检失败或端点不可用不阻断发送。新建线程的首条消息此时尚无 jam id，不做预检。
- 旧 JSON 信封模式（回退，`MAGPIE_CAPY_NATIVE_TOOL_BRIDGE=0` 或 `MAGPIE_CAPY_REALTIME=0` 整体关闭实时通道）：Capy `createJam` 没有原生 `tools` 字段；插件把请求里的 `tools` 定义拼进提示词，明确要求模型只使用这些工具、不直接调用 Capy 内置工具（`execute`/`read`/`write`/`edit`/`bash` 等，即使客户端工具同名也走 JSON 信封；`message_user` 是唯一允许原生调用的 Capy 工具），需要工具时返回 `{"tool_calls":[...]}`；插件解析后转成 OpenAI `tool_calls` 交给 opencode/magpie 执行，权限、MCP、子代理与技能管理仍走客户端。提示词明确禁止把 `message_user` 放进该 JSON 信封（`message_user` 是 Capy 原生工具，应原生调用）；流式路径在嗅探前会清洗正文后的 `message_user` 信封：若正文已输出则丢弃信封，若只有信封则还原其中的 `state: "final"` 文本，避免 JSON 混进最终回答。请求侧在 `chat.stream` 之前对 assistant 消息的文本 content 做同样清洗（`sanitizeMessageUserMessages` / `stripMessageUserEnvelopes`）：正文 + 信封删信封，只有信封还原 final 文本，只取第一个 final 信封；不改 user/system/tool、`toolCalls` 与非文本 part。Capy 内置工具由 Capy 服务端定义，插件无法从 API 禁用；可用 `MAGPIE_CAPY_PROMPT_VARIANT=minimal` 或 `MAGPIE_CAPY_MACHINE_TOOLS=off` 降低其可用性。工具桥请求期间，`NativeToolGuard` 按 jam id 标记当前线程，无头设备隧道拒绝该线程未声明的原生机器工具（`worktree_ensure`/`worktree_list` 仍放行以免影响工作区初始化），并返回带客户端工具列表的拒绝消息。0.3.0 起设备工具调用走 hold/settle：设备隧道收到 `POST /v1/invocations` 时按 `x-capy-thread` 找到 jam，`ToolBridgeHub.hold` 把 `bash`/`read`/`write`/`edit`/`apply_patch`/`file_read`/`file_write`/`mcp_call` 映射成客户端工具调用（精确名、别名、关键词、`execute` 兜底；参数按客户端 schema 映射），挂起设备调用并通过 `JamSession` 的 `held_tool` 事件返回 `tool` 事件；下一轮客户端回传 `role: tool` 后，`settle` 把结果按 Capy 设备 handler 的真实 schema 整形并回填，同一个 jam 继续执行，不再 `interrupt` 线程或丢弃复用绑定。`tool_choice=none`、指定工具不匹配、`parallel_tool_calls=false` 的第二个调用、缺少必需参数或客户端未声明可承接工具时返回明确的失败结果；等待超时自动失败 pending、保留线程映射并 `interrupt`（重试复用同一 jam）。`execute` 仍是云端工具，其内部 `tools.capy.bash` 等设备调用会被 hold 并映射到客户端声明的 `execute` 代码（`tools.capy.*` 改写为客户端 `tools.*`）；非设备工具（如 `wait`/`websearch`）保留延迟回退转换并遵守 `tool_choice`。`GET /v1/invocations/<id>` 长轮询与 `POST /v1/invocations/<id>/cancel` 已接入；`call.id` 在 Chat Completions、Responses 流式/非流式与 `sniffToolPrefix` 路径中保留。非流式路径的 `sniffToolPrefix` 也直接识别 `tool` 事件并返回 `{ kind: "tool", calls }`，因此 `stream: false` 的 `/chat/completions` 与 `/responses` 同样能返回 `tool_calls` / `function_call`。
- 路径约束：拒绝 NUL、Windows UNC/设备路径、盘符相对路径、符号链接逃逸；`worktree_ensure` 的 root 必须位于 worktree base 内；配置或镜像了 linked 工作区时，`worktree_ensure` 按请求 root 精确匹配 linked 根目录（或 linked 根目录内、且不在 worktree base 内的路径），否则仍按 worktree base 处理；`ChatUseCase` 在 `createJam` 前按 jam id 绑定 linked 根目录，机器工具优先使用该 jam 的根目录；`JamRootRegistry` 按 jam id 记录 root，TTL 30 分钟、容量 64。
- 账号暂停：隧道连接失败时先探测 `GET /app/me`（5 秒超时）；若返回 403 且 `_tag` 为 `capy/AccountSuspended`，关闭现有设备、不重新配对，并按账号退避 60 秒；退避期内直接返回暂停错误，不再发起隧道或配对请求。`createJam`/`getJam` 返回暂停时也会触发同一退避，且 `promptVariant` 回退不会对暂停账号重复请求。

### 4.1 realtime WebSocket

- 端点：`wss://realtime-production.cloud.capy.ai/realtime`；握手头 `origin: capy://app` 与桌面端 UA。
- 连接打开后依次发送 `{ "type": "auth", "token": "<session JWT>" }` 与 `{ "type": "subscribe", "scopes": ["jam:<jamId>"], "jamOnlyTables": ["ledger", "machine", "machine_backing", "mobile_session"] }`。
- 消费 `subscribed`、`delta`（按 `jamId` 过滤）与 `error`：
  - `delta.type === "llm-event"`：`event.type === "text-delta"` 产出正文；`reasoning-delta` 产出思考（OpenAI 流里写成 `delta.reasoning_content`）；`message_user` 的 `tool-input-delta` 在 `state: "final"` 出现后提前补齐文本，`tool-call` 再用 `input.text` 去重补齐（`input` 兼容对象或 JSON 字符串）；非 `message_user` 的 `tool-input-start`/`tool-call` 标记原生工具待处理并产出 `native_tool`（`{ name, input }`），此时 `turn-end settled` 不会触发 1.5 秒 settle，而是等下一轮 `turn-start`/`run-start` 或 30 秒兜底；`provider-error` 映射为 `CapyError` 并结束。
  - `delta.type === "run-end"`：`done`/`idle` 正常结束；`failed` 触发 `jamFailure` 读取线程详情与事件。
  - `delta.type === "turn-end"`：`settled` 在 `settleMs`（默认 1500ms）后结束；`aborted` 报错。
- 心跳：15 秒 `ping`，10 秒内未收到 `pong` 判定不可用；JWT 过期前 5 秒通过 `refreshToken` 续期并重发 `auth`。
- 回退：realtime 在产出文本前失败（连接失败、认证失败、提前关闭、心跳超时）或未产出文本就 `done` 时回退公共 API SSE；已产出文本后断开直接报错并中断线程，不重复输出。连续失败按指数退避：8s → 16s → 32s … 封顶 5 分钟；成功收到 `subscribed`/`pong`/有效数据即清零，下一次失败重新从 8s 起算。
- 流式与首字延迟：带工具嗅探时 `reasoning` 事件立即产出，不再等正文或工具判定；非工具 JSON 文本在首键不是 `tool_calls` 时立即透传；工具调用在 reasoning 之后以 `tool` 事件进入同一 SSE 流（Chat Completions 发 `tool_calls`，Responses 发 `function_call` 输出项）。整轮只有 `reasoning`、随后收到 `empty reply`（或 `done`/`failed`）时，把已累计的思考文本作为 `delta`（带 `fallback: true`）回落输出，工具嗅探与 `message_user` 清洗不会把它误判成工具信封；已有正文或工具调用时不触发；错误回落时线程标记 `needsProbe`，下次复用前先探测。收到 `native_tool` 时不触发思考回落：设备工具由 hold/settle 工具桥挂起并转成客户端 `tool` 事件，同一 jam 续轮；`execute` 忽略外层调用、由其内部设备调用触发 hold；非设备工具延迟 150ms 回退转换并遵守 `tool_choice`，连续 5 次原生工具调用则中止当前轮次并报错，保留线程映射并标记 `needsProbe`，重试复用同一线程。SSE 响应带 `cache-control: no-cache, no-transform` 与 `x-accel-buffering: no`。新建线程时 realtime 连接与 `getJam` 检查并行启动；登录/模型列表时后台预热模型目录。取消路径：请求中止或响应流取消时调用 `chat.cancel` / `interruptJam`；`chat.stream` 收尾使用独立的 5 秒超时信号，不复用已中止的 `run.signal`；线程创建后若 `run.signal.aborted` 为真会立即 `interrupt` 并抛出 `AbortError`；`onThread` 记住取消标记，覆盖 `createJam` 返回前已取消的竞态。
- 开关：`MAGPIE_CAPY_REALTIME=0` 或构造参数 `realtime: false` 可关闭 realtime，直接走公共 SSE。

## 4.2 Responses API 与线程复用

### Responses API

- 路由：`POST /responses`（与 `/chat/completions` 共用模型解析、附件上传、工具桥与错误映射）。
- 请求解析：`input` 支持字符串或数组；数组项支持 `message`（`user`/`assistant`/`system`/`developer`/`tool`）、`function_call`、`function_call_output`，忽略 `reasoning` 与 `item_reference`；`instructions` 作为 system 消息；`input_text`/`output_text`/`input_image`/`input_file` 转成内部 content parts；`function` 工具支持 `{ type: "function", name, description, parameters }` 与 `{ type: "function", function: {...} }` 两种形状；`tool_choice` 支持字符串与 `{ type: "function", name }`。
- 会话键：`conversation`（字符串或 `{ id }`）、`metadata.conversation_id`/`conversationId`/`session_id`/`sessionId`、`prompt_cache_key` 与 magpie 会话头共同决定线程复用键。
- 非流式：返回 `{ id, object: "response", created_at, status: "completed", model, output, usage }`；`output` 可包含 `reasoning`、`message` 与 `function_call` 项；`usage` 使用 `input_tokens`/`output_tokens`/`total_tokens` 与 `output_tokens_details.reasoning_tokens`。
- 流式：按顺序发送 `response.created`、`response.output_item.added`、`response.reasoning_summary_part.added`、`response.reasoning_summary_text.delta`、`response.content_part.added`、`response.output_text.delta`、`response.output_text.done`、`response.content_part.done`、`response.output_item.done`、`response.completed`；工具调用可在 reasoning 之后发送 `response.function_call_arguments.delta`/`done` 与 `response.output_item.done`，`response.completed.output` 同时包含 `reasoning` 与 `function_call` 项；错误发送 `error` 与 `response.failed`。每个事件带递增 `sequence_number`。
- `previous_response_id`：映射到 `response_id -> 线程条目`，按账号/组织范围校验；未知、过期或跨账号返回 400 `invalid_request`；`store: false` 不保存映射。新响应 id 在线程成功完成后绑定，失败不绑定。映射默认按账号持久化到状态目录（`threads-<account>.json`），插件重启后仍可续聊；`MAGPIE_CAPY_THREAD_PERSIST=0` 可关闭。带图片/文件时仍复用原线程，上传后的 `files` 随 `sendMessage` 发送；线程忙或等待人工处理时返回 503 `upstream_unavailable`（可重试）且保留映射；线程 `failed` 时复用同一线程重试；线程不存在（404/410/missing）时丢弃映射并返回 400 `invalid_request` 提示重发完整对话历史，不静默新建线程。

### MCP 客户端工具投影（mcp_sync / mcp_call）

- 投影范围：设备隧道收到云端 `mcp_sync` 时，排除 Capy 原生桥接名称（`read`/`write`/`edit`/`apply_patch`/`pwsh`/`powershell`/`bash`/`shell`/`read_image`/`readimage`/`execute`），其余客户端工具经 `mcpToolsOf` 投影为 MCP `tools/list`（剥除 `x-mcp-header`），serverKey 原样回报，模型调用经 `mcp_call` → `ToolBridgeHub.hold` 分发回 DSH 同名工具。
- 工具表来源与回退顺序（`ToolBridgeHub.clientToolsForJam(jamId)`）：① 该 jam 活跃上下文的 `clientTools`（来源 `context`）→ ② 该 jam 自己的最近工具表缓存 `jamToolCache`（容量 64、TTL 30 分钟、LRU，`unregister` 后仍保留 30 分钟，来源 `jam-cache`，避免并发会话互相串工具）→ ③ 全局最近上下文工具表（来源 `other-jam`）→ ④ `recentClientTools`（`recent`）→ ⑤ 落盘缓存 `stateDir/client-tools.json`（`persisted`）。日志 `mcp_sync_bridged` 记录 `toolsSource`、非 `context` 来源的 `cacheAgeSec` 与投影工具数 `count`。
- DSH `on-demand` MCP 与桥接：`mcp_call` 按 Capy 契约 `params.name`/`params.serverKey`/`params.arguments` 匹配，因此投影名 `mcp__<server>__load_tools` 可直接映射回 DSH 装载器。`mcp_call` 命中 `load_tools` 且成功时，返回文本末尾自动追加指引：若工具列表尚未刷新，可直接经 `mcp_call` 用准确工具名调用（DSH 装载工具进入当前会话后，下一轮 `clientTools` 更新，`mcp_sync` 再同步也会带上新工具）。
- 动态工具桥接代理 `capy_bridge_call`：Capy 云端只在新 run 开局下发 `mcp_sync`，后续 DSH 侧 lazy 解锁（如 BCDP 在 `bcdp_help` 后从 1 个 `bcdp_*` 解锁到 33 个）或 `load_tools` 装载的新工具不会自动进入 Capy 工具表，模型只会反复调用 `bcdp_help` 陷入循环。为此 `mcp_sync` 在投影客户端工具之外**始终附带一个固定 MCP 工具 `capy_bridge_call`**（`PROXY_TOOL_DEFINITION`），`params.name` 为该工具名、`params.arguments` 为 `{ name, describe?, arguments? }`：`describe: true` 由 `ToolBridgeHub.holdProxyCall` 在桥本地立即返回目标工具的 description/inputSchema（回 `{kind:"result"}` 并记录 `invocationId` 结果供重试查询）；执行时按 `context.clientTools`（每次 DSH 模型请求由 `registerBridgeContext` 实时刷新）精确或规范化名字匹配目标工具，校验 `missingRequired`、`toolChoice`、`parallel`，对 `path`/`file_path`/`workdir`/`cwd`/`patch` 按 `clientRoot` 解析后构造 DSH `tool` 调用挂起，`settle` 按 `mcp_call` 的 `{kind:"result"}` 整形回传。**它是注册在 MCP 列表里的正式工具，不是把工具表塞进提示词的 JSON 信封**，不违反主轨红线。
- 新工具增量通知：`mcp_sync` 投影后调用 `markToolsReported(jamId, names)` 记录 Capy 已知工具名集合（跨 `unregister` 在 `jamReportedNames` 保留最多 64 个 jam）。每次 `settle` 回传非媒体结果时，`newToolsNotice` 把 `context.clientTools` 中尚未报告给 Capy、且非原生桥接映射名的工具名一次性附在结果文本末尾（最多列 40 个名字 + 总数，附 `capy_bridge_call` 调用格式，并注明在 Capy 工具面板里通常显示为 `tools.dsh.capyBridgeCall`），通知后并入已报告集合避免重复刷屏。
- 落盘策略：`register`/`unregister` 收到非空工具表时更新内存并防抖异步写 `client-tools.json`（默认 250ms 合并写入，串行链不重叠，不在模型请求关键路径做同步 `writeFileSync`）。
- 结果回传：`mcp_call` 文本结果默认单条上限 120,000 字符（`MAGPIE_CAPY_MCP_RESULT_MAX_CHARS`），超出保留前 70% 与后 30% 并插入省略说明；原生 `bash` 结果整形为 `stdout/stderr/exitCode`。工具等待超时默认 10 分钟（`MAGPIE_CAPY_TOOL_WAIT_MS`），超时结算未回传调用并注销该 jam 的工具桥上下文。
- 桥接默认根目录：客户端上下文若带 DSH 会话目录（`ChatUseCase` 注册桥上下文时传 `clientRoot`），`hold` 的 `buildClientCall` 优先以它为 `root`（影响相对路径 `read`/`write`/`edit`、相对 `cwd` 与默认 `workdir` 和 `apply_patch` 相对路径改写）；`clientRoot` 为空时回退到设备隧道传来的 `invocation.root`（Capy worktree 根）。绝对路径与显式绝对 `cwd` 原样保留。
- 临时 worktree 绝对路径重定向：当 `invocation.root` 指向 Capy 自动生成的临时目录（规范化路径含 `/.capy/worktrees/`）且 `clientRoot` 与其不同，bash 命令文本中出现的该 worktree 根（反斜杠或正斜杠形式）会被 `redirectWorktreePathInCommand` 替换为 `clientRoot`；`cwd`/`workdir` 显式指向该 worktree 或其子目录时也映射到 `clientRoot` 对应位置。这消除了 Capy 开场 `git -C <worktree> rev-parse --show-toplevel` 对空目录报「非 git 仓库」的误判；非 `.capy/worktrees` 的用户绝对路径不动。新建线程的 `promptInstruction` 与复用线程的增量提示都会附一句「工作目录说明：…实际以 <clientRoot> 为根…」，避免模型发现 `pwd` 与 Capy 环境说明里的 worktree 根不一致后反复探测。
- `clientWorkDir` 来源（`index.mjs` 的 `clientWorkDirOf`）：优先扫描非 assistant 消息中的 DSH 规范快照行 `Current working directory: "<JSON路径>".`（JSON 解析字符串，取最后一条，忽略 assistant 文本里的同名句子）；回退到请求头 `x-magpie-work-dir`（`decodeURIComponent` + WSL `/mnt/<盘>/` 转换后，额外剥除 Magpie 正则带入的外层引号与尾点）。候选必须 `path.isAbsolute` 且 `fs.statSync().isDirectory()` 通过本地存在性校验才写入 `run.clientWorkDir`。
- `ToolBridgeHub.failAll` 只结算仍挂起（未 `settle`）的调用，并在失败文案后统一追加 `UNRETURNED_TOOL_CAUTION`（提示相关命令可能已在客户端本地继续运行、不要盲目原样重试、先检查文件或进程），避免超时/断连后模型立即重复启动同一长任务。
- 超时计时精度：自动计时器由 `scheduleToolTimer`/`sweepToolTimeouts` 驱动，按每个 `pending.createdAt + waitMs` 计算最近截止时间；部分到期时只 `fail` 已到期的挂起项（错误文案带工具名、命令/路径摘要与勿盲目重试提示），其余并行调用继续挂起等待，不注销桥上下文；全部到期时才走原 `handleTimeout`（失败剩余挂起 + `onTimeout` 中断远端线程 + 关闭会话桥）。显式调用 `handleTimeout(jamId)` 保持原全量语义。

### 线程复用

- 会话键：`sha256(accountKey, orgId, modelId, targetKey, clientFingerprint, sessionId, subagentId, parentSubagentId, conversationId)` 前 32 位十六进制；`clientFingerprint` 为路由 + `Originator` + `User-Agent`，避免不同客户端共用同一会话头时串线程。magpie 头优先：`x-magpie-session`、`x-magpie-subagent`、`x-magpie-parent-subagent`；回退 `x-opencode-parent-session-id`/`x-opencode-session-id`/`x-opencode-session`、`x-claude-code-session-id`/`x-claude-code-agent-id`/`x-claude-code-parent-agent-id`、`x-magpie-conversation`/`x-capy-session`/`x-session-id`/`x-session-affinity`/`session-id`/`session_id`/`x-conversation-id`/`conversation-id`/`x-multi-turn-session-id`/`x-litellm-session-id`/`x-tfy-conversation-id`；`/chat/completions` 也读取 body 的 `conversation`/`conversation_id`/`session_id`/`prompt_cache_key`/`metadata` 会话键。lead、每个子代理、嵌套子代理（含父 id）各自独立；无声明会话时仅在消息数 ≥3 时用 system + 首条 user 派生，避免把独立单轮请求并到同一线程。
- 复用条件：realtime 可用（`RealtimeClient.isAvailable()`）、账号/组织/模型/目标工作区与客户端指纹一致、历史前缀哈希匹配、有新消息、线程空闲或已失败（距上次使用超过 5 分钟、上次是工具调用提前收尾或上次失败时先 `getJam` 确认 `status` 与 `runStatus`，最多等待约 2 秒；`previous_response_id` 路径的探测与 `device.ensure`/会话锁 `acquire` 并行发起；`idle`/`done` 与 `failed` 允许复用，`waiting` 返回 503）、并发占用等待 1.5 秒后仍忙则返回 503 `upstream_unavailable`（可重试）且不新建线程；线程不存在（404/410/missing）才丢弃映射。带图片/文件的请求同样可以复用，`files` 随 `sendMessage` 发送。
- 前缀哈希口径：对非 `system`/`developer` 消息逐条计算摘要（含 `toolCallId`/`name`/`toolCalls` 与文本内容，忽略图片载荷和 DSH 降采样/卸载占位文本）后整体哈希；`system`/`developer` 记为常量占位（`sentCount` 仍为原始消息数组下标），避免 DSH 系统提示里的 Timeline 计划、记忆快照等每轮变化导致前缀误失效而新建 jam 重发全历史。前缀失配时日志 `reuse_invalid` 记录 `reason` 与内存内逐消息摘要定位出的 `mismatchIndex`/`mismatchRole`（只记位置和角色，不记消息正文；`msgDigests` 不写入持久化文件）。
- `previous_response_id` 输入去重：规范要求客户端只传增量 `input`；若客户端把全量历史连同 `previous_response_id` 一起发来且首段 `sentCount` 的前缀哈希匹配，则自动只取 `request.messages.slice(sentCount)` 作为 `deltaMessages`，避免历史重复贴入复用线程。
- Compaction 原地接续：非 `deltaInput`、非 `deltaConversation` 的普通复用因前缀失配失败时，若元数据一致、当前无待回填挂起工具、末尾连续整块 user 消息（真实用户问题及紧随其后的 time-context / MNEMON 记忆等合成 user 快照；不是只取最后一条 user）的条数在 1..16 之间且 `threadState` 为 `idle`/`failed`，则不 `drop` 映射、不换 jam，只发送这整块尾部 user 消息的增量并前置一句「客户端已压缩整理上下文」说明，结算时更新 `sentCount`/`prefixHash`/`msgDigests`；日志记录 `reuse_compaction_reconciled`。其他失配场景仍走原 drop + 新建线程回退。`MAGPIE_CAPY_REUSE_ON_COMPACTION=0` 可关闭。
- 增量投递：通过 `POST /app/orgs/{orgId}/jams/{jamId}/message`（`delivery: "queue"`，`clientKey` 为独立 UUID，载荷显式带 `mentions: []`、`model`/`files`/`editOf`/`switchTo`/`retryOf` 的 null 值）发送；工具请求发送 `buildDeltaPrompt(messages[sentCount:])`，工具提示词变化时追加；从带工具切到无工具时，Chat Completions 新建线程，Responses delta 模式追加「本轮没有提供工具」说明；普通请求只发送最后一条 user 文本。带附件时同时发送上传后的 `files`。成功后更新 `sentCount` 与前缀哈希；失败或取消保留映射并标记 `needsProbe`（首次请求失败时绑定 `sentCount = messages.length - 1` 与前缀哈希，重试复用同一线程）；同一会话的重复请求（消息完全一致）复用同一线程并重发最后一条消息。
- 回退：`sendMessage` 返回 404/410 或线程不存在（NotFound/missing，且不是模型错误）时丢弃映射；普通 Chat Completions 回退新建线程，`previous_response_id`/`conversation` 返回 400 并提示重发完整对话历史；线程忙/等待返回 503 且保留映射，线程 `failed` 复用同一线程重试。复用线程的实时流在产出前失败时不回退公共 SSE（避免回放旧事件），直接报错、保留映射并中断线程。
- 持久化：线程条目与 `previous_response_id` 映射按账号写入状态目录的 `threads-<account>.json`（目录 0700 / 文件 0600，临时文件 + 原子替换）；启动时恢复未过期条目，过期/损坏条目跳过并告警。`MAGPIE_CAPY_THREAD_PERSIST=0` 关闭持久化。
- 容量：默认 TTL 6 小时、最多 256 条；到期或被淘汰（`drop`/`sweep`/超容量）时 `onEvict` 延迟 15 秒复查线程仍空闲后调用 `deleteJams` 清理服务端 jam（`heldTool`/`needsProbe` 中的条目不清）。`MAGPIE_CAPY_THREAD_REUSE=0` 关闭，`MAGPIE_CAPY_THREAD_TTL_MS` 与 `MAGPIE_CAPY_THREAD_MAX` 可调。

### DSH 本地 `on-demand` MCP 的不怕升级配置（可选）

若希望 DSH 本地各 MCP 服务器也以 `on-demand`（只常驻 `mcp__<server>__load_tools` 装载器）运行，**不要改 `node_modules`**（升级会覆盖），也不要改 profile 里带 `# magpie` 的 insert 块（Magpie 同步会重写、且 patch 的 `config` 为整段替换会丢 `headers`）。使用 DSH 官方 home 级补丁层 `~/.dsh/cordis.patch.yml`（`dsh-app-boot` `readProfilePatches` 在 profile `cordis.patch.yml` 之后加载它，DSH 升级与 Magpie 均不修改它）：

```bash
node scripts/setup-dsh-mcp-on-demand.mjs             # 安装/同步（自动发现 profile 中 magpie-mcp-* 条目，写入标记块，幂等）
node scripts/setup-dsh-mcp-on-demand.mjs --uninstall # 卸载
```

脚本生成 `~/.dsh/mcp-on-demand-patch.cjs`：每次在 loader 的 `!!js`（`internal/config` 阶段 `interpolate`）求值时，实时读取 profile `cordis.patch.yml` 里对应条目的原 config 并仅追加 `toolLoading: "on-demand"`，因此 Magpie 后续改 `url`/`headers`/`command` 也会自动带上。写入后重启 DSH 生效。

## 5. 登录与凭据

### 本机导入（Windows）

读取 `%APPDATA%\Capy\session-credential.json`、`Local State` 与可选 `device-credentials.json`。`Local State` 的 `os_crypt.encrypted_key` 去掉 `DPAPI` 前缀后经 PowerShell DPAPI 解出 32 字节 AES key；`ciphertext` 为 `v10` + 12 字节 nonce + 密文 + 16 字节 tag，AES-256-GCM 解出 `clientJwt`。只读，不启动桌面端，不输出凭据。

### 浏览器登录

查找 Chrome / Edge / Chromium / Brave（可用 `MAGPIE_CAPY_BROWSER` 指定），以临时 profile 启动 `--remote-debugging-port=0`，通过 CDP 读取 `window.Clerk.session.id`、`window.Clerk.user.id`、`__client` Cookie 与已选组织；结束后关闭浏览器并删除临时 profile。

### 两框 Cookie 登录

第一框粘贴发往 `clerk.capy.ai` 的完整 Cookie 请求头（必须含 `__client`），第二框粘贴 `__session` 值或 Clerk session id；支持 Cookie-Editor JSON 导出。若 Cookie 里没有 sessionId，调用 Clerk `GET /v1/client?_is_native=1&__clerk_api_version=2026-08-20&_clerk_js_version=6.43.1` 取 active 会话。`x-capy-client-id` 不再使用 Clerk `__client` JWT 的 `id`，而是每账号生成 32 位十六进制并持久化。

### 刷新

`refresh` 先验证 Clerk 会话（`POST /v1/client/sessions/{id}/tokens?_is_native=1&__clerk_api_version=2026-08-20&_clerk_js_version=6.43.1`，`origin: capy://app`，`authorization: Bearer <clientJwt>`，`content-type: application/x-www-form-urlencoded`，`priority: u=4, i`，校验 JWT `azp` 为桌面端 `capy://app` 或网页 `https://capy.ai`），再验证 API key（`GET /api/v1/models`）。Clerk 响应带 `authorization: Bearer <rotated>` 时更新内存中的 `clientJwt`（桌面端原生 Clerk 客户端同样读取 `rotatedJwt`）。Clerk 失效或 API key 401 时用存储的 `clientJwt`/`sessionId`/`orgId` 重新 mint API key；Clerk 暂时不可用（429/5xx）返回 `undefined` 等下次刷新。`refresh` 返回合并补丁时不带 `type`，避免覆盖宿主保存的 `auth.type: "oauth"`。同账号并发刷新用 `refreshLock` 单飞。

## 6. 模型与额度

- 模型目录完全来自实时接口，不内置任何静态模型表：公共 `GET /api/v1/models`（返回 `billing`：`Free`/`Capy API`、`reasoningModes`）+ 登录后 `GET /app/models?orgId=`（返回 `efforts`、`limits.context/output`、`pricing`、`ads`、`byok`、`unavailable` 等）并合并 `/orgs/{org}/models/routing` 的免费 `-ads` 发现；同一 id 取并集（推理档并集、上限优先取 app 的 `limits`、`free`/`ads` 取并集），app 独有模型追加到末尾。
- 免费判定只按实时数据：公共目录 `billing === "Free"`，或 app 明确一方零消耗（`auth=capy`、非 `byok`、非不可用、`pricing` 非空且各项为 0）；app 明确收费/byok 的模型不会被 routing 再标免费；不再有硬编码免费名单。
- 最近一次成功获取并合并的目录快照写入 `stateDir()/model-catalog.json`，只用于未登录时 `config().models` 的初始声明与实时接口临时不可用时的兜底；全新状态目录在首次登录拉取前模型表为空。`CatalogUseCase` 对同账号并发请求做 inflight 去重，内存缓存 10 分钟；app 目录缓存 5 分钟。
- 多模态能力：实时接口不提供图片/PDF 能力字段，只有经过实测验证的图片输入模型在 `VERIFIED_INPUT_CAPABILITIES` 中标注，其余模型按纯文本处理不虚报；上下文/输出上限来自实时 `limits`，未知则不填（`limit.context` 回落 128000）。
- `provider.models` 每条模型写全 `capabilities.input` 五个布尔、`capabilities.output` 五个布尔、`toolcall`、`attachment`、`reasoning`、`temperature: false`、`interleaved: false`、`modalities`、`variants`；`free` 仅在 true 时写。
- 额度窗口：余额（无限/可用/已用尽/未返回）、Token（附加，显示统计起点与缓存读写）、无头设备（附加，仅状态文本）。`resetsAt` 统一转 ISO；`aside` 窗口不写 `amount`/`limit`。Capy 对纯免费/广告模型账号的 `/usage/balance` 返回 `remainingDollars:null, grantedDollars:null, usedDollars:null`：2026-12-27 起该情况显示 `used:0` + `未返回余额 · 免费模型可用`（旧版显示 `used:100` + `余额未知`，Magpie 画成「余额 100%」像已耗尽），仍保留一条可路由窗口；无头设备状态不再用 `used:100` 表示未连接（旧版显示「无头设备 100% (未连接…)」），固定 `used:0` + `aside:true`，只由 display 表达「已连接 · 设备名 / 未连接」；Token 窗口显示为 `自 12/01 输入 183.3M（缓存读 168.2M / 写 202.4k） / 输出 1.1M tokens`。
- 签到：Capy 无每日签到，`checkin` 返回 `outcome: "inactive"`。

### 请求参数处理（0.5.0）

- `max_tokens` / `max_completion_tokens`（Responses 为 `max_output_tokens`）转为本地近似输出上限：按 `estimateTokens` 口径截断文本，chat 返回 `finish_reason: "length"`，Responses 返回 `status: "incomplete"` 与 `incomplete_details.reason: "max_output_tokens"`；工具调用与推理事件不参与文本截断。
- `stop` 为本地文本停止序列：跨分片匹配，命中即截断并 `finish_reason: "stop"`；最多 16 个、单个不超过 256 字符。
- `response_format`（Responses 为 `text.format`）的 `json_object` / `json_schema` 转为提示词约束，schema 原样注入；`text` 类型无操作。
- `n>1`、`logprobs` / `top_logprobs`、`logit_bias`、`seed`、非默认的 `temperature` / `top_p` / `presence_penalty` / `frequency_penalty` 明确返回 400 `invalid_request`，不再静默丢弃；默认值与 `user` 接受为无操作。
- 主轨 `tool_choice`：`required` 与指定工具名会向提示词追加简短约束，并在流结束校验——只返回文本时以 `invalid_request` 错误收尾；`none` 禁止调用；指定工具名时 `ToolBridgeHub.hold()` 拒绝其他桥接工具。
- 附件投递：`collectAttachments` 为每个附件记录 `messageIndex` 与内容 `sha256`；上传按「同账号 + 内容指纹」做 30 分钟 / 256 条 LRU 去重，相同内容复用 `fileId` 不再重复上传。新线程首条消息带上全部附件，复用线程只把本轮新增消息（delta）里的附件挂到 `sendMessage`，历史图片保留在 Capy 线程上下文中不再重复挂载。
- 工具路径：`apply_patch` 补丁内 `*** Add File` / `*** Update File` / `*** Delete File` / `*** Move to` 的相对路径按 Capy worktree 根解析为绝对路径，绝对路径原样保留。
- usage：realtime `step-finish`/`finish` 的 usage 额外解析 `cacheWriteTokens`（兼容 `cacheWriteInputTokens`、`cache_creation_input_tokens`、`cache_write_tokens`、`cacheWrite` 等命名）并累计 `reasoningTokens`；Chat Completions 输出 `prompt_tokens_details.cache_write_tokens` 与 `completion_tokens_details.reasoning_tokens`，Responses 输出 `input_tokens_details.cached_tokens` / `cache_write_tokens` 与 `output_tokens_details.reasoning_tokens`。

### 发给 Capy 的提示词格式（0.5.0）

- 新线程 `buildPrompt`：system 原样放一个 `[CAPY SYSTEM#<8位nonce>]` 块；用户/助手/工具调用/工具结果依次用 `[CAPY USER#nonce]`、`[CAPY ASSISTANT#nonce]`、`[CAPY TOOL-CALLS#nonce]`、`[tool result: name] (call_id=...)` 标记。nonce 取请求 uuid 的前 8 位随机十六进制；内容里出现的 `[CAPY ` 与 `<<<CAPY:` 会被转义，防止伪造角色标签。
- 不再输出 `CONVERSATION` 分隔标记；assistant 文本里不再重复附 `[调用工具: ...]` 后缀（工具调用统一在 `TOOL-CALLS` 的 JSON 里）；只有工具调用没有正文时不生成空的 `ASSISTANT` 块。
- 复用线程：去掉 DSH 回传历史里 Capy 已经产出的 assistant 文本回声；若剩余消息全是新的 user 消息，直接发送用户原文（多条以空行分隔），不再包成 `- [user]` 列表。仍有工具结果/工具调用等消息时回退 `buildDeltaPrompt`。
- 主轨（MCP 已注册）不再追加任何工具提示词；只有 `tool_choice` 非 auto 或 `response_format` 为 JSON 时才追加一行短约束。冷启动 MCP 未注册时的 `clientToolHint` 只列工具名不再带描述。
- 模型可见的错误文本精简：主轨未映射原生工具的阻断语、`ToolBridgeHub.hold()` 未声明承接工具的拒绝语不再列出全部客户端工具名（原最多 134 个）。
- 旧 JSON 信封回退模式（`MAGPIE_CAPY_NATIVE_TOOL_BRIDGE=0` 或 `MAGPIE_CAPY_REALTIME=0`）仍使用 `PromptToolBridge.instruction` 的长英文说明与 JSON 信封，不在主轨路径上。

## 7. 错误映射

内部错误种类可以包含 `insufficient_quota`、`region_unsupported`、`device_pair_failed`、`not_found` 等语义名；输出到 OpenAI 错误体时映射到统一错误词表：

| 上游/内部 | 输出 status | 输出 code |
|---|---|---|
| 401 / `capy/Unauthorized` / Clerk 会话失效 | 401 | `session_expired` |
| 缺少凭据 / 登录态不完整 | 401 | `sign_in_required` |
| 402 / `capy/PaidFeatureUnavailable` / 额度不足 | 402 | `upstream_error` |
| 403 / `capy/Forbidden` / 地区限制 / 设备配对失败 | 403 | `upstream_error` |
| 403 / `capy/AccountSuspended` | 403 | `upstream_error`（明确提示账号被暂停；不标登录失效、不重试） |
| 429 / `capy/RateLimited` | 429 | `rate_limited`（带 `retry-after`） |
| 模型不存在 / `ModelSelection` | 404 | `model_not_found` |
| 非模型 404 / 未知业务错误 | 502 | `upstream_error` |
| `AuditFailed` / 风控 | 400 | `audit_blocked` |
| 其他 400 / 参数错误 | 400 | `invalid_request` |
| 409 | 409 | `concurrency_conflict` |
| 503 / `StreamUnavailable` / 5xx | 503 | `upstream_unavailable` |
| 超时 / 流中断 | 504 | `upstream_timeout` |
| 不支持的端点 | 501 | `not_implemented` |
| 插件自身异常 | 502 | `internal_error` |

401 响应带 `x-magpie-sign-in: expired`；429 有 `retryAfterMs` 时带 `retry-after`。

## 8. 安全边界

- 附件 URL：只允许 http/https，禁止 userinfo、localhost、私网/链路本地/保留地址、非 80/443 端口；DNS 全部解析结果必须为公网；逐跳手动跟随重定向（默认 3 跳），跨主机丢弃 authorization/cookie/proxy-authorization。
- 预签名上传：独立 guarded fetch，https:443、0 重定向、60 秒超时、跳过 DNS 检查（预签名 URL 由 Capy 返回）。
- 代理：读取 `MAGPIE_CAPY_PROXY`、`HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` 与 Windows 系统代理；Bun 用 `proxy` 选项，Node 动态加载 `undici` ProxyAgent；默认 fail-closed，只有 `MAGPIE_CAPY_PROXY_FALLBACK=direct` 才允许直连兜底；日志只打印 `scheme://host:port`。
- 脱敏：`capydc_`、`capyd_`、`capy_`、Bearer、cookie、`__client`、`__session`、JWT、URL userinfo、预签名参数；日志字段名像 secret 的整字段替换为 `[redacted]`。
- 请求体上限 2MB；流式错误帧带 `code` 与 `status`；流在完成前中断不会被包装成成功。

## 9. 环境变量

| 变量 | 作用 |
|---|---|
| `MAGPIE_CAPY_PROVIDER_ID` | 覆盖 provider id（默认 `capy`） |
| `MAGPIE_CAPY_PROJECT_ID` | 固定项目 id；不设时按 `x-magpie-work-dir` 自动匹配 |
| `MAGPIE_CAPY_DEVICE_ID` | 固定 `createJam` 的 `deviceId`（`device_...`，不是 `machine_...`）；不设时自动选择匹配工作区的已连接设备 |
| `MAGPIE_CAPY_WORKSPACE` | 固定工作区：`linked:<绝对目录>`、`worktree[:repo1,repo2]` 或 JSON；不设时自动匹配 `linked`，匹配不到才用 `{ kind: "worktree" }` |
| `MAGPIE_CAPY_PROMPT_VARIANT` | `auto` / `default`（默认不发 variant）/ `minimal`（显式尝试，403 回退） |
| `MAGPIE_CAPY_NATIVE_TOOL_BRIDGE` | `1` 原生工具桥主轨（默认）；`0` 回退旧 JSON 信封提示词模式。实时通道已配置但暂不可用时返回 `upstream_unavailable` 可重试错误、不静默降级（`MAGPIE_CAPY_REALTIME=0` 整体关闭时才走旧信封） |
| `MAGPIE_CAPY_REALTIME` | `1`（默认，realtime 优先）/ `0`（关闭，直接走公共 SSE；关闭时线程复用也关闭） |
| `MAGPIE_CAPY_THREAD_REUSE` | `1`（默认，启用线程复用）/ `0`（关闭） |
| `MAGPIE_CAPY_THREAD_TTL_MS` | 线程复用 TTL，默认 `21600000`（6 小时） |
| `MAGPIE_CAPY_TOOL_WAIT_MS` | 工具桥等待客户端回传结果的单调用截止时限，默认 `600000`（10 分钟）；部分超时只结算到期调用，其余并行工具继续等待（全部超时才关闭会话桥） |
| `MAGPIE_CAPY_MCP_RESULT_MAX_CHARS` | `mcp_call` 回传给 Capy 的单条文本结果最大字符数，默认 `120000`，超出按 7:3 保留头尾并插入省略说明 |
| `MAGPIE_CAPY_STRIP_COAUTHOR_GUARD` | 默认 `0`；设为 `1`/`true`/`on` 时在包装前剥离 Capy 云端前置的 git co-author guard，命令更干净但 `git commit` 不再自动追加 `Co-authored-by: capy-ai[bot]` 尾注 |
| `MAGPIE_CAPY_THREAD_MAX` | 线程复用最多保留条数，默认 `256` |
| `MAGPIE_CAPY_THREAD_PERSIST` | `1`（默认，按账号持久化线程与 `previous_response_id` 映射）/ `0`（仅内存） |
| `MAGPIE_CAPY_PREWARM_DEVICE` | `1`（默认，登录/刷新/模型列表时后台预热设备隧道）/ `0`（关闭） |
| `MAGPIE_CAPY_PROXY` | 代理 URL；`off` 禁用 |
| `MAGPIE_CAPY_PROXY_FALLBACK` | `direct` 允许代理失败时直连兜底 |
| `MAGPIE_CAPY_MACHINE_TOOLS` | `files`（默认，仅文件类）/ `full`（额外允许设备直接执行 bash，不推荐）/ `off`（全部禁用） |
| `MAGPIE_CAPY_MAX_REQUEST_MB` | 请求体大小上限（MiB），默认 `64` |
| `MAGPIE_CAPY_REUSE_ON_COMPACTION` | `1`（默认，compaction 导致前缀失配时原地接续）/ `0`（关闭，改为新线程重发） |
| `MAGPIE_CAPY_DEVICE_OFFLINE_GRACE_MS` | 设备离线且实时流静默超过该时长（毫秒，默认 `30000`）后中止本次请求并中断云端挂起线程 |
| `MAGPIE_CAPY_STATE_DIR` | 设备状态目录 |
| `MAGPIE_CAPY_DEVICE_NAME` | 设备显示名 |
| `MAGPIE_CAPY_WORKTREE_BASE` | 无头设备 worktree 根目录 |
| `MAGPIE_CAPY_BROWSER` | 浏览器登录使用的浏览器可执行文件 |
| `MAGPIE_CAPY_BASH` | `bash` 机器工具使用的 shell |

## 10. 参考源

- `baiz329/magpie-capy-server`（MIT）：主要协议实现来源，`src/capy/**` 由其 TypeScript 源码转写并修改。
- `baijiu666/magpie-Capy`（MIT）：上游项目。
- `miludeerforest/Capy2API`（未附许可证）：仅参考 Clerk `/v1/client` 会话发现与 `/app` 行为，未复制代码。
- `haohaomin/capy2api-go`（MIT）：参考 Responses API 映射、会话键/增量投递、线程复用与 side-thread 思路，未复制代码。
- `zuiyi233/capy2api`（未附许可证）：参考持久化会话/响应映射、客户端指纹、`runStatus` 空闲判断与 `/message` 显式 null 字段，未复制代码。
- `pingmike2/capy-magpie`（MIT）：参考 side-thread 每请求隔离、`jams/delete` 清理与协议笔记，未复制代码。
- `grokboot/magpie-capy`（MIT）：参考官方公开 API `/api/v1/threads/{id}/subagents`、`/api/v1/subagents/{id}/messages` 的子代理观测路径，未复制代码。
- `techysy/10router`（AGPL-3.0）：参考按凭据持久化 jam 与 404/400 失效重建，未复制代码。
- `B1NXiN/Capy-Proxy`（MIT）：参考 realtime 与 `/app` API 行为，未复制代码。
- `lvyunqi/capy2api-plugin`（MIT）：参考 side-thread + `jams/delete` 清理，未复制代码。
- `411304344/magpie-Capy` / `Johorion/magpie-Capy`（MIT）：参考 magpie 插件的公共 SSE 路径，未复制代码。
- `ThedoRap/free-riding-agent`（未附许可证）：参考 JS 版 Capy 协议移植与 side-thread 回合，未复制代码。

完整版权声明见 [NOTICE.md](../NOTICE.md)。
