import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { FileConversationStore } from "../../src/capy/adapters/capy/conversation-store.mjs";

const [dir, name] = process.argv.slice(2);
if (!process.send || !dir || !["a", "b"].includes(name)) throw new Error("missing writer fixture");
const store = new FileConversationStore({ dir });
const empty = { entries: [], responses: [] };
for (let i = 0; i < 80; i++) {
  const key = name + i;
  const next = {
    entries: [{ key, jamId: key, pad: "汉".repeat(128) }],
    responses: [{ responseId: key, entryKey: key }],
  };
  for (let attempt = 0; ; attempt++) {
    try {
      store.commit("shared", empty, next, key, 256);
      break;
    } catch (error) {
      // 只等待另一个写者释放锁。任何替换失败都必须让子进程失败。
      if (!error.message.includes("正在写入") || attempt >= 1500) throw error;
      await wait(1 + i % 4);
    }
  }
  if (i === 0) {
    const start = once(process, "message");
    process.send("ready");
    if ((await start)[0] !== "start") throw new Error("unexpected barrier");
  }
}
