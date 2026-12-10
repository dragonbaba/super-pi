import { createHash, createHmac, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import lockfile from "proper-lockfile";
import { agentDir } from "./config.js";
import { loadActivationKey } from "./activation-key.js";
import { MAX_SCHEMA_BYTES, MAX_TOOL_CATALOG_BYTES, canonicalJsonShape, sanitizeText, validateJsonShape } from "./security.js";

// v2 may contain a first-page-only catalog. Keep the safe path, invalidate its contents.
const CACHE_VERSION = 3;
const EMPTY_CACHE_PAYLOAD = `${JSON.stringify({ version: CACHE_VERSION, entries: [] })}\n`;
// Old keyed entries truncated tool instructions at 1,000 characters (v3) or did not
// retain the destructive annotation that native approval uses (v3.full-description).
const CACHE_FINGERPRINT_DOMAIN = "super-pi.mcp-schema-cache.v4.annotations\0";
const DESTRUCTIVE_ANNOTATIONS = Object.freeze({ destructiveHint: true });
const MAX_CACHE_BYTES = 2 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 16;
const MAX_CACHE_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function defaultCachePath() {
  return path.join(agentDir(), "cache", "mcp-schemas-v1.json");
}

const LOCK_BUSY = Symbol("cache lock busy");
const SHARING_BUSY = Symbol("transient file sharing conflict");
const UNREADABLE = Symbol("unreadable cache");
const LOCK_OPTIONS = Object.freeze({ realpath: false, fs });

function fileFailure(error) {
  // Windows can report a sharing violation during directory removal or atomic
  // replacement. Retry briefly; permanent access denials still fail closed.
  return process.platform === "win32" && (error?.code === "EPERM" || error?.code === "EACCES" || error?.code === "EBUSY")
    ? SHARING_BUSY : false;
}

function tryLock(cachePath) {
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true, mode: 0o700 });
    return lockfile.lockSync(cachePath, LOCK_OPTIONS);
  } catch (error) {
    return error?.code === "ELOCKED" ? LOCK_BUSY : fileFailure(error);
  }
}

function releaseLock(cachePath, release) {
  // proper-lockfile relinquishes its lease before rmdir. On a sharing denial,
  // the release callback cannot be reused. Recover only the same empty directory.
  const lockPath = cachePath + ".lock";
  let owned;
  if (process.platform === "win32") {
    try { owned = fs.lstatSync(lockPath, { bigint: true }); } catch { /* still release the lease */ }
  }
  try { release(); return; }
  catch (error) {
    if (!owned?.isDirectory() || fileFailure(error) !== SHARING_BUSY) return;
  }
  // Only exceptional synchronous cleanup waits here, for at most 30 ms.
  // Persistent denial leaves the directory for the lock library's stale recovery.
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) Atomics.wait(wait, 0, 0, attempt * 10);
    try {
      const current = fs.lstatSync(lockPath, { bigint: true });
      if (current.dev !== owned.dev || current.ino !== owned.ino || current.birthtimeNs !== owned.birthtimeNs
          || current.mtimeNs !== owned.mtimeNs || !current.isDirectory()) return;
      fs.rmdirSync(lockPath);
      return;
    } catch (error) { if (fileFailure(error) !== SHARING_BUSY) return; }
  }
}

function readCache(cachePath, unsafe = undefined) {
  try {
    const info = fs.lstatSync(cachePath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_CACHE_BYTES) return unsafe;
    const text = fs.readFileSync(cachePath, "utf8");
    try { return JSON.parse(text); }
    catch { return null; } // Readable but malformed: eligible for replacement.
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    return unsafe === UNREADABLE && fileFailure(error) === SHARING_BUSY ? SHARING_BUSY : unsafe;
  }
}

function isCurrentCacheEnvelope(data) {
  return data?.version === CACHE_VERSION && Array.isArray(data.entries);
}

function saveCache(cachePath, payload) {
  if (Buffer.byteLength(payload, "utf8") > MAX_CACHE_BYTES) return false;
  try {
    try {
      const existing = fs.lstatSync(cachePath);
      if (!existing.isFile() || existing.isSymbolicLink() || existing.size > MAX_CACHE_BYTES) return false;
    } catch (error) {
      if (error?.code !== "ENOENT") return fileFailure(error);
    }
    const temporary = `${cachePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    fs.writeFileSync(temporary, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
    try { fs.renameSync(temporary, cachePath); }
    catch (error) { try { fs.unlinkSync(temporary); } catch {} throw error; }
    return true;
  } catch (error) {
    return fileFailure(error);
  }
}

// Run before configuration parsing, without needing a key or runtime. The
// startup-local snapshot avoids rereading the cache if configuration succeeds.
export function prepareSchemaCache(cachePath = defaultCachePath()) {
  let data = readCache(cachePath);
  if (data !== undefined && !isCurrentCacheEnvelope(data)) {
    data = undefined;
    const release = tryLock(cachePath);
    if (typeof release === "function") {
      try {
        const current = readCache(cachePath);
        if (isCurrentCacheEnvelope(current)) data = current;
        else if (current !== undefined) saveCache(cachePath, EMPTY_CACHE_PAYLOAD);
      } finally { releaseLock(cachePath, release); }
    }
  }
  return { path: cachePath, data };
}

export function configFingerprint(config, workspace) {
  const material = {
    workspace,
    source: config.source,
    projectScope: config.projectScope,
    transport: config.transport,
    command: config.command,
    args: config.args,
    cwd: config.cwd,
    env: config.env,
    url: config.url,
    headers: config.headers,
    oauth: config.oauth,
    maxTools: config.maxTools,
  };
  return createHash("sha256").update(JSON.stringify(canonicalJsonShape(material))).digest("hex");
}

function isHexDigest(value) {
  if (typeof value !== "string" || value.length !== 64) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) return false;
  }
  return true;
}

function normalizeCachedTool(tool) {
  if (!tool || typeof tool !== "object" || typeof tool.name !== "string" || tool.name.length === 0 || tool.name.length > 512) return null;
  let inputSchema, outputSchema;
  try {
    inputSchema = validateJsonShape(tool.inputSchema ?? { type: "object", properties: {} }, MAX_SCHEMA_BYTES);
    if (tool.outputSchema !== undefined) {
      outputSchema = validateJsonShape(tool.outputSchema, MAX_SCHEMA_BYTES);
      if (outputSchema?.type !== "object") return null;
      outputSchema = canonicalJsonShape(outputSchema);
    }
  }
  catch { return null; }
  if (!inputSchema || inputSchema.type !== "object" || Array.isArray(inputSchema)) return null;
  return {
    name: tool.name,
    description: sanitizeText(tool.description ?? `MCP tool ${tool.name}`, MAX_TOOL_CATALOG_BYTES),
    inputSchema: canonicalJsonShape(inputSchema),
    outputSchema,
    // Cached tools are callable before reconnection, so keep the one hint approval reads.
    // One shared frozen value and a fixed shape; `undefined` is omitted when serialized.
    annotations: tool.annotations?.destructiveHint === true ? DESTRUCTIVE_ANNOTATIONS : undefined,
  };
}

function loadEntries(parsed) {
  const entries = new Map();
  if (!isCurrentCacheEnvelope(parsed)) return entries;
  const now = Date.now();
  for (let i = 0; i < parsed.entries.length && i < MAX_CACHE_ENTRIES; i++) {
    const entry = parsed.entries[i];
    if (!entry || !isHexDigest(entry.fingerprint) || !Number.isFinite(entry.updatedAt) || now - entry.updatedAt > MAX_CACHE_AGE_MS || !Array.isArray(entry.tools) || entry.tools.length > 128) continue;
    const tools = entry.tools.map(normalizeCachedTool);
    if (tools.some((tool) => tool === null)) continue;
    entries.set(entry.fingerprint, {
      fingerprint: entry.fingerprint,
      updatedAt: entry.updatedAt,
      serverInfo: entry.serverInfo && typeof entry.serverInfo === "object"
        ? { name: sanitizeText(entry.serverInfo.name, 80), version: sanitizeText(entry.serverInfo.version, 40) }
        : null,
      tools,
    });
  }
  return entries;
}

export class McpSchemaCache {
  constructor(cachePath = defaultCachePath(), snapshot) {
    this.path = cachePath;
    this.fingerprintKey = loadActivationKey();
    const prepared = snapshot?.path === this.path ? snapshot : prepareSchemaCache(this.path);
    this.entries = loadEntries(this.fingerprintKey && prepared.data);
  }

  fingerprint(config, workspace) {
    if (!this.fingerprintKey) return undefined;
    return createHmac("sha256", this.fingerprintKey).update(CACHE_FINGERPRINT_DOMAIN).update(configFingerprint(config, workspace)).digest("hex");
  }

  get(config, workspace) {
    const fingerprint = this.fingerprint(config, workspace);
    return fingerprint === undefined ? null : this.entries.get(fingerprint) ?? null;
  }

  prepareEntry(config, workspace, tools, serverInfo) {
    const fingerprint = this.fingerprint(config, workspace);
    if (fingerprint === undefined) return false;
    const normalized = tools.map(normalizeCachedTool);
    if (normalized.some((tool) => tool === null)) return false;
    const entry = {
      fingerprint,
      updatedAt: Date.now(),
      serverInfo: serverInfo ? { name: sanitizeText(serverInfo.name, 80), version: sanitizeText(serverInfo.version, 40) } : null,
      tools: normalized,
    };
    // Admission includes the cache envelope. An uncacheable server must not
    // evict its previous entry or unrelated servers while trying to make room.
    const isolatedPayload = `${JSON.stringify({ version: CACHE_VERSION, entries: [entry] })}\n`;
    if (Buffer.byteLength(isolatedPayload, "utf8") > MAX_CACHE_BYTES) return false;
    return { entry, isolatedPayload };
  }

  commit(prepared) {
    const release = tryLock(this.path);
    if (typeof release !== "function") return release;
    try {
      const current = readCache(this.path, UNREADABLE);
      if (current === UNREADABLE) return false;
      if (current === SHARING_BUSY) return current;
      const entries = loadEntries(current);
      const { entry, isolatedPayload } = prepared;
      entries.delete(entry.fingerprint);
      entries.set(entry.fingerprint, entry);
      while (entries.size > MAX_CACHE_ENTRIES) entries.delete(entries.keys().next().value);
      let payload = entries.size === 1 ? isolatedPayload : this.serialize(entries);
      while (Buffer.byteLength(payload, "utf8") > MAX_CACHE_BYTES) {
        entries.delete(entries.keys().next().value);
        payload = this.serialize(entries);
      }
      const saved = saveCache(this.path, payload);
      if (saved !== true) return saved;
      this.entries = entries;
      return true;
    } finally { releaseLock(this.path, release); }
  }

  put(config, workspace, tools, serverInfo) {
    const prepared = this.prepareEntry(config, workspace, tools, serverInfo);
    return !!prepared && this.commit(prepared) === true;
  }

  async putAsync(config, workspace, tools, serverInfo, signal) {
    if (signal?.aborted) return false;
    const prepared = this.prepareEntry(config, workspace, tools, serverInfo);
    if (!prepared) return false;
    const deadline = Date.now() + config.startupTimeoutMs;
    let sharingRetries = 3;
    for (let backoff = 10; ; backoff = Math.min(250, backoff * 2)) {
      const result = this.commit(prepared);
      if (result === SHARING_BUSY) {
        if (sharingRetries-- === 0) return false;
      } else if (result !== LOCK_BUSY) return result;
      const remaining = deadline - Date.now();
      if (!(remaining > 0)) return false;
      try { await delay(Math.min(backoff, remaining), undefined, { signal }); }
      catch (error) { if (signal?.aborted) return false; throw error; }
      if (signal?.aborted) return false;
    }
  }

  serialize(entries = this.entries) {
    return `${JSON.stringify({ version: CACHE_VERSION, entries: [...entries.values()] })}\n`;
  }
}
