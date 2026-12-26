import { CapyError } from "../domain/errors.mjs";

// Capy 在出口 IP 地区不符时有时返回 HTTP 200，把下面这句拒绝说明当成 assistant 正文。
// 只匹配固定开头，避免误伤用户正常讨论地区限制的对话。
const REGION_REFUSAL_PREFIX = "The free version of this model, supported by ads, is available only in these countries";
const HOLD_LIMIT = 160;

export function isRegionRefusalText(text) {
  return String(text ?? "").trimStart().startsWith(REGION_REFUSAL_PREFIX);
}

export async function* guardRegionRefusalStream(events) {
  const iterator = events?.[Symbol.asyncIterator]?.();
  if (!iterator) {
    yield* events;
    return;
  }
  let prefix = "";
  let holding = true;
  try {
  for await (const event of { [Symbol.asyncIterator]: () => iterator }) {
    if (holding && event?.type === "delta") {
      prefix += String(event.text ?? "");
      const trimmed = prefix.trimStart();
      if (isRegionRefusalText(prefix)) {
        throw new CapyError("region_unsupported", "广告免费模型受出口 IP 地区限制：当前出口不在支持地区（请将代理固定到美国/加拿大/英国/澳大利亚等支持地区后重试）", { detail: "region_restricted" });
      }
      if (trimmed.length >= HOLD_LIMIT || !REGION_REFUSAL_PREFIX.startsWith(trimmed)) {
        holding = false;
        yield { type: "delta", text: prefix };
        prefix = "";
      }
      continue;
    }
    if (holding && prefix) {
      if (isRegionRefusalText(prefix) || REGION_REFUSAL_PREFIX.startsWith(prefix.trimStart())) {
        throw new CapyError("region_unsupported", "广告免费模型受出口 IP 地区限制：当前出口不在支持地区（请更换支持地区的固定代理出口后重试）", { detail: "region_restricted" });
      }
      yield { type: "delta", text: prefix };
      prefix = "";
    }
    holding = false;
    if (event?.type === "final" && isRegionRefusalText(event.text)) {
      throw new CapyError("region_unsupported", "广告免费模型受出口 IP 地区限制：当前出口不在支持地区（请更换支持地区的固定代理出口后重试）", { detail: "region_restricted" });
    }
    yield event;
  }
  } finally {
    try { await iterator.return?.(undefined); } catch {}
  }
}
