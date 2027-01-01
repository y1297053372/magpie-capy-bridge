import { CapyError, missingFinalReply, retryAfterSeconds, toOpenAiError } from "../domain/errors.mjs";
import { encodeSseKeepalive } from "./sse.mjs";
export function parseChatRequest(body) {
  if (!isRecord(body))
    throw invalid("请求体必须是 JSON 对象");
  const messagesRaw = body.messages;
  if (!Array.isArray(messagesRaw) || messagesRaw.length === 0)
    throw invalid("messages 为空");
  const messages = Array.from(messagesRaw, parseMessage);
  const model = typeof body.model === "string" ? body.model.trim() : "";
  if (!model)
    throw invalid("缺少 model");
  const reasoning = isRecord(body.reasoning) ? body.reasoning : {};
  const reasoningEffort = typeof body.reasoning_effort === "string" ? body.reasoning_effort : typeof reasoning.effort === "string" ? reasoning.effort : undefined;
  const metadata = isRecord(body.metadata) ? body.metadata : {};
  const conversation = typeof body.conversation === "string"
    ? body.conversation
    : isRecord(body.conversation) && typeof body.conversation.id === "string"
      ? body.conversation.id
      : "";
  const conversationId = conversation
    || (typeof body.conversation_id === "string" ? body.conversation_id : "")
    || (typeof body.conversationId === "string" ? body.conversationId : "")
    || (typeof body.session_id === "string" ? body.session_id : "")
    || (typeof body.sessionId === "string" ? body.sessionId : "")
    || (typeof body.prompt_cache_key === "string" ? body.prompt_cache_key : "")
    || (typeof metadata.conversation_id === "string" ? metadata.conversation_id : "")
    || (typeof metadata.conversationId === "string" ? metadata.conversationId : "")
    || (typeof metadata.session_id === "string" ? metadata.session_id : "")
    || (typeof metadata.sessionId === "string" ? metadata.sessionId : "");
  return {
    model,
    messages,
    stream: body.stream === true || body.stream === 1 || body.stream === "1" || body.stream === "true",
    ...reasoningEffort ? { reasoningEffort } : {},
    ...Array.isArray(body.tools) ? { tools: body.tools.map(parseTool) } : {},
    ...body.tool_choice === undefined ? {} : { toolChoice: body.tool_choice },
    ...body.parallel_tool_calls === undefined ? {} : { parallelToolCalls: body.parallel_tool_calls !== false },
    ...conversationId ? { conversationId } : {}
  };
}
// 只保留核对合成结果和辅助消息所需的字段，不透传任意错误对象或来源数据。
export function messageEvidence(role, value) {
  if (role === "user" && ["ptc-mode", "tool-jobs", "memory-snapshot-retired"].includes(value.source?.kind))
    return { source: { kind: value.source.kind } };
  if (role !== "tool") return {};
  const { id, error } = value;
  const code = error?.code ?? value.errorCode ?? value.error_code ?? value.code;
  const name = error?.name ?? value.errorName ?? value.error_name;
  const evidence = {
    ...["TOOL_OUTCOME_UNKNOWN", "TOOL_NOT_STARTED"].includes(code) ? { code } : {},
    ...["ToolOutcomeUnknownError", "ToolNotStartedError"].includes(name) ? { name } : {},
  };
  return {
    ...value.isError === true || value.is_error === true ? { isError: true }
      : value.isError === false || value.is_error === false ? { isError: false } : {},
    ...typeof id === "string" && /^(forked|interrupted)-tool-result-/u.test(id) ? { id } : {},
    ...evidence.code || evidence.name ? { error: evidence } : {},
  };
}

function parseMessage(value) {
  if (!isRecord(value))
    throw invalid("messages 里有非对象项");
  const role = value.role;
  if (role !== "system" && role !== "developer" && role !== "user" && role !== "assistant" && role !== "tool") {
    throw invalid(`不支持的 role: ${typeof role === "string" ? role : "(非字符串)"}`);
  }
  const content = parseContent(value.content);
  const toolCalls = parseToolCalls(value.tool_calls);
  return {
    role,
    content,
    ...typeof value.name === "string" ? { name: value.name } : {},
    ...typeof value.tool_call_id === "string" ? { toolCallId: value.tool_call_id } : {},
    ...messageEvidence(role, value),
    ...toolCalls ? { toolCalls } : {}
  };
}
export function stringifyToolValue(value) {
  if (typeof value === "string")
    return value;
  try {
    const text = JSON.stringify(value);
    if (text !== undefined)
      return text;
  } catch {}
  throw invalid("工具参数或结果无法序列化为 JSON");
}
function parseToolCalls(value) {
  if (!Array.isArray(value))
    return;
  const calls = [];
  for (const item of value) {
    if (!isRecord(item))
      continue;
    const fn = isRecord(item.function) ? item.function : item;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const name = typeof fn.name === "string" ? fn.name.trim() : "";
    if (!id || !name)
      continue;
    const args = fn.arguments;
    const argsText = args === undefined ? "{}" : stringifyToolValue(args);
    calls.push({ id, name, arguments: argsText });
  }
  return calls.length > 0 ? calls : undefined;
}
function parseContent(value) {
  if (typeof value === "string")
    return value;
  if (value == null)
    return "";
  if (!Array.isArray(value))
    throw invalid("content 必须是字符串或数组");
  return Array.from(value, (part) => {
    if (!isRecord(part))
      throw invalid("content part 必须是对象");
    const type = part.type;
    if (type === "text" || type === "input_text" || type === "output_text") {
      if (typeof part.text !== "string")
        throw invalid("content part 的 text 必须是字符串");
      return { type, text: part.text };
    }
    if (type === "image_url" || type === "input_image" || type === "image") {
      const raw = part.image_url;
      const url = typeof raw === "string" ? raw : isRecord(raw) && typeof raw.url === "string" ? raw.url : typeof part.url === "string" ? part.url : "";
      if (!url.trim())
        throw invalid("image_url 缺少 url");
      return {
        type,
        url,
        ...typeof part.name === "string" ? { name: part.name } : {},
        ...typeof part.media_type === "string" ? { mediaType: part.media_type } : {}
      };
    }
    if (type === "file" || type === "input_file") {
      const file = isRecord(part.file) ? part.file : part;
      const name = typeof file.filename === "string" ? file.filename : typeof file.name === "string" ? file.name : undefined;
      const data = typeof file.file_data === "string" ? file.file_data : typeof file.data === "string" ? file.data : undefined;
      const url = typeof file.url === "string" ? file.url : typeof file.file_url === "string" ? file.file_url : undefined;
      if (!data?.trim() && !url?.trim())
        throw invalid("input_file 缺少 file_data 或 file_url");
      return {
        type,
        ...name ? { name } : {},
        ...typeof file.media_type === "string" ? { mediaType: file.media_type } : {},
        ...data ? { data } : {},
        ...url ? { url } : {}
      };
    }
    throw invalid(`不支持的 content type: ${typeof type === "string" ? type : "(非字符串)"}`);
  });
}
function parseTool(value) {
  if (!isRecord(value) || value.type !== "function" || !isRecord(value.function)) {
    throw invalid("tools 必须是 function 工具");
  }
  const fn = value.function;
  const name = typeof fn.name === "string" ? fn.name.trim() : "";
  if (!name)
    throw invalid("tool.function.name 为空");
  return {
    type: "function",
    function: {
      name,
      ...typeof fn.description === "string" ? { description: fn.description } : {},
      ...fn.parameters === undefined ? {} : { parameters: fn.parameters }
    }
  };
}
function encodeChunk(meta, delta, finishReason = null) {
  return `data: ${JSON.stringify({
    id: meta.id,
    object: "chat.completion.chunk",
    created: meta.created,
    model: meta.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }]
  })}

`;
}
function encodeContentDelta(meta, text) {
  return encodeChunk(meta, { content: text });
}
function encodeReasoningDelta(meta, text) {
  return encodeChunk(meta, { reasoning_content: text });
}
function tokenCount(value) {
  if (typeof value === "string" && value.trim())
    value = Number(value);
  return Number.isSafeInteger(value) ? Math.max(0, value) : undefined;
}

export function normalizeUsage(usage, text, reasoningText) {
  const estimate = (value) => {
    if (value === undefined || typeof usage?.estimateCompletionTokens !== "function")
      return 0;
    try {
      return tokenCount(usage.estimateCompletionTokens(value)) ?? 0;
    } catch {
      // 估算是可选补充，不能阻止发送终帧和释放上游。
      return 0;
    }
  };
  const promptTokens = tokenCount(usage?.promptTokensOverride) ?? tokenCount(usage?.promptTokens) ?? 0;
  const reasoningTokens = tokenCount(usage?.reasoningTokens) ?? (reasoningText === undefined ? undefined : estimate(reasoningText));
  const completionTokens = tokenCount(usage?.completionTokensOverride) ?? tokenCount(usage?.completionTokens)
    ?? estimate(text) + (reasoningText === undefined ? 0 : reasoningTokens);
  const cached = tokenCount(usage?.cachedTokens);
  const written = tokenCount(usage?.cacheWriteTokens);
  const promptDetails = {};
  if (cached !== undefined)
    promptDetails.cached_tokens = cached;
  if (written !== undefined)
    promptDetails.cache_write_tokens = written;
  return { promptTokens, completionTokens, reasoningTokens, promptDetails };
}

function usageOf(usage, text) {
  const { promptTokens, completionTokens, reasoningTokens, promptDetails } = normalizeUsage(usage, text);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    ...Object.keys(promptDetails).length > 0 ? { prompt_tokens_details: promptDetails } : {},
    ...reasoningTokens !== undefined ? { completion_tokens_details: { reasoning_tokens: reasoningTokens } } : {}
  };
}
function encodeUsageChunk(meta, usage, text) {
  return `data: ${JSON.stringify({
    id: meta.id,
    object: "chat.completion.chunk",
    created: meta.created,
    model: meta.model,
    choices: [],
    usage: usageOf(usage, text)
  })}

`;
}
// 先序列化整批，避免后续参数出错时客户端已收到部分可执行调用。
export function outputCalls(calls, id, offset = 0) {
  if (!Array.isArray(calls) || !calls.length)
    throw new CapyError("upstream_error", "上游工具调用为空");
  return Array.from(calls, (call, index) => {
    if (typeof call?.name !== "string" || !call.name.trim())
      throw new CapyError("upstream_error", "上游工具调用缺少名称");
    const callId = typeof call.id === "string" && call.id ? call.id : `call_${id}_${offset + index}`;
    try {
      return { id: callId, name: call.name, arguments: stringifyToolValue(call.arguments ?? {}) };
    } catch {
      throw new CapyError("upstream_error", "上游工具参数无法序列化为 JSON");
    }
  });
}

export function streamEvent(step, id, offset = 0) {
  if (step.done)
    throw new CapyError("upstream_unavailable", "上游流在完成前中断");
  const event = step.value;
  if (!isRecord(event) || (event.type === "delta" || event.type === "reasoning"
      || (event.type === "final" && event.text != null)) && typeof event.text !== "string")
    throw new CapyError("upstream_error", "上游流事件格式错误");
  if (event.type === "tool")
    return { type: "tool", calls: outputCalls(event.calls, id, offset) };
  return event;
}

export function encodeToolCallCompletion(id, model, created, calls, usage, text = "", reasoning = "") {
  return new Response(JSON.stringify({
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: text || null,
        ...reasoning ? { reasoning_content: reasoning } : {},
        tool_calls: outputCalls(calls, id).map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments }
        }))
      },
      finish_reason: "tool_calls"
    }],
    usage: usageOf(usage)
  }), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } });
}
export function encodeToolCallStream(meta, calls, usage) {
  const body = [
    encodeChunk(meta, { role: "assistant", content: null }),
    encodeChunk(meta, {
      tool_calls: outputCalls(calls, meta.id).map((call, index) => ({
        index,
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments }
      }))
    }),
    encodeChunk(meta, {}, "tool_calls"),
    ...usage ? [encodeUsageChunk(meta, usage)] : [],
    SSE_DONE
  ].join("");
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
      connection: "keep-alive"
    }
  });
}
// 每个通道独立暂存片尾高代理项。若在此处截断，不能把半个字符放进 JSON。
export function completeText(text) {
  return text.replace(/[\uD800-\uDBFF]$/u, "").toWellFormed();
}
export function createDeltaReader() {
  let pending = "";
  return (text) => {
    const chunk = pending + text;
    const complete = completeText(chunk);
    pending = chunk.slice(complete.length);
    return complete;
  };
}

export function encodeCompletion(id, model, created, text, usage, reasoning = "", finishReason = "stop") {
  return new Response(JSON.stringify({
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: finishReason === "length" && typeof text === "string" ? completeText(text) : text,
        ...reasoning ? { reasoning_content: reasoning } : {}
      },
      finish_reason: finishReason === "length" ? "length" : "stop"
    }],
    usage: usageOf(usage)
  }), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } });
}
export function encodeErrorResponse(error) {
  const body = toOpenAiError(error);
  const retryAfter = retryAfterSeconds(error);
  return new Response(JSON.stringify(body), {
    status: body.error.status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...body.error.status === 401 ? { "x-magpie-sign-in": "expired" } : {},
      ...body.error.status === 429 && retryAfter !== null ? { "retry-after": String(retryAfter) } : {}
    }
  });
}
function encodeSseError(error) {
  return `data: ${JSON.stringify(toOpenAiError(error))}

data: [DONE]

`;
}
const SSE_DONE = `data: [DONE]

`;
export function encodeModelList(models, provider) {
  return new Response(JSON.stringify({
    object: "list",
    data: models.map((model) => ({
      id: model.id,
      object: "model",
      created: 0,
      owned_by: provider,
      name: model.name
    }))
  }), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } });
}
export function encodeChatStream(events, meta, usage, onCancel) {
  const encoder = new TextEncoder;
  const iterator = events[Symbol.asyncIterator]();
  let closed = false;
  let roleSent = false;
  let emitted = false;
  const readText = createDeltaReader();
  const readReasoning = createDeltaReader();
  let text = "";
  let toolText = "";
  let finishReason = "stop";
  const closeUpstream = async () => {
    try {
      await iterator.return?.(undefined);
    } catch {}
  };
  const stream = new ReadableStream({
    async pull(controller) {
      if (closed)
        return;
      const push = (chunk) => {
        if (closed)
          return;
        controller.enqueue(encoder.encode(chunk));
      };
      const sendRole = () => {
        if (roleSent)
          return;
        roleSent = true;
        push(encodeChunk(meta, { role: "assistant", content: "" }));
      };
      const finish = async () => {
        if (closed)
          return;
        push(encodeChunk(meta, {}, finishReason));
        if (usage)
          push(encodeUsageChunk(meta, usage, text + toolText));
        push(SSE_DONE);
        closed = true;
        controller.close();
        await closeUpstream();
      };
      const fail = async (error) => {
        if (closed)
          return;
        push(encodeSseError(error));
        closed = true;
        controller.close();
        await closeUpstream();
      };
      for (;; ) {
        if (closed)
          return;
        let event;
        try {
          const step = await iterator.next();
          if (closed) return;
          event = streamEvent(step, meta.id);
        } catch (error) {
          return fail(error);
        }
        if (event.type === "keepalive") {
          push(encodeSseKeepalive());
          return;
        }
        if (event.type === "reasoning") {
          const part = readReasoning(event.text);
          if (!part) continue;
          sendRole();
          push(encodeReasoningDelta(meta, part));
          return;
        }
        if (event.type === "delta") {
          if (event.fallback) return fail(missingFinalReply());
          const part = readText(event.text);
          if (!part) continue;
          sendRole();
          emitted = true;
          text += part;
          push(encodeContentDelta(meta, part));
          return;
        }
        if (event.type === "final") {
          if (!emitted && event.text) {
            sendRole();
            emitted = true;
            text = completeText(event.text);
            push(encodeContentDelta(meta, text));
            return;
          }
          continue;
        }
        if (event.type === "tool") {
          sendRole();
          toolText += event.calls.map((call) => `${call.name}${call.arguments}`).join("");
          push(encodeChunk(meta, {
            tool_calls: event.calls.map((call, index) => ({
              index,
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: call.arguments }
            }))
          }));
          finishReason = "tool_calls";
          await finish();
          return;
        }
        if (event.type === "error") {
          await fail(event.error);
          return;
        }
        if (event.type === "done") {
          if (event.finishReason === "length")
            finishReason = "length";
          await finish();
          return;
        }
      }
    },
    async cancel(reason) {
      if (closed)
        return;
      closed = true;
      try {
        onCancel?.(reason);
      } catch {}
      try {
        await iterator.return?.(undefined);
      } catch {}
    }
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
      connection: "keep-alive"
    }
  });
}
function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function invalid(message) {
  return new CapyError("invalid_request", message);
}
