#!/usr/bin/env node
// node scripts/setup-dsh-compaction-bridge.mjs              安装或更新
// node scripts/setup-dsh-compaction-bridge.mjs --uninstall  卸载
// 仅管理 DSH_HOME（默认 ~/.dsh）中的独立 Cordis 条目和同名助手。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Script } from "node:vm";

const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const patchFile = path.join(home, "cordis.patch.yml");
const helperFile = path.join(home, "capybridge-compaction-bridge.cjs");
const MARK_START = "# >>> capybridge-compaction-bridge (managed by scripts/setup-dsh-compaction-bridge.mjs)";
const MARK_END = "# <<< capybridge-compaction-bridge";
const CREATED = "# patch-file: created";
const EXISTING = "# patch-file: existing";
const uninstall = process.argv.includes("--uninstall");

// DSH 将 insert 中的相对模块名锚定到补丁所在目录。保留块外的 BOM、空行和换行风格。
function patchText(previous) {
  const text = previous ?? "";
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = text.slice(bom.length);
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = body.split(/(?<=\n)/u);
  let start = -1, end = -1;
  for (const [i, line] of lines.entries()) {
    const marker = line.trimEnd();
    if (marker === MARK_START) {
      if (start !== -1) throw new Error("duplicate_block");
      start = i;
    } else if (marker === MARK_END) {
      if (start === -1 || end !== -1) throw new Error("unexpected_end");
      end = i;
    }
  }
  if (start !== -1 && end === -1) throw new Error("unclosed_block");
  // 只有显式记录为新建的文件才可删除。无来源标记的旧块按已有文件处理。
  const created = start === -1 ? previous === null : lines[start + 1].trimEnd() === CREATED;
  if (uninstall) {
    if (start === -1) return previous;
    lines.splice(start, end - start + 1);
    const remaining = bom + lines.join("");
    return created && !remaining ? null : remaining;
  }
  const block = [
    MARK_START, created ? CREATED : EXISTING,
    "- insert:",
    "    - id: capybridge-compaction-bridge",
    '      name: "./capybridge-compaction-bridge.cjs"',
    MARK_END, "",
  ].join(eol);
  if (start !== -1) lines.splice(start, end - start + 1, block);
  // 没有末尾换行的文件放在块后，卸载时仍能逐字节还原。
  else if (body && !body.endsWith("\n")) lines.unshift(block);
  else lines.push(block);
  return bom + lines.join("");
}

// 只打包主桥使用的无环、静态 ESM 子集。模块以 src/ 下的逻辑路径标识，内置模块只加载一次。
const BUILTINS = new Set(["node:crypto", "node:fs", "node:http", "node:os", "node:path"]);
const ENTRIES = ["src/capy/application/history-digest.mjs", "src/capy/application/tool-sniff.mjs"];

function inlineModule(source, dependency) {
  const imports = [], body = [], exports = [];
  const expose = (name, value) => exports.push(`get ${name}() { return ${value}; }`);
  let cursor = 0;
  for (const match of source.matchAll(/^[ \t]*(import|export)\s+/gmu)) {
    // 仓库的模块声明独占行。由 V8 验证上一段能独立结束，跳过多行注释、字符串和模板内的伪声明。
    const preceding = source.slice(cursor, match.index);
    try { new Script(preceding); } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    body.push(preceding);
    cursor = match.index + match[0].length;
    const rest = source.slice(cursor);
    const importing = match[1] === "import";
    const declaration = /^(?:(?:async\s+)?function\s*\*?\s*|(?:const|let|class)\s+)([\w$]+)/u.exec(rest);
    if (!importing && declaration) {
      expose(declaration[1], declaration[1]);
      continue;
    }
    const clause = /^(\{[^}]*\}|\*\s+as\s+[\w$]+|[\w$]+)(?:\s+from\s+["']([^"'\r\n]+)["'])?[ \t]*;?/u.exec(rest);
    if (!clause || (importing ? !clause[2] : !clause[1].startsWith("{"))) throw new Error("unsupported_module_syntax");
    cursor += clause[0].length;
    const [, bindings, specifier] = clause;
    const from = specifier && dependency(specifier);
    if (!bindings.startsWith("{")) {
      // 默认导入仅用于 Node 内置模块；命名空间导入保留整个模块对象。
      const namespace = bindings.startsWith("*");
      const name = namespace ? bindings.split(/\s+/u)[2] : bindings;
      const value = namespace || BUILTINS.has(specifier) ? from : from + ".default";
      imports.push(`const ${name} = ${value};`);
      continue;
    }
    for (const binding of bindings.slice(1, -1).split(",")) {
      if (!binding.trim()) continue;
      const names = /^([\w$]+)(?:\s+as\s+([\w$]+))?$/u.exec(binding.trim());
      if (!names) throw new Error("unsupported_module_binding");
      const [, original, alias = original] = names;
      const value = from ? `${from}.${original}` : original;
      if (importing) imports.push(`const ${alias} = ${value};`);
      else expose(alias, value);
    }
  }
  body.push(source.slice(cursor));
  return `(() => {\n${imports.join("\n")}\n${body.join("")}\nreturn {\n${exports.join(",\n")}\n};\n})();`;
}

function helperSource() {
  const lines = ['"use strict";', "const __modules = Object.create(null);"];
  const ref = id => `__modules[${JSON.stringify(id)}]`;
  for (const id of BUILTINS) lines.push(`${ref(id)} = require(${JSON.stringify(id)});`);
  const included = new Set();
  const visiting = new Set();
  function include(id) {
    if (included.has(id)) return ref(id);
    if (!/^src\/(?:[\w-]+\/)*[\w-]+\.mjs$/u.test(id) || visiting.has(id)) throw new Error("invalid_module_graph");
    visiting.add(id);
    const source = fs.readFileSync(new URL("../" + id, import.meta.url), "utf8").replaceAll("\r\n", "\n");
    const compiled = inlineModule(source, specifier => {
      if (BUILTINS.has(specifier)) return ref(specifier);
      if (!/^\.\.?\//u.test(specifier)) throw new Error("external_module");
      return include(path.posix.join(path.posix.dirname(id), specifier));
    });
    lines.push(`${ref(id)} = ${compiled}`);
    visiting.delete(id);
    included.add(id);
    return ref(id);
  }
  const entries = ENTRIES.map(include);
  lines.push(`module.exports = (${cordisPlugin.toString()})(${entries.join(", ")}, __modules);\n`);
  const source = lines.join("\n").replaceAll("\r\n", "\n");
  new Script(source); // 只编译，不执行。无法转换时不覆盖已安装的助手。
  return source;
}

function install() {
  const previous = fs.existsSync(patchFile) ? fs.readFileSync(patchFile, "utf8") : null;
  const next = patchText(previous);
  if (!uninstall) {
    const source = helperSource();
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(helperFile, source, "utf8");
  }
  if (next !== previous) {
    if (next !== null) fs.writeFileSync(patchFile, next, "utf8");
    else fs.rmSync(patchFile, { force: true });
  }
  if (uninstall) fs.rmSync(helperFile, { force: true });
}

try {
  install();
  console.log(uninstall ? "已卸载压缩桥接。重启 DSH 后生效。" : "已安装压缩桥接。重启 DSH 后生效。");
} catch {
  console.error("压缩桥接配置失败，请检查目录权限和补丁标记是否完整。");
  process.exitCode = 1;
}

function cordisPlugin(history, sniff, modules) {
  const fs = modules["node:fs"];
  const os = modules["node:os"];
  const path = modules["node:path"];
  const { randomUUID } = modules["node:crypto"];
  const http = modules["node:http"];
  const { hashDigests, sentHistoryOf, withToolChoice, isSystemRole } = history;
  const { sanitizeMessageUserMessages, stripMessageUserEnvelopes } = sniff;

  // DSH 传入的是网关清洗前的可见消息。与网关一样只清洗一次，保留空节点的位置。
  const messageDigestsOf = messages => history.messageDigestsOf(sanitizeMessageUserMessages(messages));
  const replyDigest = message => history.replyDigest(sanitizeMessageUserMessages([message])[0]);
  const historyProjectionOf = (messages, digests = messageDigestsOf(messages)) => history.historyProjectionOf(messages, digests);
  function historyOf(messages) {
    const digests = messageDigestsOf(messages).filter(d => d !== "system");
    return { count: digests.length, hash: hashDigests(digests) };
  }

  const isText = part => ["text", "input_text", "output_text"].includes(part?.type);

  function toolArguments(raw) {
    if (typeof raw === "string") {
      try { raw = JSON.parse(raw); } catch { return raw; }
    }
    return JSON.stringify(raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {});
  }

  // pi-ai Chat Completions 保留 user 文本块，拼接 assistant，换行连接 tool。
  // null 表示 SDK 不发出的节点。计算快照时保留原位置，沿用 messageDigest 的空节点占位。
  function projectMessages(messages, keepSlots = false) {
    const projected = [];
    for (const original of messages) {
      if (!original) return;
      // DSH 内部检查点来源仅供核对替换范围，pi-ai 出口不发送这段元数据。
      const message = original.role === "user" && original.source?.kind === "compact-checkpoint"
        && original.source.compactionId ? { ...original, source: undefined } : original;
      const { role, content } = message;
      if (isSystemRole(role) || !Array.isArray(content)) {
        if (role === "assistant" && !content && !message.toolCalls?.length) {
          if (keepSlots) projected.push(null);
        } else projected.push(message);
        continue;
      }
      const texts = content.filter(isText).map(p => p.text).filter(Boolean);
      if (role === "assistant") {
        const calls = content.filter(p => p.type === "tool-call").map(block => ({
          id: block.id, name: block.name, arguments: toolArguments(block.arguments),
        }));
        const toolCalls = calls.length ? calls : message.toolCalls;
        const text = texts.filter(t => t.trim()).join("");
        if (text || toolCalls?.length) projected.push({ ...message, content: text, ...toolCalls ? { toolCalls } : {} });
        else if (keepSlots) projected.push(null);
      } else if (role === "tool") {
        // 工具图片可能附加独立 user，甚至插入 assistant，不能在这里猜测模型的图片预算。
        if (content.some(p => ["image", "image_url", "input_image"].includes(p.type))) return;
        const text = texts.length ? texts.join("\n") : "(no output)";
        projected.push({ ...message, content: text.trim() ? text : "(no tool output)" });
      } else {
        const parts = content.filter(p => isText(p) ? p.text : ["image", "image_url", "input_image"].includes(p.type));
        if (parts.length) projected.push({ ...message, content: parts });
        else if (keepSlots) projected.push(null);
      }
    }
    return projected;
  }

  function stateDir() {
    const override = process.env.MAGPIE_CAPY_STATE_DIR?.trim();
    if (override) return path.resolve(override);
    const base = process.platform === "win32" ? process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
      : process.platform === "darwin" ? path.join(os.homedir(), "Library", "Application Support")
      : process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
    return path.join(base, "magpie-capy-desktop");
  }

  function discover() {
    const dir = stateDir();
    const file = path.join(dir, "compaction-bridge.json");
    const folder = fs.lstatSync(dir);
    const stat = fs.lstatSync(file);
    if (!folder.isDirectory() || !stat.isFile() || stat.size > 1024) return;
    if (process.platform !== "win32" && [folder, stat].some(s => s.uid !== process.getuid() || (s.mode & 0o077))) return;
    const { version, port, token } = JSON.parse(fs.readFileSync(file, "utf8"));
    if (version === 1 && Number.isInteger(port) && port > 0 && port <= 65535
      && typeof token === "string" && /^[0-9a-f]{64}$/u.test(token)) return { port, token };
  }

  // 每次压缩固定到发现时的实例。只向 IPv4 环回发送白名单字段，不跟随重定向。
  function post(endpoint, route, payload) {
    return new Promise(resolve => {
      let req, timer;
      function finish(value) {
        clearTimeout(timer);
        resolve(value);
      }
      try {
        const body = JSON.stringify(payload);
        req = http.request({
          hostname: "127.0.0.1", port: endpoint.port, path: "/v1/compaction/" + route,
          method: "POST", agent: false, headers: {
            Authorization: "Bearer " + endpoint.token, "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
          },
        }, res => {
          res.on("error", () => finish());
          if (res.statusCode !== 200) {
            res.destroy();
            return finish();
          }
          let data = "";
          res.setEncoding("utf8");
          res.on("data", chunk => {
            data += chunk;
            if (data.length > 4096) {
              res.destroy();
              finish();
            }
          });
          res.on("end", () => {
            try {
              const result = JSON.parse(data);
              finish(result?.ok === true ? result : undefined);
            } catch { finish(); }
          });
        });
        req.on("error", () => finish());
        timer = setTimeout(() => { req.destroy(); finish(); }, 1000);
        req.end(body);
      } catch {
        req?.destroy();
        finish();
      }
    });
  }

  const modelId = value => typeof value === "string" ? value.trim().replace(/^capy\//iu, "") : "";
  function snapshot(session) {
    const nodes = session.surface?.nodes?.slice();
    const messages = session.deriveMessages?.() ?? nodes?.map(seq => session.deriveEventMessage(session.eventAt(seq)));
    if (!Array.isArray(messages) || (nodes && messages.length !== nodes.length)) return;
    const projected = projectMessages(messages, true);
    if (!projected) return;
    const digests = messageDigestsOf(projected);
    return { nodes, messages, projected, digests };
  }

  function begin(agent, trigger, signal) {
    if (signal?.aborted || !["manual", "pressure", "context-overflow"].includes(trigger)) return;
    const endpoint = discover();
    if (!endpoint) return;
    const session = agent.session;
    const sessionId = session.id;
    const mainModel = modelId(session.requestHeader?.()?.config?.model ?? agent.model?.current?.()?.model ?? agent.options?.model);
    if (!sessionId || !mainModel) return;
    const before = snapshot(session);
    if (!before) return;
    const { nodes, projected, digests } = before;
    // 压力检查时本轮问题可能已经入队。上次投递前缀不含上一次回复，也不含其后的待发输入。
    const last = projected.findLastIndex(m => m?.role === "assistant");
    if (last < 0) return;
    const prefix = digests.slice(0, last).filter(d => d !== "system");
    const originalReplyHash = replyDigest(projected[last]);
    return {
      endpoint, session, sessionId, trigger, signal, mainModel, seq: session.seq, nodes, digests,
      originalCount: prefix.length, originalPrefixHash: hashDigests(prefix), originalReplyHash,
    };
  }

  function summaryFields(tx, options) {
    const { session, sessionId, mainModel } = tx;
    const summaryModel = modelId(options.model) || mainModel;
    const projected = projectMessages(options.messages);
    if (!projected) {
      tx.ambiguous = true;
      return;
    }
    const { count, hash } = historyOf(projected);
    if (!count || options.signal?.aborted || tx.signal?.aborted) return;
    // BasicCompactionEngine 在调模型之前写入 start。没有事件接口时仅为摘要分配临时关联号。
    let compactionId = options.compactionId;
    if (session.eventAt && Number.isSafeInteger(tx.seq)) {
      for (let seq = session.seq - 1; seq >= tx.seq; seq--) {
        const event = session.eventAt(seq);
        if (event?.type !== "compaction/start") continue;
        compactionId = event.data.compactionId;
        break;
      }
    }
    if (compactionId) tx.summaryId = compactionId;
    return { sessionId, mainModel, summaryModel, compactionId: compactionId || randomUUID(),
      messageCount: count, messagesHash: hash };
  }

  function commitFields(tx, result) {
    const { session, sessionId, trigger, mainModel, originalCount, originalPrefixHash, originalReplyHash } = tx;
    if (!result || tx.signal?.aborted || tx.ambiguous || !originalCount || !originalReplyHash || session.id !== sessionId) return;
    const { compactionId, shadowedSeqs, shadowedRange } = result;
    if (!compactionId || (tx.summaryId && tx.summaryId !== compactionId)
      || !Array.isArray(shadowedSeqs) || shadowedSeqs.length < 2
      || !shadowedSeqs.every(n => Number.isSafeInteger(n) && n >= 0)
      || new Set(shadowedSeqs).size !== shadowedSeqs.length) return;
    const after = snapshot(session);
    if (!after) return;
    const { nodes, messages, digests } = after;
    const at = messages.findIndex(m => m?.role === "user" && m.source?.kind === "compact-checkpoint"
      && m.source.compactionId === compactionId);
    const removed = shadowedSeqs.length;
    if (at < 0 || digests.length !== tx.digests.length - removed + 1) return;
    if (shadowedRange && (shadowedRange.start !== shadowedSeqs[0] || shadowedRange.end !== shadowedSeqs.at(-1))) return;
    if (tx.nodes && (!nodes || tx.nodes.includes(nodes[at])
      || !shadowedSeqs.every((seq, i) => tx.nodes[at + i] === seq))) return;
    // 不能只凭条数减少提交。替换范围之外的节点和每条消息的摘要都必须保持原样。
    for (let i = 0; i < digests.length; i++) {
      if (i === at) continue;
      const before = i < at ? i : i + removed - 1;
      if (digests[i] !== tx.digests[before] || (tx.nodes && nodes[i] !== tx.nodes[before])) return;
    }
    const checkpoint = digests.filter(d => d !== "system");
    if (checkpoint.length >= tx.digests.filter(d => d !== "system").length) return;
    return { sessionId, compactionId, trigger, mainModel, originalCount, originalPrefixHash, originalReplyHash,
      checkpointCount: checkpoint.length, checkpointHash: hashDigests(checkpoint),
      shadowedCount: removed, retainedCount: checkpoint.length - 1 };
  }

  function exclusive(slot, tx) {
    return Boolean(tx && slot.count === 1 && !slot.ambiguous && slot.tx === tx && !tx.ambiguous && !tx.signal?.aborted);
  }

  function disqualify(slot) {
    slot.ambiguous = true;
    if (slot.tx) slot.tx.ambiguous = true;
  }

  async function* summaryStream(slot, tx, original, receiver, args) {
    let ticketId;
    async function close() {
      if (!ticketId) return;
      const id = ticketId;
      ticketId = undefined;
      try { await post(tx.endpoint, "summary/close", { ticketId: id }); } catch {}
    }
    try {
      // 创建迭代器、开始迭代和收到开票回执之间都可能出现交叠或取消。
      const fields = exclusive(slot, tx) && summaryFields(tx, args[0]);
      if (fields) ticketId = (await post(tx.endpoint, "summary/open", fields))?.ticketId;
      if (!exclusive(slot, tx) || args[0].signal?.aborted) await close();
    } catch {}
    try {
      yield* original.apply(receiver, args);
    } finally {
      await close();
    }
  }

  // Cordis 读取服务方法时可能返回新代理。按属性描述符安装和还原，保留继承关系和调用者 this。
  function wrap(service, key, decorate, undo) {
    if (!service) return;
    const own = Object.getOwnPropertyDescriptor(service, key);
    const original = service[key];
    if (typeof original !== "function") return;
    const value = decorate(original);
    Object.defineProperty(service, key, { configurable: true, writable: true, enumerable: own?.enumerable, value });
    undo.push(() => {
      if (Object.getOwnPropertyDescriptor(service, key)?.value !== value) return;
      if (own) Object.defineProperty(service, key, own);
      else delete service[key];
    });
  }

  function restoreAll(undo) {
    for (const restore of undo.splice(0).reverse()) {
      try { restore(); } catch {}
    }
  }

  function apply(ctx, config) {
    const active = new Map();
    function compact(method) {
      return original => async function (...args) {
        let sessionId;
        try { sessionId = args[0]?.session?.id; } catch {}
        if (!sessionId) return original.apply(this, args);

        // 即使未发现接收端或快照不可用，也要跟踪原方法的整个生命周期。
        // 发生交叠后，直到最后一笔退出前都无法从 sessionId 判断流的归属。
        let slot = active.get(sessionId);
        if (!slot) {
          slot = { count: 0, tx: undefined, ambiguous: false };
          active.set(sessionId, slot);
        }
        if (++slot.count > 1) disqualify(slot);
        try {
          let tx;
          if (!slot.ambiguous) {
            try {
              const manual = method === "compactNow";
              tx = begin(args[0], manual ? "manual" : args[1], args[manual ? 1 : 2]);
              slot.tx = tx;
            } catch {}
          }
          // 只吞掉桥接错误。引擎原有的失败、取消和返回值全部交还原调用方。
          const result = await original.apply(this, args);
          try {
            const fields = exclusive(slot, tx) && commitFields(tx, result);
            if (fields && exclusive(slot, tx)) {
              const response = await post(tx.endpoint, "commit", fields);
              if (!exclusive(slot, tx) && response?.committed !== false) {
                await post(tx.endpoint, "abort", { sessionId, compactionId: fields.compactionId });
              }
            }
          } catch {}
          return result;
        } finally {
          if (--slot.count === 0) active.delete(sessionId);
        }
      };
    }

    function bindLlm(child) {
      const undo = [];
      try {
        wrap(child.get?.("llm") ?? child.llm, "stream", original => function (...args) {
          const options = args[0];
          const slot = options?.purpose === "compaction" && active.get(options.sessionId);
          const tx = slot?.tx;
          if (!exclusive(slot, tx)) return original.apply(this, args);
          return summaryStream(slot, tx, original, this, args);
        }, undo);
      } catch {}
      return () => restoreAll(undo);
    }

    ctx.effect(() => {
      const undo = [];
      for (const method of ["compactNow", "compactIfNeeded"]) {
        try { wrap(ctx.compaction, method, compact(method), undo); } catch {}
      }
      if (typeof ctx.inject !== "function") undo.push(bindLlm(ctx));
      return () => {
        for (const slot of active.values()) disqualify(slot);
        restoreAll(undo);
      };
    });
    // llm 为可选的动态服务。每次重载由对应子上下文负责解绑，主服务无需重启。
    if (typeof ctx.inject === "function") {
      try {
        ctx.inject(["llm"], child => { child.effect(() => bindLlm(child)); });
      } catch {}
    }
  }

  return { name: "capybridge-compaction-bridge", inject: ["compaction"], apply,
    messageDigestsOf, hashDigests, historyOf, replyDigest, sentHistoryOf, historyProjectionOf, withToolChoice, stripMessageUserEnvelopes, projectMessages };
}
