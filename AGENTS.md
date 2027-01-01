# magpie-capy-bridge 维护约定

本项目是 [wengchengjian/magpie-capy-desktop](https://github.com/wengchengjian/magpie-capy-desktop)（MIT，0.3.18）的非官方二次开发版，面向 DSH（DeepSeek Harness）优先优化。许可证与来源归属见 `LICENSE`、`NOTICE.md`，不得删除或改写归属声明。

## 本机开发与交接

- 按用户约定，直接修改当前项目中的插件源文件。Magpie 加载本目录并自动重载，DSH 主要用于测验。日常开发无需另建源码副本或切换插件路径。
- 源码保存后可用 `magpie plugin list` 核对本目录为 `on`，结合宿主启动和 Capy 启用记录判断热重载情况。已自动生效时无需额外开关插件。工具执行中重载可能令原桥失联，用户安排联调时注意避开在途调用。
- 离线测试只给测试进程配置临时 `MAGPIE_CAPY_STATE_DIR`，不修改全局设置和真实状态。把改动、真实验证结果、尚未验收的事项和下一步同步到根目录 `HANDOFF.md`。

## 目录

- `index.mjs` 是 Magpie 插件入口，负责依赖装配、模型目录合并与快照，以及 `config`、`auth`（含 `usage`，不暴露无意义的 `checkin`）、`provider`、`chat.headers`、`dispose` 等钩子。provider id 固定为 `capy`，环境变量前缀 `MAGPIE_CAPY_*` 不变。
- `src/capy/adapters/host/http-gateway.mjs` 通过 `createGatewayFetch` 实现 `auth.loader().fetch`，负责路由、请求体上限、会话与目录提取、附件范围、引用校验、用量补齐和响应编码。
- `src/` 下 102 个 `.mjs` 均从 `index.mjs` 静态可达。入口另计，共 103 个生产模块。
- `src/capy/adapters/compat/{client-messages,client-identity}.mjs` 集中客户端消息方言、合成工具结果三态、Chat/Responses 共用的会话身份解析及排除 `assistant`/`tool` 的客户端工作目录提取。
- `src/capy/application/branch-isolation.mjs` 在取锁前只读核对继承历史、回退和答复编辑，`sidechat-fork.mjs` 委托 `adapters/compat/client-messages.mjs` 识别占位结果三态并提供文字投递视图。只取子锁，首轮只允许文字答复，结束后仍由 `isRecoveryJam` 防止迟到调用落到本机执行。
- `src/capy/application/response-lineage.mjs` 管理执行者摘要、条目版本和不可变响应节点。`getResponse` 仅用于查找，带引用续聊和工具回填还须核对 `isCurrentResponse`。不得从当前条目给旧快照的引用补证。
- `src/capy/domain/thread-fsm.mjs` 从既有条目推导四态并规划写入。`src/capy/application/turn-projection.mjs` 提供正交的 `buildTurnInput` 事实、`isUserPrompt`/`isPassiveUser` 与消息分类，保留原始下标及工具回填的核对边界。
- `src/capy/application/chat.mjs` 编排回合，`turn-stream.mjs` 管理投递、流消费与收尾，`ads-resume.mjs` 管理广告等待和同线程续跑，`legacy-tool-envelope.mjs` 选择工具模式。匹配与参数转换共用 `tool-mapping.mjs` 的 `CAPABILITY_SPECS`。
- `src/capy/adapters/capy/device-tunnel.mjs` 管理连接与响应目标，`device-tunnel-frame.mjs` 负责帧编解码，`invocation-router.mjs` 统一路由设备调用。
- `src/capy/adapters/capy/store-factory.mjs` 按 `MAGPIE_CAPY_STORE` 选择 `sqlite-conversation-store.mjs` 或 `conversation-store.mjs`，两者共用 `src/capy/adapters/capy/snapshot-reconciler.mjs` 的版本 1 快照校验、容量淘汰计划与三方合并。`src/capy/adapters/platform/sqlite-adapter.mjs` 按需加载运行时内置驱动。
- `src/{credential,quota,refresh-lock,usage-cache}.mjs`：仍在生产使用的通用小模块，注释里的其他插件名是 MIT 归属说明，保留。
- `tests/*.test.mjs` 覆盖离线语义与回归测试（当前 3062 项）。跨 Agent 与不可变引用专项分别见 `tests/capy-cross-agent-matrix.test.mjs` 和 `tests/capy-response-lineage.test.mjs`。
- `docs/internals.md`：协议与实现参考，必须与代码同步。
- `scripts/`：`check.mjs`（品牌/元数据门禁 + 全量测试）、`doctor.mjs`（只读自检，支持 `--offline`、`--json`）、`privacy-scan.mjs`（提交前脱敏扫描）、`setup-dsh-mcp-on-demand.mjs`（可选的 DSH on-demand MCP 补丁）、`setup-dsh-compaction-bridge.mjs`（可选的 DSH 压缩桥接 Cordis 插件安装/卸载脚本）、`check-dsh-compaction.mjs`（离线压缩回放入口，8 个实验模块归档于 `scripts/experiments/dsh-compaction/`）、`npm-name.mjs`、`publish-npm.mjs`。
- `assets/capy-icon.png`：图标源文件（512×512 PNG）。
- `registry-entry.json`、`package.json`：插件元数据（版本 `1.2.0`，`magpie.maxConcurrency = 2`）。
- `CHANGELOG.md`：保留历史记录（顶部「未发布」节 + 各版本），不要为了改文档而改写历史条目。

## 常用命令

- `node scripts/check.mjs .` 执行品牌和元数据检查（9 项）及全部语义测试（当前 10/10、3062 项通过）。
- `node scripts/doctor.mjs --offline`：本地自检。去掉 `--offline` 可对比公开版本清单。
- `node --test tests/*.test.mjs`：只跑测试。
- `node scripts/privacy-scan.mjs`：提交前脱敏扫描（当前 0 处）。
- `npm pack --dry-run`：打包面预演。
- 仅在自动重载未生效且需要手动重载时，用 `magpie plugin off D:\Development\magpie-capy-plus`，等待几秒让宿主冷却，再用 `magpie plugin on D:\Development\magpie-capy-plus`。

## 品牌

- 供应商显示名固定为「Capy」，插件名（`package.json` `magpie.name`）为「CapyBridge」。
- 图标用 Capy 桌面端原生图标：原样取自 `%LOCALAPPDATA%\Programs\Capy\resources\icon.png`（512×512 PNG，副本在 `assets/capy-icon.png`），以 PNG data URI 内嵌。`package.json` 的 `magpie.icon` 与 `index.mjs` 的 `ICON` 必须完全一致；不要再用旧「桥拱 + 加号」SVG。
- 协议必需的 `Capy/<version>` UA、`x-capy-*` 头、`capy` provider id 不是品牌，不要跟着改。
- 持久化目录 `magpie-capy-desktop`、旧状态文件名属于兼容契约，改名需迁移方案。

## 代码红线

- 不把客户端工具表以 JSON 信封提示词注入主轨；Capy 原生工具经设备隧道 → `ToolBridgeHub` → 客户端工具。旧 JSON 信封只在 `MAGPIE_CAPY_NATIVE_TOOL_BRIDGE=0` 或 `MAGPIE_CAPY_REALTIME=0` 时作为回退。
- 主轨下实时通道已配置但暂不可用时返回 `upstream_unavailable` 可重试错误，不静默降级到旧信封。
- 设备隧道响应体必须按 ≤65536 字节分帧（`TUNNEL_DATA_CHUNK_MAX`）；会话前缀哈希忽略 system/developer 消息以及 DSH 降采样/卸载的图片载荷与占位文本（`sentCount` 仍是原始消息下标）。
- 两个会话后端须保持版本 1 快照、守卫和三方合并语义一致。SQLite 只读导入旧 JSON，清空后保留账户标记。初始化失败可告警回退，提交失败不得切换后端。迁移与双进程并发回归见 `tests/capy-sqlite-store.test.mjs`。
- `recoverStaleHeldTool` 只在调用方已持有会话锁且无 pending 与隧道预留时清理映射；不要用 `entry.busy` 当在途判据。
- 续轮只 fail 上一轮 assistant 消息里实际交付过的 tool call，后到的并行 held 调用继续交付。
- 工具结果带新问题（`R + Q`）须明确核对执行者、原桥、交付批次、目录和调用回声。歧义默认只在证据齐全时隔离，也可用 `MAGPIE_CAPY_RQ_AMBIGUITY=reject` 拒绝。不得用继承历史结算父工具，或在子线程缺失时重放历史。
- 后台通知和独立快照不能充当提问。普通 `memory_shift` 和压缩切换保留随真实问题核实的记忆及环境更新。附件按原始下标选定后才下载或解码，隔离首轮只取新问题附件。
- 工具桥默认根目录优先用客户端会话目录 `clientRoot`（本地存在的绝对目录，解析自 DSH 工作目录快照或 `x-magpie-work-dir`），Capy worktree root 兜底；绝对路径与显式 cwd 不覆盖；`failAll` 失败文案保留「不要盲目原样重试」提示（`UNRETURNED_TOOL_CAUTION`）。
- 主轨动态工具通过 `mcp_sync` 常驻代理工具 `capy_bridge_call`（MCP 工具调用）分发到实时 `context.clientTools`。冷启动和复用都不能把客户端工具表拼入主轨提示词。
- 带 jam 的发现仅用本 jam 上下文和未过期的同 jam 缓存。全局、落盘清单只供无 jam 设置页探测。执行、查询参数和交付新调用必须核对当前声明。匹配回填时省略 `tools` 可沿用当前上下文，显式 `[]` 不得沿用。
- 新工具通知仅在 `settle` 的 MCP 文本结果实际附上通知后标记已报告。先结算 `bash`、`read` 或图片不能消耗通知。同一批只报告一次。同步维护 `docs/internals.md` §5.7 和 README「已知限制」。
- 原生工具熔断阈值 `NATIVE_TOOL_LIMIT = 5`，判断为 `nativeToolCount > NATIVE_TOOL_LIMIT`（第 6 次才熔断）；主轨下 `execute` 与可桥接 handler 的 realtime `native_tool` 事件只作通知、不计数。
- 新增修复必须带回归测试；改动后跑 `node scripts/check.mjs .` 与 `node scripts/privacy-scan.mjs`。

## 文档口径

- `README.md` 面向用户：只写用户需要知道的行为、限制与命令；`docs/internals.md` 面向维护者：写协议字段、常量、状态机与已知偏差，以代码为硬证据，不照抄旧文档或外部推断。
- 文档里不要出现会被 `privacy-scan.mjs` 命中的形状：真实手机号、非占位邮箱、JWT、内网 IP、`C:\Users\<真实用户名>` 本机用户目录、Cookie 值；用 `%LOCALAPPDATA%`、`%APPDATA%`、`~/.dsh`、`F:\project\demo` 之类占位路径。
- 代码行为与文档不一致时，以代码为准改文档；如果确认是代码缺陷，先修代码并补测试，再同步文档。
- `CHANGELOG.md` 保留历史条目（包括历史测试数字），新改动写入顶部「未发布」节。
