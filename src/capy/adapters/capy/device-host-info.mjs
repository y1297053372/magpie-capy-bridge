import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectGitRepo } from "../../domain/workspace.mjs";
import { dpapiProtect, dpapiUnprotect } from "../platform/dpapi.mjs";

const HEADLESS_NAME = "magpie-headless";
const STATE_VERSION = 1;

export function newInstallId() {
  return `inst_${randomUUID().replaceAll("-", "")}`;
}
export function deviceOs() {
  if (process.platform === "win32")
    return "win32";
  if (process.platform === "darwin")
    return "darwin";
  return "linux";
}
export function deviceArch() {
  return process.arch === "arm64" ? "arm64" : "x86_64";
}
const HARDWARE_INVALID = new Set([
  "",
  "none",
  "n/a",
  "na",
  "invalid",
  "default string",
  "not specified",
  "not applicable",
  "system product name",
  "system manufacturer",
  "system version",
  "to be filled by o.e.m.",
  "to be filled by oem",
  "o.e.m.",
  "oem",
  "unknown"
]);
const HARDWARE_CLOUD_VENDORS = [
  "amazon ec2",
  "google",
  "digitalocean",
  "hetzner",
  "linode",
  "akamai",
  "vultr",
  "oracle cloud",
  "alibaba cloud",
  "scaleway",
  "ovh"
];
const HARDWARE_LAPTOP_CHASSIS = new Set([8, 9, 10, 11, 12, 14, 30, 31, 32]);
const HARDWARE_DESKTOP_CHASSIS = new Set([3, 4, 5, 6, 7, 13, 15, 16, 24, 34, 35, 36]);
const HARDWARE_SERVER_CHASSIS = new Set([17, 23, 25, 28, 29]);
const WINDOWS_HARDWARE_SCRIPT = [
  "$cs = Get-CimInstance Win32_ComputerSystem",
  "$csp = Get-CimInstance Win32_ComputerSystemProduct",
  "$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1",
  "$enc = Get-CimInstance Win32_SystemEnclosure | Select-Object -First 1",
  "$os = Get-CimInstance Win32_OperatingSystem",
  "[pscustomobject]@{ vendor = $cs.Manufacturer; model = $cs.Model; version = $csp.Version; pcSystemType = $cs.PCSystemType; chassis = @($enc.ChassisTypes); chip = $cpu.Name; osName = $os.Caption; osVersion = $os.Version } | ConvertTo-Json -Compress"
].join("; ");
let windowsHardwareProbePromise = null;

function hardwareText(value) {
  const text = String(value ?? "")
    .replace(/[\p{Cc}\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!text || HARDWARE_INVALID.has(text.toLowerCase()))
    return "";
  return text.slice(0, 128);
}
export function hardwareInfo() {
  const cpus = os.cpus();
  const chip = hardwareText(cpus[0]?.model);
  const cpuCores = cpus.length > 0 ? cpus.length : undefined;
  const memoryBytes = os.totalmem() > 0 ? os.totalmem() : undefined;
  const osName = hardwareText(os.version() || os.type());
  const osVersion = hardwareText(os.release());
  return {
    ...chip ? { chip } : {},
    ...cpuCores ? { cpuCores } : {},
    ...memoryBytes ? { memoryBytes } : {},
    ...osName ? { osName } : {},
    ...osVersion ? { osVersion } : {}
  };
}
function windowsPowerShellPath() {
  const root = String(process.env.SystemRoot ?? process.env.WINDIR ?? "").trim();
  if (root && /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(root))
    return path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return "powershell.exe";
}
function runWindowsHardwareProbe() {
  return new Promise((resolve) => {
    try {
      execFile(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_HARDWARE_SCRIPT], {
        timeout: 4000,
        windowsHide: true,
        maxBuffer: 1 << 20,
        encoding: "utf8"
      }, (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        try {
          const parsed = JSON.parse(String(stdout ?? "").trim());
          resolve(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null);
        } catch {
          resolve(null);
        }
      });
    } catch {
      resolve(null);
    }
  });
}
function hardwareNumbers(value) {
  const list = Array.isArray(value) ? value : [value];
  return list.map((item) => Number(item)).filter((item) => Number.isFinite(item));
}
function windowsFormFactor(vendor, chassis, pcSystemType) {
  if (HARDWARE_CLOUD_VENDORS.some((prefix) => vendor.toLowerCase().startsWith(prefix)))
    return "cloud";
  if (chassis.some((code) => HARDWARE_SERVER_CHASSIS.has(code)))
    return "server";
  if (chassis.some((code) => HARDWARE_LAPTOP_CHASSIS.has(code)))
    return "laptop";
  if (chassis.some((code) => HARDWARE_DESKTOP_CHASSIS.has(code)))
    return "desktop";
  if (pcSystemType === 2 || pcSystemType === 8)
    return "laptop";
  if (pcSystemType === 4 || pcSystemType === 5 || pcSystemType === 7)
    return "server";
  if (pcSystemType === 1 || pcSystemType === 3)
    return "desktop";
  return "";
}
function mergeWindowsHardware(base, probe) {
  const vendor = hardwareText(probe.vendor);
  const rawModel = hardwareText(probe.model);
  const version = hardwareText(probe.version);
  const lenovoModel = vendor.toLowerCase() === "lenovo" ? version : "";
  const model = lenovoModel || rawModel;
  const modelIdentifier = lenovoModel ? rawModel : "";
  const formFactor = windowsFormFactor(vendor, hardwareNumbers(probe.chassis), Number(probe.pcSystemType));
  const chip = hardwareText(probe.chip) || base.chip || "";
  const osName = hardwareText(probe.osName) || base.osName || "";
  const osVersion = hardwareText(probe.osVersion) || base.osVersion || "";
  return {
    ...formFactor ? { formFactor } : {},
    ...vendor ? { vendor } : {},
    ...model ? { model } : {},
    ...modelIdentifier ? { modelIdentifier } : {},
    ...chip ? { chip } : {},
    ...base.cpuCores ? { cpuCores: base.cpuCores } : {},
    ...base.memoryBytes ? { memoryBytes: base.memoryBytes } : {},
    ...osName ? { osName } : {},
    ...osVersion ? { osVersion } : {}
  };
}
export async function probeHardware(options = {}) {
  const base = hardwareInfo();
  const platform = options.platform ?? process.platform;
  if (platform !== "win32")
    return base;
  let probe = options.probe;
  if (probe === undefined) {
    if (!windowsHardwareProbePromise) {
      windowsHardwareProbePromise = runWindowsHardwareProbe().then((result) => {
        if (!result)
          windowsHardwareProbePromise = null;
        return result;
      }).catch(() => {
        windowsHardwareProbePromise = null;
        return null;
      });
    }
    probe = await windowsHardwareProbePromise;
  }
  return probe && typeof probe === "object" && !Array.isArray(probe) ? mergeWindowsHardware(base, probe) : base;
}
export function defaultDeviceName() {
  const override = String(process.env.MAGPIE_CAPY_DEVICE_NAME ?? "").trim();
  if (override)
    return override.slice(0, 80);
  let host = "";
  try {
    host = os.hostname();
  } catch {}
  let user = "";
  try {
    user = os.userInfo().username;
  } catch {}
  if (!user)
    user = String(process.env.USERNAME ?? process.env.USER ?? "").trim();
  const raw = host || user || "capy-headless";
  return raw.replace(/[^A-Za-z0-9._@-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 80) || "capy-headless";
}
export function resolveWorktreeBase(explicit) {
  const raw = explicit?.trim() || process.env.MAGPIE_CAPY_WORKTREE_BASE?.trim() || "";
  if (!raw)
    return path.join(os.homedir(), ".capy", "worktrees");
  if (raw.startsWith("~/"))
    return path.join(os.homedir(), raw.slice(2));
  return raw;
}
export function linkedWorkspaces(workspace) {
  if (!workspace || workspace.kind !== "linked")
    return [];
  const entries = new Map();
  const add = (rawRoot, repo) => {
    const root = path.resolve(rawRoot);
    const key = process.platform === "win32" ? root.toLowerCase() : root;
    let entry = entries.get(key);
    if (!entry) {
      entry = { root, repos: [] };
      entries.set(key, entry);
    }
    if (repo && !entry.repos.includes(repo))
      entry.repos.push(repo);
  };
  add(workspace.root);
  if (workspace.roots) {
    for (const [repo, root] of Object.entries(workspace.roots))
      add(root, repo);
  }
  return [...entries.values()].map(({ root, repos }) => {
    const missing = !fs.existsSync(root);
    if (repos.length === 0 && !missing) {
      const detected = detectGitRepo(root);
      if (detected)
        repos.push(detected);
    }
    return {
      root,
      repos,
      dirty: false,
      insertions: 0,
      deletions: 0,
      missing
    };
  });
}
export function stateDir() {
  const override = String(process.env.MAGPIE_CAPY_STATE_DIR ?? "").trim();
  if (override)
    return path.resolve(override);
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "magpie-capy-desktop");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "magpie-capy-desktop");
  }
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "magpie-capy-desktop");
}

export class FileSecretStore {
  baseDir;
  onWarn;
  prepared = false;
  warnedPlaintext = false;
  constructor(baseDir = stateDir(), options = {}) {
    this.baseDir = baseDir;
    this.onWarn = options.onWarn;
  }
  async load(account) {
    try {
      const doc = JSON.parse(fs.readFileSync(this.fileOf(account), "utf8"));
      if (doc.version !== STATE_VERSION)
        return null;
      const orgId = String(doc.orgId ?? "");
      const deviceId = String(doc.deviceId ?? "");
      const name = String(doc.name ?? HEADLESS_NAME);
      const installId = typeof doc.installId === "string" ? doc.installId.trim() : "";
      const token = typeof doc.token === "string" ? doc.token : typeof doc.tokenCiphertext === "string" ? (await dpapiUnprotect(Buffer.from(doc.tokenCiphertext, "base64"))).toString("utf8") : "";
      if (!orgId || !deviceId || !token.startsWith("capyd_"))
        return null;
      return { orgId, deviceId, name, token, ...installId ? { installId } : {} };
    } catch {
      return null;
    }
  }
  async save(account, credential) {
    this.prepare();
    const file = this.fileOf(account);
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const secret = process.platform === "win32" ? { tokenCiphertext: await dpapiProtect(credential.token) } : { token: credential.token };
    try {
      fs.writeFileSync(tmp, JSON.stringify({
        version: STATE_VERSION,
        orgId: credential.orgId,
        deviceId: credential.deviceId,
        name: credential.name,
        ...credential.installId ? { installId: credential.installId } : {},
        ...secret
      }, null, 2), { mode: 384 });
      if (process.platform !== "win32")
        fs.chmodSync(tmp, 384);
      fs.renameSync(tmp, file);
    } catch (error) {
      try {
        fs.unlinkSync(tmp);
      } catch {}
      throw error;
    }
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(file, 384);
      } catch {}
    }
    this.warnPlaintextOnce(file);
  }
  async clear(account) {
    try {
      fs.unlinkSync(this.fileOf(account));
    } catch {}
  }
  prepare() {
    if (this.prepared)
      return;
    this.prepared = true;
    try {
      fs.mkdirSync(this.baseDir, { recursive: true, mode: 448 });
    } catch {}
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(this.baseDir, 448);
      } catch {}
    }
    this.cleanupTemps();
  }
  cleanupTemps() {
    let names;
    try {
      names = fs.readdirSync(this.baseDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith(".tmp"))
        continue;
      try {
        fs.unlinkSync(path.join(this.baseDir, name));
      } catch {}
    }
  }
  warnPlaintextOnce(file) {
    if (this.warnedPlaintext || process.platform === "win32")
      return;
    this.warnedPlaintext = true;
    this.onWarn?.(`设备 token 以明文保存在 ${file}（非 Windows 没有 DPAPI；目录 0700、文件 0600 已设置）`);
  }
  fileOf(account) {
    const safe = account.replace(/[^A-Za-z0-9._-]+/gu, "_").slice(0, 120);
    return path.join(this.baseDir, `headless-${safe}.json`);
  }
}
