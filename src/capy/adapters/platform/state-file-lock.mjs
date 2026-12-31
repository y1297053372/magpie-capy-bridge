import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const LOCK_STALE_MS = 30_000;

function ownerMarker(name) {
  return typeof name === "string" && /^([1-9]\d{0,9})-[a-f0-9]{24}$/u.exec(name);
}

// 信号 0 只探测进程。权限不足、进程号被复用等无法确认退出的情况都保留锁。
function ownerExited(name) {
  const match = ownerMarker(name);
  if (!match || Number(match[1]) > 0x7fffffff)
    return false;
  try {
    process.kill(Number(match[1]), 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

export class StateFileLock {
  constructor(file) {
    this.file = file;
    this.lockFile = file + ".lock";
  }

  // 锁年龄按文件系统时钟计算。只删除已确认退出的那一代标记，永不递归删除锁目录。
  recoverLock() {
    try {
      const stat = fs.lstatSync(this.lockFile);
      if (Date.now() - stat.mtimeMs <= LOCK_STALE_MS)
        return false;
      if (stat.isFile() && stat.size === 0) {
        // 兼容上一版遗留的空文件。新锁是目录，unlink 不能误删后来的新锁。
        fs.unlinkSync(this.lockFile);
      } else if (stat.isDirectory()) {
        const owners = fs.readdirSync(this.lockFile);
        if (owners.length === 0)
          fs.rmdirSync(this.lockFile);
        else if (owners.length === 1 && ownerExited(owners[0]))
          this.releaseLock(owners[0]);
        else
          return false;
      } else {
        return false;
      }
      return true;
    } catch (error) {
      return error?.code === "ENOENT";
    }
  }

  acquireLock() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    } catch {
      return false;
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        fs.mkdirSync(this.lockFile, { mode: 0o700 });
      } catch (error) {
        if (error?.code === "EEXIST" && attempt === 0 && this.recoverLock())
          continue;
        return false;
      }
      const owner = `${process.pid}-${randomBytes(12).toString("hex")}`;
      try {
        fs.writeFileSync(path.join(this.lockFile, owner), "", { flag: "wx", mode: 0o600 });
        // mkdir 后若进程暂停到空目录被回收，必须排除和新持有者同时写入标记。
        const names = fs.readdirSync(this.lockFile);
        if (names.length === 1 && names[0] === owner)
          return owner;
      } catch {}
      this.releaseLock(owner);
      // 写标记之前失败时没有可 unlink 的文件。非空目录（包括新持有者）由 rmdir 保护。
      try { fs.rmdirSync(this.lockFile); } catch {}
      return false;
    }
    return false;
  }

  releaseLock(owner) {
    if (!ownerMarker(owner))
      return;
    try {
      fs.unlinkSync(path.join(this.lockFile, owner));
      fs.rmdirSync(this.lockFile);
    } catch {} // 锁已更换或目录非空，不能碰其他持有者的标记。
  }

  owns(owner) {
    return Boolean(ownerMarker(owner) && fs.existsSync(path.join(this.lockFile, owner)));
  }
}
