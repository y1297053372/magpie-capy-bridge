import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

const VERSION = 1;
const FILE = "model-catalog.json";

// 最近一次成功从实时接口获取并合并后的模型目录快照。
// 只用于未登录时的 config() 初始声明，以及实时接口临时不可用时的兜底；不包含任何预置模型。
export class ModelSnapshotStore {
  dir;
  onWarn;
  constructor({ dir, onWarn } = {}) {
    this.dir = dir ? path.resolve(dir) : "";
    this.onWarn = onWarn;
  }
  file() {
    return path.join(this.dir, FILE);
  }
  load() {
    if (!this.dir)
      return [];
    try {
      const doc = JSON.parse(fs.readFileSync(this.file(), "utf8"));
      if (!doc || typeof doc !== "object" || doc.version !== VERSION || !Array.isArray(doc.models))
        return [];
      return doc.models.filter((item) => item && typeof item.id === "string" && item.id.trim());
    } catch {
      return [];
    }
  }
  save(models) {
    if (!this.dir || !Array.isArray(models) || models.length === 0)
      return;
    let tmp = "";
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const file = this.file();
      tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: VERSION, savedAt: new Date().toISOString(), models }, null, 2), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (error) {
      if (tmp) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {}
      }
      this.onWarn?.(`保存模型目录快照失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
