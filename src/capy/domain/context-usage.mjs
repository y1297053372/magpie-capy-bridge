// Number(null)、Number(false) 和 Number(" ") 都是 0。只有明确的计数才可覆盖估算。
export function tokenCount(value) {
  if (typeof value === "string" && /^\d+$/u.test(value.trim()))
    value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

// 只选取计数与枚举。前后两次读数可能来自不同线程，不能跨线程计算变化量。
export function contextUsageSample({ estimatedInput, realtime, before, after, jamId, boundary, historyKind }) {
  const jamBefore = tokenCount(before?.usage?.usedTokens) ?? null;
  const jamAfter = tokenCount(after?.usage?.usedTokens) ?? null;
  const realtimeInput = tokenCount(realtime?.promptTokens) ?? null;
  const sameJam = before?.jamId && jamId ? before.jamId === jamId : null;
  const optionalCount = value => tokenCount(value) ?? null;
  return {
    boundary,
    historyKind,
    source: jamAfter !== null ? "jam" : realtimeInput !== null ? "realtime" : "estimate",
    estimatedInput: optionalCount(estimatedInput),
    realtimeInput,
    realtimeOutput: optionalCount(realtime?.completionTokens),
    realtimeSamples: tokenCount(realtime?.samples) ?? 0,
    preflight: before?.status ?? "skipped",
    terminal: after?.status ?? "skipped",
    reads: Number(Boolean(before)) + Number(after?.attempted === true),
    sameJam,
    jamBefore,
    jamAfter,
    jamDelta: sameJam && jamBefore !== null && jamAfter !== null ? jamAfter - jamBefore : null,
    beforeWindowTokens: optionalCount(before?.usage?.windowTokens),
    beforeCompactAtTokens: optionalCount(before?.usage?.compactAtTokens),
    windowTokens: optionalCount(after?.usage?.windowTokens),
    compactAtTokens: optionalCount(after?.usage?.compactAtTokens),
  };
}
