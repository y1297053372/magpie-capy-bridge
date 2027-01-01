// 阶段由现有落盘证据推导，不另存一份可能失步的状态。视图只含值，不暴露可变核对点。
export const THREAD_PHASE = Object.freeze({
  IDLE: "idle",
  WAITING_TOOL: "waiting_tool",
  RECOVERING: "recovering",
  RETIRED: "retired",
});

export function phaseOfEntry(entry) {
  const waiting = Boolean(entry?.heldTool);
  const point = entry?.toolRecovery;
  const rootBound = Boolean(entry?.recoveryRootHash);
  // 宿主关闭仍须核对原批次。恢复后的下一轮也可交付工具，目录约束继续有效。
  const phase = entry?.dropped ? THREAD_PHASE.RETIRED
    : waiting ? THREAD_PHASE.WAITING_TOOL
    : rootBound || point?.interrupted ? THREAD_PHASE.RECOVERING : THREAD_PHASE.IDLE;
  return Object.freeze({
    phase, rootBound,
    hostClosed: waiting && entry.hostClosed === true,
    timedOut: point?.timedOut === true,
    // 旧快照或无效核对点也必须经过中断校验，由调用方拒绝缺失的证据。
    requiresInterruptedCheck: !waiting && Boolean(point) && !point.timedOut,
  });
}

// 将流终止信号归并成一次事件。只在失败时区分已结算批次，成功后仍可交付下一批。
export function turnEventOf({
  keepForError, keepForTool, batchSettled, abandonThread, isolated, interruptedRecovery,
  incremental, includesPrefix,
}) {
  const recovery = Boolean(isolated || interruptedRecovery);
  if (keepForTool && (recovery || keepForError))
    throw new TypeError("无法在恢复首轮或失败时交付工具");
  const type = abandonThread ? "retire"
    : keepForError ? (batchSettled ? "interrupt" : "cancel")
    : keepForTool ? "deliver" : recovery ? "recover" : "complete";
  const failed = type === "cancel" || type === "interrupt";
  const fullPrefix = !incremental || Boolean(includesPrefix || interruptedRecovery);
  const commitInterrupted = type === "recover" && Boolean(interruptedRecovery);
  return Object.freeze({
    type, failed, fullPrefix, commitInterrupted,
    updatePrefix: type === "deliver" || (!failed && type !== "retire" && fullPrefix),
    bindResponse: !failed && type !== "retire" && !commitInterrupted,
  });
}

// 每次活跃写入都显式覆盖上一批的交付标记和核对点，不能继承上一批的恢复权限。
function activePatch(entry, event) {
  const patch = {
    replyHash: event.replyHash, needsProbe: event.needsProbe === true,
    heldTool: false, toolRecovery: undefined, rewindPoints: event.rewindPoints,
    rotationHistoryComplete: event.historyComplete,
  };
  switch (event.type) {
    case "complete":
      return patch;
    case "deliver":
      return { ...patch, heldTool: true, hostClosed: false, toolRecovery: event.toolRecovery, needsProbe: true };
    case "recover":
      if (typeof event.recoveryRootHash !== "string" || !event.recoveryRootHash.trim() || event.heldTool || event.toolRecovery)
        throw new TypeError("恢复首轮必须绑定目录且仅允许文字答复");
      return { ...patch, recoveryRootHash: event.recoveryRootHash, rewindPoints: undefined };
    case "cancel":
    case "interrupt": {
      const failed = {
        ...patch, replyHash: entry ? entry.replyHash : "", needsProbe: true, rotationHistoryComplete: false,
        toolRecovery: entry?.toolRecovery, rewindPoints: entry?.rewindPoints,
      };
      // 普通取消没有推进已发前缀，连同原答复、核对点和回退点一起保留。
      if (event.type === "cancel") return failed;
      const point = entry?.toolRecovery;
      if (!point || point.invalid || point.timedOut || point.interrupted || !event.settled)
        throw new TypeError("已结算批次中断缺少核对点");
      const { count, hash } = event.settled;
      if (!Number.isSafeInteger(count) || count < 1 || !hash)
        throw new TypeError("已结算批次中断缺少历史摘要");
      return {
        ...failed, rewindPoints: undefined,
        toolRecovery: { ...point, ...point.batchId ? { state: "interrupted" } : {}, interrupted: { count, hash, attempted: false } },
      };
    }
    default:
      throw new TypeError("未知线程事件");
  }
}

// undefined 表示没有可提交的写入。退役是吸收态，即使迟到的交付也不能复活原条目。
export function planReusedPatch(entry, event) {
  const state = phaseOfEntry(entry);
  if (!entry || state.phase === THREAD_PHASE.RETIRED) return;
  if (event.type === "retire") return { dropped: true };
  if (event.type === "host_closed") {
    if (state.phase !== THREAD_PHASE.WAITING_TOOL || state.hostClosed || state.timedOut
        || entry.recoveryAttempt || !entry.toolRecovery || entry.toolRecovery.invalid || entry.toolRecovery.interrupted) return;
    return { hostClosed: true };
  }
  return activePatch(entry, event);
}

export function planNewPatch(event) {
  if (event.type === "retire" || event.type === "host_closed") return;
  return activePatch(undefined, event);
}
