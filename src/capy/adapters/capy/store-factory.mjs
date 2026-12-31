import { detectSqliteRuntime } from "../platform/sqlite-adapter.mjs";
import { FileConversationStore } from "./conversation-store.mjs";
import { SqliteConversationStore } from "./sqlite-conversation-store.mjs";

export function resolveStoreBackend({ env = process.env, runtime = detectSqliteRuntime() } = {}) {
  const choice = String(env.MAGPIE_CAPY_STORE ?? "auto").trim().toLowerCase();
  if (choice === "file" || choice === "sqlite") return choice;
  if (runtime === "bun") return "sqlite";
  if (runtime !== "node") return "file";

  // Node 22.13 / 23.4 只取消了启动参数要求，加载模块仍会输出 ExperimentalWarning。
  // 从 24.15 / 25.7 起 SQLite 进入 RC。旧版可显式选 sqlite，auto 不加载模块探测。
  const [major, minor] = process.versions.node.split(".").map(Number);
  return major >= 26 || (major === 25 && minor >= 7) || (major === 24 && minor >= 15)
    ? "sqlite" : "file";
}

export function createConversationStore({ dir, onWarn, backend, env = process.env } = {}) {
  const selected = resolveStoreBackend({ env: backend == null ? env : { MAGPIE_CAPY_STORE: backend } });
  if (selected === "sqlite") {
    try {
      const store = new SqliteConversationStore({ dir, onWarn });
      store.prepare();
      return store;
    } catch {
      // 只允许初始化时回退。运行中的冲突或写失败不能让两个后端各自推进基线。
      onWarn?.("SQLite 会话存储初始化失败，已使用文件存储");
    }
  }
  return new FileConversationStore({ dir, onWarn });
}
