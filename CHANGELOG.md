# 更新记录

> 每个版本一节，**一条一行**，说用户能感知的变化。
> 每个版本记录新增、修复与升级注意；历史条目保留当时名称。

## 0.4.2 — 2026-12-26

**品牌独立、模板残留清理，以及 DSH 长会话/大图/并行工具链的一批修复（PR #2）**

- 更名与换标：显示名改为「豚桥 CapyBridge 社区版」，启用原创「桥拱 + 加号」SVG 图标；不再沿用上游的「Capy Desktop 助手」与橙色 C。provider id `capy`、环境变量与协议头保持兼容。
- 清理 28 个上游模板孤儿模块、对应模板测试、examples、模板脚手架/评分/发布脚本与无关大文档；包发布面收缩为运行时与许可证/README/CHANGELOG/internals；新增本项目自己的轻量门禁。
- 修复 Capy 原生 `read` 读图片被映射到纯文本 read 的问题：命中 png/jpg/jpeg/webp/gif 且客户端声明 `read_image` 时改走 DSH `read_image`，并把回传图片还原成 Capy `kind:"media"` 结果。
- 修复设备隧道响应体单帧超过 64KB 导致大图/长输出被 Capy 服务端判协议违规（模型侧 machine server 404）：按 65536 字节分帧。
- 修复 `recoverStaleHeldTool` 被 `entry.busy` 守卫堵死导致重载后持续 503；修复并行工具调用后到被误 fail；前缀哈希忽略 DSH 图片降采样/卸载占位，线程复用不再反复换 jam。
- 去掉插件自带的 200 条 messages 上限；请求体上限从 2MiB 放宽到默认 64MiB（`MAGPIE_CAPY_MAX_REQUEST_MB` 可调）。
- 修复主轨未桥接原生工具不计入熔断导致反复重试/30s 挂起；`parallel_tool_calls` 现被两协议正确解析；工具参数上限学习只认明确错误文本，不再把成功输出里的普通文字当约束。
- 修复动态发现的免费模型只在列表可见、实际请求仍按静态快照解析的问题；app 明确收费/byok 的模型不再被 routing 或静态兜底洗白成免费。
- 防封加固：Retry-After 超过客户端等待上限时直接返回 429 不再截断后提前重发；threadState 不再把 429/401/403 吞成 busy 重试 10 次；直连附件恢复 DNS 解析校验；脱敏规则补 X-Api-Key/AWS 等环境变量与 Windows 用户路径，machine_audit 记录先脱敏；新铸造 API key 标签改为 CapyBridge。
- 浏览器登录继承同一代理（Chromium `--proxy-server`），登录页与 API/WS 不再出现出口 IP 跳变。
- 统一客户端画像：版本探测成功后同步更新所有 HTTP/Clerk/公共 API/realtime/设备隧道的 UA 与 clientVersion，避免同进程多版本分裂。
- DSH 独有工具（glob/grep/todo/skill/web_search 等）优先走已注册的 `dsh__*` 原生 MCP 工具；仅当 MCP 尚未注册/不可用时才退回客户端工具 JSON 信封；未桥接原生工具仍会触发熔断。
- MCP 原生化第一步：设备隧道实现 `mcp_sync`，把 DSH 客户端工具表投影成 MCP `tools/list`（name/description/inputSchema）回报给 Capy；`mcp_call` 兼容 `serverKey` 前缀命名并映射回 DSH 同名工具，DSH 工具可像 Capy 原生 MCP 工具一样被模型调用（需在 Capy 项目 MCP 设置中登记一个 server 条目触发云端下发）。
- 模型能力改为按已验证元数据声明：1214 声明图片与 1M 上下文、PDF 不再虚报；未知模型默认 128K 上下文、不假装多模态。
- 模型目录改为完全实时获取：删除 62 条静态模型快照与硬编码免费/能力表，公共 `/api/v1/models`（billing/reasoningModes）与登录后的 `/app/models`（efforts/limits/pricing/ads）合并并叠加 routing 免费发现；免费只按实时 `billing === "Free"` 或 app 一方零消耗定价判定，app 明确收费/byok 的模型不再被洗白；最近一次成功目录落盘 `model-catalog.json` 仅作未登录初始声明与接口临时不可用兜底；仅保留两个实测支持图片的模型能力标记，其余按纯文本。
- 主轨 `tool_choice`：`required` 与指定工具名向提示词追加简短约束，并在流结束时校验（只返回文本则以 `invalid_request` 报错）；`none` 禁止调用；指定工具名时桥拒绝其他工具。
- 请求参数不再静默丢弃：`max_tokens`/`max_completion_tokens`/`max_output_tokens` 做本地近似输出上限（`finish_reason: "length"` / Responses `incomplete`）；`stop` 本地跨分片截断；`response_format` 的 `json_object`/`json_schema` 转提示词约束；`n>1`/`logprobs`/`logit_bias`/`seed`/非默认采样参数明确 400。
- 附件不再每轮重复上传：按内容 sha256 做 30 分钟/256 条 LRU 上传去重；新线程带全部附件，复用线程只把本轮新增消息的附件挂到 `sendMessage`。
- `apply_patch` 补丁内的相对路径按 Capy worktree 根解析为绝对路径。
- usage 补齐 `cache_write_tokens` 与 `reasoning_tokens`（Chat Completions `prompt_tokens_details`/`completion_tokens_details`，Responses `input_tokens_details`/`output_tokens_details`）。
- 实时连接连续失败改为指数退避（8s → 16s → … 封顶 5 分钟），成功收到 subscribed/pong/数据后清零。
- 精简发给 Capy 的提示词：角色标签改为 `[CAPY USER#8位nonce]` 紧凑格式（去 UUID 重复、去 `CONVERSATION` 标记、去 assistant 文本里的 `[调用工具]` 后缀）；复用线程新用户消息直接发原文，不再附带被截断的 assistant 回声与列表包装；主轨未映射工具阻断语/hold 拒绝语不再列出全部客户端工具名，冷启动提示只留工具名。
- 线程前缀哈希不再纳入 `system`/`developer` 消息（DSH 系统提示里的 Timeline 计划、记忆快照等每轮变化不再导致复用失效、新建 jam 重发全历史）；`reuse_invalid` 日志记录失配原因与内存内首个不一致消息下标/角色（不含正文）。
- 线程复用默认 TTL 从 30 分钟延长到 6 小时（`MAGPIE_CAPY_THREAD_TTL_MS` 可调），减少短间隔闲置后 `deleteJams` 清理服务端线程导致的整段重发；状态探测间隔放宽到 5 分钟，`previous_response_id` 路径的探测与 `device.ensure`/会话锁并行发起。
- `mcp_sync` 在非活跃 jam 上下文回退时优先使用最近使用的工具表（跨 `unregister` 保留），`client-tools.json` 改为防抖异步落盘并在卸载/桥关闭时刷新，日志 `mcp_sync_bridged` 增加 `toolsSource`/`cacheAgeSec` 与工具计数。
- `mcp_call` 桥接回传给 Capy 的单条文本结果默认上限 12 万字符（`MAGPIE_CAPY_MCP_RESULT_MAX_CHARS` 可调），超出保留头尾并标注省略；工具等待超时（`MAGPIE_CAPY_TOOL_WAIT_MS`）默认 10 分钟可配置。
- 桌面版本探测修复 manifest 与下载页共用 6 秒超时导致第二个请求立即 abort 的问题（各自独立超时），最近一次探测成功的版本持久化到 `desktop-version.json`，重启后优先按上次已知版本发 UA 并后台刷新。
- 修复桥接命令/相对路径默认落到 Capy 空 worktree 的问题：工具桥默认根目录改为优先使用客户端会话目录（从 DSH 工作目录快照 JSON 行精确提取并校验本地存在目录，`x-magpie-work-dir` 兼容 Magpie 抓入引号/尾点的清洗作为兜底；绝对路径与显式 cwd 不变）。
- 工具桥挂起调用被失败/超时/关闭结算时（`failAll`）统一附加「命令可能已在客户端本地继续运行，不要盲目原样重试，先检查文件或进程」提示，降低幽灵重跑概率。
- `mcp_sync` 工具表改为按 jam 隔离回退（当前 jam 上下文 → 该 jam 30 分钟缓存 → 其他活跃上下文 → 最近/落盘缓存），并发会话之间不再互相串用工具表；修正日志 `toolsSource` 与 `cacheAgeSec` 对应关系。Capy 调 `load_tools` 的返回结果会附指引：列表未刷新时可直接按准确工具名经 `mcp_call` 调用。
- 工具桥自动超时改为按各挂起调用的截止时间分别判断：部分超时只结算到期项（错误带命令/路径摘要），其余并行工具继续等待且保留桥上下文；全部超时才走原中断逻辑。显式 `handleTimeout` 行为不变。
- 新增 `scripts/setup-dsh-mcp-on-demand.mjs`：用 DSH 官方 home 级 `~/.dsh/cordis.patch.yml` 补丁为 Magpie MCP 配置 `on-demand`，实时继承 Magpie 最新 config、不写 `node_modules`、不怕 DSH 升级与 Magpie 同步覆盖。
- 根治 Capy 工具列表开局同步后冻结导致的死循环（真实复现：BCDP 在 `bcdp_help` 后已在 DSH 本地从 1 个 `bcdp_*` 解锁到 33 个，Capy 云端未再收到 `mcp_sync`，模型反复调 `bcdp_help` 30 余次）：`mcp_sync` 常驻投影桥接代理 MCP 工具 `capy_bridge_call`（支持 `describe` 查参数与按名执行任意当前 `clientTools`），并在工具结果里增量通知新解锁/新装载工具名单。MCP `load_tools` 与 BCDP lazy 在 Capy 侧均可直接使用。Capy 对 `mcp_call` 的官方参数结构 `{orgId,jamId,serverKey,launchDigest,name,arguments}` 已核对兼容。
- Capy 临时 worktree（`/.capy/worktrees/`）绝对路径在桥接 bash 命令和 `cwd` 中映射到 `clientRoot`，消除开场探测 `git -C <worktree> rev-parse` 误报「非 git 仓库」。
- 修复 `/responses` + `previous_response_id` 在客户端传全量历史时重复投递历史的问题（前缀匹配已发部分则只取增量）；新增 compaction 历史裁剪导致前缀失配时的原地接续（线程空闲且无挂起工具时保留原 jam、只发最新回合并附说明，可用 `MAGPIE_CAPY_REUSE_ON_COMPACTION=0` 关闭）。
- 修复无头设备隧道在已建连后断开却不再自动重连的缺陷（`close` 处理器在 `readyResolve` 已清空时提前 return，跳过了 `scheduleReconnect()`）：此后断线会按 2s→4s→…→30s 退避重连，并记录 `capy device tunnel closed` / `device_tunnel_reconnected` 日志；另加心跳自检，25 秒收不到云端任何控制帧就主动关闭重连，防止代理静默断开造成的 TCP 半开。
- 修复 Capy 判定设备掉线后把线程挂起导致 DSH 请求无限等待的问题（实测 `session-7b626035` 挂 11 分钟直到用户手动取消、网关记 499）：设备确认离线且实时流也静默超过 30 秒（`MAGPIE_CAPY_DEVICE_OFFLINE_GRACE_MS` 可调）后，插件主动以明确错误结束本次请求并中断云端挂起线程；设备在线或只是模型回复慢不会误判。
- 额度卡片可读性：Capy 对纯免费/广告模型账号的 `/usage/balance` 返回全空金额字段（实测 `remainingDollars:null, grantedDollars:null, usedDollars:null`），旧版画成「余额 100% (余额未知)」像余额耗尽；改为 `used:0` + `未返回余额 · 免费模型可用`（仍保留可路由窗口）。无头设备未连接不再显示「无头设备 100% (未连接…)」，固定 `used:0` + `aside:true`，只显示「已连接 · 设备名 / 未连接（点击对话后自动连接）」。
- 「Token」额度窗口扩展为显示统计起点与缓存读写（实测 `from=2026-12-01`，显示如 `自 12/01 输入 183.3M（缓存读 168.2M / 写 202.4k） / 输出 1.1M tokens`）。
- 品牌调整：供应商显示名改为 `Capy`；插件名（`package.json` `magpie.name` / `registry-entry.json`）改为 `CapyBridge`（仅保留原「豚桥 CapyBridge 社区版」中的英文部分）；图标改用 Capy 桌面端原生图标 `resources/icon.png`（512×512 PNG，原样内嵌为 PNG data URI，副本 `assets/capy-icon.png`），替换原「桥拱 + 加号」SVG。`magpie.icon` 与 `index.mjs` 的 `ICON` 保持一致。
- 修复 compaction 对账把真实用户问题截掉的缺陷（实测 `session-d25f57bf` 第 2 轮「bcdp浏览器可以正常使用吗」被答成上一轮自检完成总结）：`reuse_compaction_reconciled` 原先用 `findLastIndex(role==="user")` 只取最后一条，而 DSH 会在真实问题后追加 time-context、MNEMON 记忆等合成 user 快照，导致只把记忆快照发给 Capy；现改为取末尾连续整块 user 消息（真实问题 + 快照）。新增回归测试覆盖。
- 桥接提示补充：新建与复用线程的提示词都带「工作目录说明」（实际根是 DSH clientRoot，Capy 环境说明里的临时 worktree 根在桥接执行时已重定向）；`newToolsNotice` 的 `capy_bridge_call` 提示同时注明在 Capy 工具面板里通常显示为 `tools.dsh.capyBridgeCall`。

## 0.4.1 — 2026-12-26

**修复真实 DSH 工具链中的会话锁卡死与参数错误死循环（PR #1，含 3 轮独立审查加固）**

- 修复流式编码器在 `done` / `tool` / `error` 终止时未调用 `iterator.return()` 导致会话锁永久卡住、连续 503「会话正在处理中」的根因；`passthroughStream` / `guardRegionRefusalStream` / `clampToolCallStream` 全部转发 `return()`。
- 修复 `heldTool` 僵死自愈路径的空指针与误杀在途请求竞态：仅在 `!entry.busy && !toolBridge.hasPending(jamId)` 时自愈，先安全解绑再清理桥上下文。
- 新增错误文本驱动的工具参数上限学习与重复超限自动夹紧（兼容 Chat Completions 与 Responses API；只学明确报错句式，不写死任何客户端常量），打断 `read.limit > 20000` 死循环。
- 补回流式工具调用路径的真实 usage 补拉；地区拒绝假正文拦截覆盖 `final` 事件。
- 远程附件下载与 WebSocket 统一走同一代理出口；Magpie Bun 运行时下 WS 代理适配失败即 fail-closed，杜绝直连暴露本机 IP。
- 免费模型目录两源全失败时不再用空结果覆盖缓存；`owned_jam_cleaned` 增加 `heldTool`/`needsProbe` 守卫。
- 新增 4 组回归测试（621 pass / 0 fail，`scripts/check.mjs` 45/45）。

## 0.4.0 — 2026-12-26

**Capy Plus 首个社区增强开源版：1214 免费模型、多轮工具链修复与全链路代理对齐**

- 解锁并默认支持 `deepseek/deepseek-v4.1-flash-1214-ads` 免费模型，改为 `/app/models` 与 `/models/routing` 双源动态发现零消耗模型（严格非空 pricing 判 0，防止误扣费）。
- 桌面端协议画像升级到官方 0.14.0（版本探测改用 CDN `latest.yml` 并统一隧道与 HTTP UA 版本源）。
- 修复文本 JSON 工具信封提前关闭流导致会话锁不释放的多轮 503 问题，会话锁释放幂等化，建线程重试固定幂等 ID。
- 接入 realtime step usage 与官方 `context-usage` 真实上下文占用，OpenAI `usage` 不再只报增量估算值。
- WebSocket（realtime 与设备隧道）改用支持代理的构造器强制跟随 HTTP 代理出口；默认本机设备权限设为 `files`。
- 识别并内部退避「429 与建线程空响应体 400」限流；拦截伪装成 200 正文的广告地区拒绝并返回 403 `region_unsupported`；被淘汰的插件自建线程后台安全回收。

## 0.3.18 — 2026-12-23

**工具等待超时与原生工具后流报错也保留线程映射，重试复用同一线程**

- 修复工具调用等待超时后插件丢弃线程映射、客户端回传工具结果或重试时新建线程的问题：超时仍失败 pending 并 `interrupt` 当前轮次，但保留线程映射并标记 `needsProbe`，下一次请求复用同一 jam 并把迟到的工具结果作为增量发给模型。
- 修复原生工具调用后流报错（非工具桥路径与延迟回退路径）时 `abandonThread` 仍丢弃线程映射的问题：错误分支改为保留映射并标记 `needsProbe`，正常完成时仍按原行为丢弃。
- 更新工具等待超时回归测试（验证映射保留与带工具结果重试复用同一 jam），新增原生工具后流报错、原生工具回退后流报错两条回归测试。

## 0.3.17 — 2026-12-23

**原生工具连续调用超限后保留线程映射，重试复用同一线程**

- 修复模型连续调用 Capy 内置工具超过 5 次时插件丢弃线程映射、客户端重试就新建线程的问题：现在只中止当前轮次并报错，保留线程映射并标记 `needsProbe`，下一次重试复用同一 jam；显式 `interrupt` 成功后收尾不再重复中断。
- 新增回归测试：原生工具连续调用超限后保留映射，重试复用同一线程。

## 0.3.16 — 2026-12-23

> 版本号跳过 0.3.1–0.3.15：本地仓库带有模板遗留的同名 tag，避免 tag 冲突。

**会话中途出错不再新建线程：保留映射、重试同一线程、并发忙返回 503**

- 修复会话中途出现一次错误就新建 Capy 线程的问题：实时流失败、`sendMessage` 失败、线程 `failed`、读取线程详情失败等错误现在保留线程映射并标记 `needsProbe`，下一次重试复用同一 jam；首次请求中途失败也会绑定线程（`sentCount = messages.length - 1`），重试不再新建线程。
- 修复并发重试瞬间产生大量重复会话的问题：同一会话键被占用时，Chat Completions 也返回 503 `upstream_unavailable`（可重试）而不是新建线程；线程探测为忙/等待人工处理时返回 503 且保留映射；同一会话的重复请求（消息完全一致）复用同一线程并重发最后一条消息。
- 线程探测新增 `threadState`：区分 `idle`/`failed`/`waiting`/`missing`/`busy`/`aborted`；`failed` 允许复用同一线程重试，`missing`（404/410/missing）才丢弃映射（Chat Completions 新建线程，`previous_response_id`/`conversation` 返回 400）。
- `previous_response_id`/`conversation` 线程 `failed` 时改为复用同一线程重试，不再直接返回 400；线程不存在时仍返回 400 并丢弃映射；失败请求不绑定新响应 id。
- 修复 `sendMessage` 返回模型 404（`model_not_found`）被误判为线程丢失、丢弃映射并新建线程的问题。
- 修复 `sendMessage` 失败时 `thread` 尚未赋值导致收尾访问 `thread.id` 的问题；外层错误路径也会清理工具桥上下文与 `NativeToolGuard`。
- 新增回归测试覆盖：首次请求失败重试复用、复用线程失败重试复用、并发占用 503、重复请求复用、`threadState` 分类、忙/缺失探测、`previous_response_id`/`conversation` 失败复用与缺失 400、模型 404 保留映射。

## 0.3.0 — 2026-12-23

**hold/settle 工具桥：同一 jam 续轮，不再 interrupt 重建线程**

- 设备隧道 `/v1/invocations` 改为 hold/settle：模型调用 `bash`/`read`/`write`/`edit`/`apply_patch`/`file_read`/`file_write`/`mcp_call` 时，插件挂起设备调用并把它映射成客户端 `tool_calls` 返回；下一轮客户端回传 `role: tool` 结果后，插件把结果整形为 Capy 设备 handler 的真实 schema 并回填给挂起的调用，同一个 jam 继续执行，不再 `interrupt` 线程、不再丢弃复用绑定。
- 新增 `ToolBridgeHub` 与 `JamSession`：按 jam 维护客户端工具、`tool_choice`、`parallel_tool_calls` 与 pending 调用；`tool_choice=none`、指定工具不匹配、`parallel_tool_calls=false` 的第二个调用、缺少必需参数、客户端未声明可承接工具时返回明确的失败结果；等待超时自动失败 pending、丢弃线程并 `interrupt`。
- 工具名/参数/结果映射：支持精确名、常见别名、关键词与 `execute` 兜底；`bash`/`read`/`write`/`edit`/`apply_patch`/`file_read`/`file_write`/`mcp_call` 的参数按客户端 schema 映射；结果按 Capy 设备 handler 形状整形（`bash`/`read`/`write`/`edit`/`apply_patch`/`file_read`/`file_write`/`mcp_call`）。
- `execute` 仍是云端工具：模型调用 `execute` 时不再直接外抛；其内部 `tools.capy.bash` 等设备调用会被 hold 并映射到客户端声明的 `execute` 代码（`tools.capy.*` 改写为客户端 `tools.*`）。非设备工具（如 `wait`/`websearch`）保留延迟回退转换，并遵守 `tool_choice`。
- 设备隧道识别 `x-capy-thread` 作为 jam id；`GET /v1/invocations/<id>` 长轮询与 `POST /v1/invocations/<id>/cancel` 已接入；`call.id` 在 Chat Completions、Responses 流式/非流式与 `sniffToolPrefix` 路径中保留，下一轮 `role: tool` 能精确匹配挂起的调用。
- 线程复用条目新增 `heldTool` 并持久化；工具调用首轮即使对话只有 system+user 也会绑定短会话键，下一轮 `role: tool` 能复用同一 jam；续轮完成或失败后清理工具桥上下文与 `NativeToolGuard`。
- 新增 `tests/capy-tool-bridge.test.mjs`（11 条）：工具映射/参数/结果整形、`tool_choice`/`parallel`/缺参拒绝、超时清理、`JamSession`、设备隧道 hold/settle/GET/cancel/refusal、ChatUseCase 首轮 hold 与下一轮 settle 同一 jam 续轮、`execute` 映射、`tool_choice=none` 文本继续。

## 0.2.10 — 2026-12-23

**非流式原生工具调用修复**

- 修复非流式请求（`stream: false`）里原生工具转换出的 `tool` 事件被 `sniffToolPrefix` 当成普通文本的问题：现在 `sniffToolPrefix` 直接识别 `tool` 事件并返回 `{ kind: "tool", calls }`，非流式 `/chat/completions` 与 `/responses` 也能正确返回 `tool_calls` / `function_call`。

## 0.2.9 — 2026-12-23

**原生工具调用与思考拼接修复**

- 修复 opencode 等客户端看不到工具输出、只看到思考内容拼在一起的问题：realtime 流现在识别非 `message_user` 的原生 `tool-call`（`execute`/`read`/`edit`/`write`/`bash`/`wait` 等），不再把它当成「只有思考」而回落正文；原生工具调用会转成客户端工具调用（`execute` 保留代码并把 `tools.capy.*` 改写为客户端 `tools.*`，`bash`/`shell` 映射为 `tools.shell`；`read`/`edit`/`write`/`bash` 等转成客户端 `execute` 代码），同时立即 `interrupt` 当前 Capy 线程并丢弃该线程的复用绑定，下一轮用完整对话新建线程。
- 工具桥请求期间，无头设备隧道拒绝该线程的 Capy 原生机器工具（`bash`/`read`/`write`/`edit`/`file_*`），返回明确提示要求模型改用 JSON 信封；`worktree_ensure`/`worktree_list` 仍放行，避免影响线程工作区初始化。
- 工具提示词在开头和结尾都强调 Capy 原生工具已禁用并列出客户端工具；复用线程每轮追加 JSON 信封提醒。原生工具调用后不再回落思考正文；连续 5 次原生工具调用会中止线程并报错。

## 0.2.8 — 2026-12-23

**取消与孤立线程修复**

- 修复 opencode 停止/断开请求后 Capy 线程仍在运行的问题：`chat.stream` 收尾不再用已经中止的 `run.signal` 调用 `interruptJam`，改用独立的 5 秒超时信号；请求中止或响应流取消时立即取消当前线程；线程创建后若请求已中止，也会立即 `interrupt` 并抛出 `AbortError`。
- 修复取消发生在 `createJam` 返回之前时 `activeThreadId` 尚为空、无法取消的竞态：`onThread` 记住取消标记，线程一旦创建就补发 `chat.cancel`。
- 0.2.6 的空回复重试循环会让 opencode 每次重试都新建一个 Capy 线程（重试时历史只有 system+user，无法派生会话键）；0.2.7 的 reasoning-only 回落已阻止重试，0.2.8 补齐取消路径，确保用户停止后不再留下运行中的线程。

## 0.2.7 — 2026-12-23

**思考循环与空回复修复**

- 修复 opencode 等客户端里模型只输出思考、没有正文/工具调用时反复重试的问题：realtime 流在只有 `reasoning`、随后收到 Capy 的 `empty reply`（或 `done`/`failed`）时，把已累计的思考文本作为正文回落输出，不再把空回复错误抛给客户端触发重试；已有正文或工具调用时不触发。
- 工具提示词明确禁止直接调用 Capy 内置工具（`execute`/`read`/`write`/`edit`/`bash` 等），即使客户端工具同名也走 JSON 信封；`message_user` 仍是唯一允许原生调用的 Capy 工具，避免模型在「用原生工具」和「用客户端工具」之间反复思考。
- 回落正文带 `fallback` 标记，工具嗅探与 `message_user` 清洗不会把它误判成工具信封；回落来自错误时线程标记 `needsProbe`，下次复用前先探测。

## 0.2.6 — 2026-12-23

**请求侧历史清洗**

- 发给 Capy 前清洗 assistant 历史消息里的 `message_user` 工具桥信封：正文 + 信封时删除信封保留正文，只有信封时用 `state: "final"` 文本替换；只采用第一个 final 信封，避免旧历史或模型模仿把 JSON 再带回 prompt。
- 只处理 assistant 的文本 content，不改 user/system/tool 消息，不改 `toolCalls` 与非文本 part；清洗在 `chat.stream` 之前确定性执行，线程复用的 prefix hash / `sentCount` 保持一致。

## 0.2.5 — 2026-12-23

**流式首字延迟与输出清洗**

- 带工具嗅探时 `reasoning` 事件立即产出，不再等正文或工具判定；非工具 JSON 文本在首键不是 `tool_calls` 时立即透传；工具调用在 reasoning 之后以 `tool` 事件进入同一 SSE 流（Chat Completions 发 `tool_calls`，Responses 发 `function_call` 输出项）。
- 清洗模型把 `message_user` 用工具桥 JSON 信封输出的情况：正文已输出则丢弃信封，只有信封则还原其中的 `state: "final"` 文本；工具提示词明确禁止把 `message_user` 放进 JSON 信封。
- 新建线程时 realtime 连接与 `getJam` 检查并行启动；登录/模型列表时后台预热模型目录；SSE 响应带 `cache-control: no-cache, no-transform` 与 `x-accel-buffering: no`。
- 机器工具拒绝消息带上当前模式、允许的文件工具列表和「不要重试」提示，避免模型反复重试被禁用的 `bash`。

## 0.2.4 — 2026-12-23

**机器工具默认开启全部特性**

- 机器工具默认从 `files` 改为 `full`：默认启用 `bash` 等全部机器工具，避免默认配置下工具不可用；需要限制时设 `MAGPIE_CAPY_MACHINE_TOOLS=files`（仅文件类）或 `off`（全部禁用）。`full` 会允许远端下发任意 shell 命令，启动时会打印安全提醒。

## 0.2.3 — 2026-12-23

**附件复用与线程复用边界修复**

- 带图片/文件的请求不再强制新建线程：`/chat/completions` 与 `/responses`（含 `previous_response_id`、`conversation`）中途发附件时继续复用原 Capy 线程，上传后的 `files` 随 `sendMessage` 一起发送；0.2.1 的「Responses 会话复用带附件返回 400」限制已移除。
- 修复 `waitForIdle` 在 `status=idle` 但 `runStatus=failed/waiting` 时误判为空闲的问题，并接受 `runStatus=done`；`previous_response_id` 复用前会先检查线程占用与空闲状态。
- `previous_response_id` 线程忙时返回 503 `upstream_unavailable`（可重试），线程失效/失败时返回 400 `invalid_request` 并提示重发完整对话历史，不再静默新建线程导致上下文丢失；`conversation` 复用失败同样返回明确错误。
- realtime 不可用（`RealtimeClient.isAvailable()` 为 false 或缺少 WebSocket）时禁用线程复用，避免复用请求反复失败；缺少 WebSocket 会标记 60 秒退避。
- 会话头补充 `x-capy-session`、`x-opencode-session`、`session-id`、`session_id`、`x-conversation-id`、`conversation-id`、`x-multi-turn-session-id`、`x-litellm-session-id`、`x-tfy-conversation-id`；`/chat/completions` 也支持 body 的 `conversation`/`conversation_id`/`session_id`/`prompt_cache_key`/`metadata` 会话键。
- 线程复用 `release` 不再每次同步写持久化文件，减少请求结束时的磁盘写入。

## 0.2.2 — 2026-12-23

**线程复用持久化与参考实现对齐**

- 线程复用与 `previous_response_id` 映射按账号持久化到状态目录（`threads-<account>.json`，目录 0700 / 文件 0600，原子替换）；插件重启后仍可继续复用原 Capy 线程与响应 id，过期条目自动丢弃。`MAGPIE_CAPY_THREAD_PERSIST=0` 可关闭持久化。
- 会话键加入客户端指纹（路由 + `Originator` + `User-Agent`），不同客户端即使共用同一个会话头也不会串到同一条 Capy 线程；`previous_response_id` 查询增加账号/组织范围校验。
- 线程空闲判断同时检查 `status` 与 `runStatus`（`status=idle` 但 `runStatus=running` 时继续等待），`jamFailure` 也识别 `runStatus=failed`。
- `POST /app/orgs/{orgId}/jams/{jamId}/message` 载荷对齐真实客户端：显式发送 `mentions: []`、`model: null`、`files: null`、`editOf: null`、`switchTo: null`、`retryOf: null`，并在缺少 `clientKey` 时生成 UUID。
- 参考实现对照：`zuiyi233/capy2api`（持久化会话/响应映射、客户端指纹、`runStatus` 空闲判断、显式 null 字段）、`pingmike2/capy-magpie`（side-thread 与 `jams/delete`）、`grokboot/magpie-capy`（官方公开 API 子代理观测路径）、`techysy/10router`（按凭据持久化 jam 与失效重建）；仅参考行为，未复制代码，详见 `NOTICE.md` 与 `docs/internals.md`。

## 0.2.1 — 2026-12-23

**Responses 会话复用附件保护**

- `/responses` 使用 `previous_response_id` 或 `conversation` 且请求带图片/PDF 附件时，明确返回 400 `invalid_request`（`Responses 会话复用暂不支持带附件的请求`），不再静默新建线程导致上下文丢失；普通 `/responses` 请求、`/chat/completions` 附件与线程复用行为不变。需要带附件继续对话时，请改用完整历史输入或先上传附件后再发起新的会话。

## 0.2.0 — 2026-12-23

**Responses API 与线程复用**

- 新增 OpenAI Responses API 适配：`POST /responses` 支持字符串/数组 `input`、`instructions`、`function` 工具与 `tool_choice`、`reasoning.effort`、`previous_response_id`、`conversation`/`metadata`/`prompt_cache_key` 会话键；非流式返回 `response` 对象，流式输出 `response.created`/`response.output_text.delta`/`response.reasoning_summary_text.delta`/`response.function_call_arguments.delta`/`response.completed` 等事件，工具调用映射为 `function_call` 输出项。
- 新增 Capy 线程复用：同一账号/组织/模型/目标工作区下，按 `x-magpie-session`、`x-magpie-subagent`、`x-magpie-parent-subagent`（以及 `x-opencode-*`、`x-claude-code-*`、`x-session-id` 等回退头）隔离会话；lead 与每个子代理、嵌套子代理各自复用独立线程，历史前缀不匹配、线程忙、附件请求或实时流不可用时自动回退新建线程。
- 复用线程时只发送新增消息（工具请求发送 delta prompt，普通请求发送最后一条 user 文本），通过 `POST /app/orgs/{orgId}/jams/{jamId}/message` 投递；`previous_response_id` 映射到同一线程，`store: false` 不保存响应映射；线程 TTL 默认 30 分钟、最多 256 条，可用 `MAGPIE_CAPY_THREAD_REUSE=0`、`MAGPIE_CAPY_THREAD_TTL_MS`、`MAGPIE_CAPY_THREAD_MAX` 调整。
- 新增 `src/capy/application/conversation.mjs`、`src/capy/protocol/responses.mjs` 与对应测试；`CapyAppClient` 增加 `sendMessage`；`ChatUseCase` 在复用线程时只走 realtime，避免公共 SSE 回放旧事件。

## 0.1.8 — 2026-12-23

**工具桥约束**

- 工具提示词明确要求模型只使用请求里列出的工具，不调用 Capy 内置工具（`execute`/`read`/`write`/`edit`/`bash` 等），需要工具时返回 JSON 信封由客户端执行；避免 Capy 自己跑工具绕过 opencode 的权限、MCP、子代理与技能管理。

## 0.1.7 — 2026-12-23

**思考与输出流适配**

- realtime 消费 Capy 的 `reasoning-start`/`reasoning-delta`/`reasoning-end`，把思考内容转成 OpenAI 兼容的 `delta.reasoning_content`，magpie 里能实时看到思考过程，不再只显示「工作中」。
- `message_user` 支持 `tool-input-start`/`tool-input-delta` 提前解析 `state: "final"` 的文本，并在 `tool-call` 时去重补齐；`tool-input-delta` 的 `input` 也兼容 JSON 字符串。
- 工具前缀嗅探忽略 `reasoning` 事件，带思考的模型仍能正常识别 magpie 工具调用；非流式响应把思考写入 `message.reasoning_content`。

## 0.1.6 — 2026-12-23

**自动项目与工作区**

- 未设置固定环境变量时，按 magpie 请求头 `x-magpie-work-dir` 自动匹配 Capy 项目与设备工作区：读取 `/projects` 与 `/devices`，用最长目录前缀匹配本机已链接的文件夹，再按仓库（或项目名）匹配项目，优先选择已连接的本机桌面端设备并发送 `linked` 工作区；匹配不到时退回无项目线程。
- 无头设备连接前会镜像其他设备上、且本机真实存在的 linked 工作区，支持多个 linked 根目录；`worktree_ensure` 按请求 root 匹配，`createJam` 前按 jam id 绑定工作区根目录，机器工具不再被钉死在空 worktree。
- 固定 `MAGPIE_CAPY_PROJECT_ID`/`MAGPIE_CAPY_WORKSPACE`/`MAGPIE_CAPY_DEVICE_ID` 仍可覆盖自动模式；登录/刷新/模型列表时后台预热项目与设备工作区缓存。

## 0.1.5 — 2026-12-23

**项目与设备工作区**

- `createJam` 支持项目与自定义 `device.workspace`：设置 `MAGPIE_CAPY_PROJECT_ID` 时走桌面端的项目端点 `POST /app/orgs/{orgId}/projects/{projectId}/jams`，不设时走无项目端点；新增 `MAGPIE_CAPY_DEVICE_ID`、`MAGPIE_CAPY_WORKSPACE`（`linked:<目录>`、`worktree[:repo1,repo2]` 或 JSON），默认仍为 `{ kind: "worktree" }`。
- 无头设备配置 `linked` 工作区时，在 `hello` 与 `workspaces-changed` 上报该目录，并把 `worktree_ensure` 与机器工具根目录切到该目录，修复线程落在空 worktree、文件工具被钉死在空目录的问题。
- 设置 `MAGPIE_CAPY_DEVICE_ID` 指向其他设备（例如已登录的 Capy 桌面端设备）时，不再连接插件自己的无头设备。

## 0.1.4 — 2026-12-22

**发布自动化与 CI 修复**

- `release.yml` 改用 npm Trusted Publishing（OIDC，`id-token: write`）并升级到 Node 24，推 `v*` tag 后自动创建 GitHub Release 并发布 npm，不再依赖长期 `NPM_TOKEN`。
- 修复 realtime 测试在 Node 22 CI 下因 `settleTimer` 被 `unref` 导致事件循环提前退出、测试被取消的问题；本地与 CI 均稳定通过。

## 0.1.2 — 2026-12-22

**性能优化**

- 桌面版本探测改为后台进行，首个 `/app` 请求不再等待下载页探测超时（回退 `0.13.1`，探测完成后自动更新后续请求 UA）。
- `createJam` 已返回 `ask` 时跳过额外的 `getJam` 请求，减少一次串行往返并降低 realtime 订阅延迟。
- 登录/刷新/模型列表时后台预热无头设备隧道（`MAGPIE_CAPY_PREWARM_DEVICE=0` 可关闭），首次对话不再等待设备连接与 `connected` 轮询；`dispose` 会中止预热中的连接并关闭待连接设备，避免后台连接挂住进程。
- realtime 识别 `message_user` 的 `state: "final"` 文本并补齐最终回答，同时与 `text-delta` 去重，避免模型只发工具调用时回退公共 SSE 的额外等待。

## 0.1.1 — 2026-12-22

**真实账号联调修复**

- Clerk 会话换票的 `azp` 同时接受桌面端 `capy://app` 与网页 `https://capy.ai`，修复本机导入登录被误判为会话失效。
- `refresh` 返回合并补丁时不再带 `type: "success"`，避免覆盖宿主保存的 `auth.type: "oauth"` 导致 `loader` / `provider.models` 失效。
- realtime 未产出任何文本就结束时回退公共 API SSE，避免订阅晚于运行时返回空内容。
- 真实联调验证：本机导入登录、`refresh`、live models（75 条）、`loader /models`、usage 窗口、非流式与流式对话（realtime 优先 + 公共 SSE 回退）均通过。

## 0.1.0 — 2026-12-22

**初始版本：Capy Desktop 助手（provider id `capy`）**

- 基于 `magpie-plugin-scaffold` 的九钩子结构实现 Capy provider：`config`、三种登录方式、`refresh`、`loader`、`usage`、`checkin`、`provider.models`、`chat.headers` 与 `dispose`。
- 登录：Windows 本机 Capy 客户端导入（DPAPI + AES-256-GCM 解密，只读凭据）、浏览器 CDP 登录（Chrome / Edge / Chromium / Brave）、两框 Cookie 登录（支持 Cookie-Editor JSON、`__client` + `__session`，缺 sessionId 时自动调用 Clerk `/v1/client` 发现 active 会话）。Clerk 换票与发现请求对齐桌面端原生客户端：`_is_native=1`、`__clerk_api_version=2026-08-20`、`_clerk_js_version=6.43.1`、`authorization: Bearer <clientJwt>`、`priority: u=4, i`。
- 按 Capy 桌面端 0.13.1 逆向结论对齐协议：UA 为 `Capy/0.13.1 Chrome/156.0.8078.100 Electron/45.3.3`；`x-capy-client-features` 始终发送完整五项 `message-edit,visual,ads-models,needs-you,tolerant-models`；`x-capy-client-id` 为每账号持久化的 32 位十六进制 UUID；`x-capy-client-timezone` 使用 IANA 时区；`x-capy-client-surface: desktop`；每个 `/app` 请求带随机 `traceparent`；`/events` 等 store worker 端点使用 `x-capy-timezone` 且不带 client-id/sec-ch-ua，与桌面端两套请求头一致。
- `createJam` 载荷对齐当前桌面端：只发送有值字段（不显式 null）、`clientKey` 默认等于 `requestId`（ULID）、`model` 只带 `modelId` 与可选 `reasoningMode`/`modes`、`device` 为 `{ deviceId, workspace: { kind: "worktree" } }`；`promptVariant` 默认不发（桌面端默认 `default`），`MAGPIE_CAPY_PROMPT_VARIANT=minimal` 才显式尝试并在 403 时回退。生产版 0.13.1 不发送 `deviceGrant`，本插件同样不实现。
- 无头设备隧道：WebSocket 握手带 `x-capy-device-sso-refusal: 1`；hello 使用 `clientVersion: "desktop 0.13.1"`、`desktop: true`、持久化 `installId` 与本机 `hardware` 信息（Windows 下探测 `formFactor`/`vendor`/`model`/`modelIdentifier` 及 CPU/内存/OS）；支持 `session-config`、`workspaces-changed`、`ready`、`ping`/`pong` 与 10 秒客户端 ping；设备 token 在 Windows 用 DPAPI 加密，其他平台 0600；机器工具默认 `files`，`MAGPIE_CAPY_MACHINE_TOOLS=full` 才启用 `bash`，`off` 全部禁用。
- 线程详情改为 `POST /app/orgs/{orgId}/jams/by-id` + store worker 请求头，body 为 `{ shapes: { detail: [jamId] } }`，解析 NDJSON/JSON 帧与 `missing`/错误帧。
- realtime WebSocket 优先：连接 `wss://realtime-production.cloud.capy.ai/realtime`，发送 `auth` 与 `subscribe`，消费 `text-delta`、`run-end`、`turn-end` 与 `provider-error`；未产出文本前失败回退公共 API SSE，已产出文本后断开直接报错并中断线程；连接失败退避 60 秒，`MAGPIE_CAPY_REALTIME=0` 可关闭。
- 账号暂停识别与退避：识别 `capy/AccountSuspended`（App 层 403），返回明确提示且不标成登录失效；设备隧道被拒时探测 `/app/me`，确认暂停后不重新配对，并按账号退避 60 秒再试；`promptVariant` 回退不会对暂停账号重复请求。
- OpenAI 兼容层：`/models`、`/chat/completions`、原生 SSE 归一化、工具调用前缀嗅探与严格 JSON 信封、图片/PDF 附件上传、模型目录（62 条静态快照 + 2 条免费广告模型，免费仅按厂商声明）、余额/Token/无头设备额度窗口、错误码词表映射与 `x-magpie-sign-in` / `retry-after` 头。
- 安全：附件 URL SSRF 防护（DNS/私网/端口/userinfo/逐跳重定向）、预签名上传独立约束、代理默认 fail-closed、日志与错误脱敏、路径约束防符号链接与 Windows UNC/设备路径逃逸、请求体 2MB 上限。
- 参考源：`baiz329/magpie-capy-server`（MIT）协议实现转写；`miludeerforest/Capy2API` 仅作 Clerk 会话发现等协议行为参考；完整声明见 [NOTICE.md](./NOTICE.md)。
