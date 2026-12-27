# magpie-capy-plus 维护约定

本项目是 [wengchengjian/magpie-capy-desktop](https://github.com/wengchengjian/magpie-capy-desktop)（MIT，0.3.18）的非官方二次开发版，面向 DSH（DeepSeek Harness）优先优化。许可证与来源归属见 `LICENSE`、`NOTICE.md`，不得删除。

## 目录

- `index.mjs`：Magpie 插件入口（provider id 固定为 `capy`，环境变量前缀 `MAGPIE_CAPY_*` 不变）。
- `src/capy/**`：生产实现（adapters / application / domain / protocol / observability），全部从 `index.mjs` 可达。
- `src/{credential,quota,refresh-lock,usage-cache}.mjs`：仍在生产使用的通用小模块，注释里的其他插件名是 MIT 归属说明，保留。
- `tests/*.test.mjs`：离线语义与回归测试。
- `docs/internals.md`：协议与实现说明。

## 常用命令

- `node scripts/check.mjs .`：品牌/元数据检查 + 全部语义测试。
- `node --test tests/*.test.mjs`：只跑测试。
- `node scripts/privacy-scan.mjs`：提交前脱敏扫描。
- 本机重载：`magpie plugin off D:\Development\magpie-capy-plus; magpie plugin on D:\Development\magpie-capy-plus`（两次重载之间至少隔几秒，Magpie 有宿主冷却）。

## 品牌

- 供应商显示名固定为「Capy」，插件名（`package.json` `magpie.name`）为「CapyBridge」。
- 图标用 Capy 桌面端原生图标：原样取自 `%LOCALAPPDATA%\Programs\Capy\resources\icon.png`（512×512 PNG，副本在 `assets/capy-icon.png`），以 PNG data URI 内嵌。`package.json` 的 `magpie.icon` 与 `index.mjs` 的 `ICON` 必须完全一致；不要再用旧「桥拱 + 加号」SVG。
- 协议必需的 `Capy/<version>` UA、`x-capy-*` 头、`capy` provider id 不是品牌，不要跟着改。
- 持久化目录 `magpie-capy-desktop`、旧状态文件名属于兼容契约，改名需迁移方案。

## 代码红线

- 不把客户端工具表以 JSON 信封提示词注入主轨；Capy 原生工具经设备隧道 → `ToolBridgeHub` → DSH 工具。
- 设备隧道响应体必须按 ≤65536 字节分帧；会话前缀哈希忽略 system/developer 消息以及 DSH 降采样/卸载的图片载荷与占位文本（`sentCount` 仍是原始消息下标）。
- `recoverStaleHeldTool` 只在调用方已持有会话锁且无 pending 时清理映射；不要用 `entry.busy` 当在途判据。
- 续轮只 fail 上一轮 assistant 消息里实际交付过的 tool call，后到的并行 held 调用继续交付。
- 工具桥默认根目录优先用客户端会话目录 `clientRoot`（本地存在的绝对目录，解析自 DSH 工作目录快照或 `x-magpie-work-dir`），Capy worktree root 兜底；绝对路径与显式 cwd 不覆盖；`failAll` 失败文案保留「不要盲目原样重试」提示。
- 主轨动态工具通过 `mcp_sync` 常驻代理工具 `capy_bridge_call`（MCP 工具调用）分发到实时 `context.clientTools`；不得因此退回「把客户端工具表用 JSON 信封拼进提示词」。
- 新增修复必须带回归测试；改动后跑 `node scripts/check.mjs .` 与 `node scripts/privacy-scan.mjs`。
