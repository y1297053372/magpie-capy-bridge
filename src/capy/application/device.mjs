import { accountKey } from "../domain/account.mjs";

export class DeviceUseCase {
  runtime;
  inflight = new Map;
  constructor(runtime) {
    this.runtime = runtime;
  }
  // Runtime 自身也保持同账号单飞，因为部分调用方会直接使用 HeadlessDeviceRuntime。
  // 这一层的薄单飞适配同时保护独立 mock runtime 和宿主侧重复预热。
  async ensure(session, signal) {
    const key = accountKey(session);
    const hit = this.inflight.get(key);
    if (hit)
      return await hit;
    const task = this.runtime.ensure(session, signal);
    this.inflight.set(key, task);
    try {
      return await task;
    } finally {
      this.inflight.delete(key);
    }
  }
  peek(session) {
    return this.runtime.peek(session);
  }
  async storedId(session) {
    return await this.runtime.storedId?.(session) ?? "";
  }
  async owns(session, deviceId) {
    return await this.runtime.owns?.(session, deviceId) ?? false;
  }
  bindWorkspace(session, jamId, root) {
    this.runtime.bindWorkspace?.(session, jamId, root);
  }
  noteSuspended(session) {
    this.runtime.noteSuspended?.(session);
  }
  close() {
    this.inflight.clear();
    this.runtime.close();
  }
}
