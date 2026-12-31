// src/credential.mjs —— 与厂商无关的凭据读取、分类与身份标识
//
// 形状识别由各插件注入；这里不保存凭据、不访问网络，也不读写缓存文件。

import { createHash } from "node:crypto"

function scalar(value) {
  if (typeof value === "string") return value.trim()
  return Number.isFinite(value) && value !== 0 ? String(value) : ""
}

/**
 * 读取原始凭据，优先级为 access → key → token，并去掉首尾空白。
 * refresh 只用于 uidOf 的身份指纹，不在这里冒充可调用上游的访问凭据。
 *
 * @param {{access?: *, key?: *, token?: *}} [auth] magpie 的 auth 对象
 * @returns {string} 没有凭据时返回空串
 */
export function rawCredentialOf(auth) {
  if (!auth) return ""
  for (const candidate of [auth.access, auth.key, auth.token]) {
    const value = scalar(candidate)
    if (value) return value
  }
  return ""
}

/**
 * 计算凭据的 12 位 SHA-256 指纹，仅用于区分账号，不参与鉴权。
 *
 * @param {*} raw 原始凭据
 * @returns {string} 小写十六进制指纹，不包含原始 token
 */
export function fingerprint(raw) {
  return createHash("sha256").update(String(raw || "")).digest("hex").slice(0, 12)
}

/**
 * 读取 auth.metadata；缺失、null 或非对象时返回新的空对象。
 *
 * @param {{metadata?: *}} [auth] magpie 的 auth 对象
 * @returns {Record<string, *>} 原 metadata 对象或空对象
 */
export function metadataOf(auth) {
  return auth?.metadata && typeof auth.metadata === "object" && !Array.isArray(auth.metadata) ? auth.metadata : {}
}

/**
 * 解析凭据种类，严格按 cached.kind → metadata.kind → shape detector 的顺序。
 *
 * shapeDetector 接收原始凭据，可返回种类字符串，或返回带 kind 字段的对象；
 * 未提供探测器、探测器无结果时回退为 "unknown"。前两级已有 kind 时不调用探测器。
 *
 * @param {*} auth magpie 的 auth 对象
 * @param {{kind?: *}} [cached] 调用方已识别并缓存的记录
 * @param {(raw: string) => (string | {kind?: *} | null | undefined)} [shapeDetector] 厂商形状探测器
 * @returns {string}
 */
export function credentialKindOf(auth, cached, shapeDetector) {
  if (cached?.kind) return String(cached.kind)
  const metadataKind = metadataOf(auth).kind
  if (metadataKind) return String(metadataKind)
  if (typeof shapeDetector !== "function") return "unknown"
  const detected = shapeDetector(rawCredentialOf(auth))
  const kind = detected && typeof detected === "object" ? detected.kind : detected
  return kind ? String(kind) : "unknown"
}

// 只规范化 JSON 对象。普通字符串凭据保留原始指纹，数组的元素顺序仍有意义。
function refreshIdentity(value) {
  const raw = scalar(value)
  if (raw && !raw.startsWith("{")) return raw
  try {
    const json = raw || (value && typeof value === "object" && !Array.isArray(value) ? JSON.stringify(value) : "")
    if (!json || !json.startsWith("{")) return raw
    return JSON.stringify(JSON.parse(json), (_, item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item
      return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    })
  } catch {
    return raw
  }
}

/**
 * 解析账号身份，优先级为 record.userId → metadata.userId → auth.uid → 凭据指纹。
 * 指纹是最后回退，绝不直接返回原始 token。
 *
 * @param {*} auth magpie 的 auth 对象
 * @param {{userId?: *}} [record] 厂商用户记录
 * @returns {string} 没有任何身份或凭据时返回空串
 */
export function uidOf(auth, record) {
  const id = scalar(record?.userId) || scalar(metadataOf(auth).userId) || scalar(auth?.uid)
  if (id) return id
  const raw = refreshIdentity(auth?.refresh) || rawCredentialOf(auth)
  return raw ? fingerprint(raw) : ""
}
