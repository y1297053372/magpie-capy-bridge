export class EventQueue {
  items = [];
  waiters = [];
  closed = false;
  error = null;
  push(item) {
    if (this.closed)
      return;
    const waiter = this.waiters.shift();
    if (waiter)
      waiter.resolve({ value: item, done: false });
    else
      this.items.push(item);
  }
  fail(error) {
    if (this.closed)
      return;
    this.error = error;
    this.closed = true;
    for (const waiter of this.waiters.splice(0))
      waiter.reject(error);
  }
  close() {
    if (this.closed)
      return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0))
      waiter.resolve({ value: undefined, done: true });
  }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.items.length > 0)
          return Promise.resolve({ value: this.items.shift(), done: false });
        if (this.error)
          return Promise.reject(this.error);
        if (this.closed)
          return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
      },
      return: async () => {
        this.close();
        return { value: undefined, done: true };
      }
    };
  }
}

export class JamSession {
  jamId;
  realtime;
  token;
  refreshToken;
  queue = new EventQueue();
  controller = new AbortController();
  iterator = null;
  pump = null;
  closed = false;
  subscribed = false;
  opened = false;
  startAckTimers = new Set;
  subscriptionError = null;
  resolveSubscribed = null;
  subscribedPromise = new Promise((resolve) => {
    this.resolveSubscribed = resolve;
  });
  constructor(options) {
    this.jamId = options.jamId;
    this.realtime = options.realtime;
    this.token = options.token;
    this.refreshToken = options.refreshToken;
  }
  start() {
    if (this.iterator || this.closed)
      return;
    this.iterator = this.realtime.stream({
      token: this.token,
      refreshToken: this.refreshToken,
      jamId: this.jamId,
      signal: this.controller.signal,
      onOpen: () => {
        this.opened = true;
        for (const startAckTimer of this.startAckTimers)
          startAckTimer();
      },
      onSubscribed: () => {
        this.subscribed = true;
        this.resolveSubscribed?.();
      }
    })[Symbol.asyncIterator]();
    this.pump = (async () => {
      try {
        for (;; ) {
          const step = await this.iterator.next();
          if (step.done)
            break;
          if (!this.subscribed && step.value.type === "error")
            this.subscriptionError = step.value.error;
          this.queue.push(step.value);
          if (step.value.type === "done" || step.value.type === "error" || step.value.type === "failed")
            break;
        }
      } catch (error) {
        if (!this.subscribed) this.subscriptionError = error;
        if (!this.closed)
          this.queue.fail(error);
      } finally {
        // 未确认订阅就退出时唤醒回填方，不能等到超时后继续结算。
        this.resolveSubscribed?.();
        if (!this.closed)
          this.queue.close();
      }
    })();
  }
  push(event) {
    if (!this.closed)
      this.queue.push(event);
  }
  async waitSubscribed(timeoutMs = 5000) {
    if (this.subscribed || this.closed)
      return this.subscribed;
    // 握手使用实时客户端原有预算。发起订阅后最多再等 5 秒，两段共享总上限。
    const connectMs = this.realtime.connectTimeoutMs;
    const budget = Number.isFinite(connectMs) ? Math.max(timeoutMs, connectMs) : timeoutMs;
    let deadline, ackTimer, startAckTimer;
    try {
      await Promise.race([
        this.subscribedPromise,
        new Promise(resolve => {
          deadline = setTimeout(resolve, Math.max(1, budget));
          deadline.unref?.();
          if (budget > timeoutMs) {
            startAckTimer = () => {
              if (ackTimer !== undefined)
                return;
              ackTimer = setTimeout(resolve, Math.max(1, timeoutMs));
              ackTimer.unref?.();
            };
            this.startAckTimers.add(startAckTimer);
            if (this.opened) startAckTimer();
          }
        })
      ]);
    } finally {
      if (startAckTimer)
        this.startAckTimers.delete(startAckTimer);
      clearTimeout(deadline);
      clearTimeout(ackTimer);
    }
    return this.subscribed;
  }
  close() {
    if (this.closed)
      return;
    this.closed = true;
    this.resolveSubscribed?.();
    this.controller.abort();
    try {
      void Promise.resolve(this.iterator?.return?.()).catch(() => {});
    } catch {}
    this.queue.close();
  }
}
