export class NativeToolGuard {
  blocked = new Map;
  constructor(isRecoveryJam) {
    this.isRecoveryJam = isRecoveryJam;
  }
  block(jamId, reason) {
    if (!jamId)
      return;
    this.blocked.set(String(jamId), String(reason ?? ""));
  }
  unblock(jamId) {
    if (jamId)
      this.blocked.delete(String(jamId));
  }
  reasonOf(jamId) {
    if (!jamId)
      return "";
    return this.blocked.get(String(jamId)) ?? "";
  }
  isBlocked(jamId) {
    return Boolean(jamId) && this.blocked.has(String(jamId));
  }
}
