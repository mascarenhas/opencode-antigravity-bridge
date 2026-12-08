import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { spawnAgy } from "./platform.mjs"
import {
  AGY_SCHEMA_CONTRACT,
  DEFAULT_BRIDGE_AGENT_BODY,
  VALIDATED_SYNTHESIS_VERSIONS,
  encodeChatToolCall,
  encodeGenericToolStep,
  encodePlannerResponseStep,
  encodeStepMetadata,
  encodeTrajectoryMetadataBlob,
  encodeUserInputStep,
  isValidatedSynthesisVersion,
  normalizeValidatedVersion,
  validateMetadataBlobWire,
} from "./protobuf.mjs"

export { VALIDATED_SYNTHESIS_VERSIONS, isValidatedSynthesisVersion, normalizeValidatedVersion }

export const USER_STEP_MAX_BYTES = 160_000
export const PLANNER_STEP_MAX_BYTES = 180_000
export const GENERIC_STEP_MAX_BYTES = 44_000
export const OFFICIAL_ACP_PROMPT_TEXT_BYTES = 180_000
// Text-envelope / URI label reserve per image inside per-step text budgets ONLY.
// Decoded binary media memory is bounded separately by SYNTHETIC_MAX_IMAGE_BYTES
// and SYNTHETIC_MAX_TOTAL_MEDIA_BYTES below.
export const IMAGE_TEXT_ENVELOPE_RESERVE = 1_024
export const SYNTHETIC_MAX_IMAGE_BYTES = 10 * 1024 * 1024
export const SYNTHETIC_MAX_TOTAL_MEDIA_BYTES = 32 * 1024 * 1024
export const SYNTHETIC_MAX_TOTAL_IMAGES = 64
export const TURN1_CONSERVATIVE_RATIO = 0.80
export const DEFAULT_SCHEMA_PROBE_TIMEOUT_MS = 15_000

const SUPPORTED_TOOL_HISTORY_MODEL_RE = /^(?:gemini|claude)(?:[-.]|$)/i
const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])
const SERVER_TOOL_BLOCK_TYPES = new Set([
  "server_tool_use",
  "mcp_tool_use",
  "web_search_tool_result",
  "web_fetch_tool_result",
  "code_execution_tool_result",
  "bash_code_execution_tool_result",
  "text_editor_code_execution_tool_result",
  "tool_search_tool_result",
  "mcp_tool_result",
  "advisor_tool_result",
  "container_upload",
])
const UUID_DB_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.db$/i
const PUBLISH_UNSUPPORTED_CODES = new Set(["ENOTSUP", "EXDEV", "EPERM", "ENOSYS", "EACCES", "EROFS"])

const AGY_SQLITE_DDL = `
PRAGMA journal_mode = WAL;
PRAGMA user_version = ${AGY_SCHEMA_CONTRACT.userVersion};
CREATE TABLE \`trajectory_meta\` (\`trajectory_id\` text,\`cascade_id\` text,\`trajectory_type\` integer,\`source\` integer,PRIMARY KEY (\`trajectory_id\`));
CREATE TABLE \`steps\` (\`idx\` integer,\`step_type\` integer NOT NULL DEFAULT 0,\`status\` integer NOT NULL DEFAULT 0,\`has_subtrajectory\` numeric NOT NULL DEFAULT false,\`metadata\` blob,\`error_details\` blob,\`permissions\` blob,\`task_details\` blob,\`render_info\` blob,\`step_payload\` blob,\`step_format\` integer NOT NULL DEFAULT 0,PRIMARY KEY (\`idx\`));
CREATE INDEX \`idx_steps_status\` ON \`steps\`(\`status\`);
CREATE INDEX \`idx_steps_step_type\` ON \`steps\`(\`step_type\`);
CREATE TABLE \`gen_metadata\` (\`idx\` integer,\`data\` blob,\`size\` integer NOT NULL DEFAULT 0,PRIMARY KEY (\`idx\`));
CREATE TABLE \`executor_metadata\` (\`idx\` integer,\`data\` blob,PRIMARY KEY (\`idx\`));
CREATE TABLE \`parent_references\` (\`idx\` integer,\`data\` blob,PRIMARY KEY (\`idx\`));
CREATE TABLE \`trajectory_metadata_blob\` (\`id\` text DEFAULT "main",\`data\` blob,PRIMARY KEY (\`id\`));
CREATE TABLE \`battle_mode_infos\` (\`idx\` integer,\`data\` blob,PRIMARY KEY (\`idx\`));
`

export class SyntheticSessionError extends Error {
  constructor(code, message, { statusCode = 400 } = {}) {
    super(message)
    this.name = "SyntheticSessionError"
    this.code = code
    this.statusCode = statusCode
    this.noRetry = true
  }
}

export function isNativeToolHistoryModel(model) {
  return SUPPORTED_TOOL_HISTORY_MODEL_RE.test(String(model || "").trim())
}

// Enforced Turn-1 UTF-8 text admission guard (0.80 x resolvedCompactThreshold x 3).
// At 1,048,576 tokens this equals 2,516,582 bytes (2.40 MiB), strictly below
// unmodified agy's ~0.85x (~2.55 MiB) unmeasured-step prefix cutoff.
export function turn1TextByteBudget(resolvedCompactThreshold) {
  if (!Number.isSafeInteger(resolvedCompactThreshold) || resolvedCompactThreshold <= 0) return 0
  return Math.floor(TURN1_CONSERVATIVE_RATIO * resolvedCompactThreshold * 3)
}

const require = createRequire(import.meta.url)

function makeBunAdapter(Database) {
  return {
    runtime: "bun:sqlite",
    openWriter(filePath) {
      const db = new Database(filePath, { create: true })
      const statements = new Set()
      return {
        exec(sql) { db.exec(sql) },
        run(sql, ...params) {
          const stmt = db.query(sql)
          statements.add(stmt)
          try {
            stmt.run(...params)
          } finally {
            statements.delete(stmt)
            try { stmt.finalize() } catch {}
          }
        },
        prepare(sql) {
          const stmt = db.query(sql)
          statements.add(stmt)
          let finalized = false
          return {
            run(...params) { stmt.run(...params) },
            finalize() {
              if (finalized) return
              finalized = true
              statements.delete(stmt)
              try { stmt.finalize() } catch {}
            },
          }
        },
        close() {
          for (const stmt of statements) {
            try { stmt.finalize() } catch {}
          }
          statements.clear()
          db.close()
        },
      }
    },
    openReader(filePath) {
      const db = new Database(filePath, { readonly: true })
      const statements = []
      return {
        all(sql, ...params) {
          const stmt = db.query(sql)
          statements.push(stmt)
          return stmt.all(...params)
        },
        get(sql, ...params) {
          const stmt = db.query(sql)
          statements.push(stmt)
          return stmt.get(...params) ?? null
        },
        close() {
          for (const stmt of statements) {
            try { stmt.finalize() } catch {}
          }
          statements.length = 0
          db.close()
        },
      }
    },
  }
}

function makeNodeAdapter(DatabaseSync) {
  return {
    runtime: "node:sqlite",
    openWriter(filePath) {
      const db = new DatabaseSync(filePath)
      return {
        exec(sql) { db.exec(sql) },
        run(sql, ...params) { db.prepare(sql).run(...params) },
        prepare(sql) {
          const stmt = db.prepare(sql)
          return {
            run(...params) { stmt.run(...params) },
            finalize() {},
          }
        },
        close() { db.close() },
      }
    },
    openReader(filePath) {
      const db = new DatabaseSync(filePath, { readOnly: true })
      return {
        all(sql, ...params) { return db.prepare(sql).all(...params) },
        get(sql, ...params) { return db.prepare(sql).get(...params) ?? null },
        close() { db.close() },
      }
    },
  }
}

let cachedDefaultAdapter = undefined

export function loadSqliteAdapter({ requireFn = require, preferBun = typeof process?.versions?.bun === "string", useCache = false } = {}) {
  if (useCache && cachedDefaultAdapter !== undefined) return cachedDefaultAdapter
  let adapter = null
  if (preferBun) {
    try {
      const { Database } = requireFn("bun:sqlite")
      if (Database) adapter = makeBunAdapter(Database)
    } catch {}
  }
  if (!adapter) {
    try {
      const { DatabaseSync } = requireFn("node:sqlite")
      if (DatabaseSync) adapter = makeNodeAdapter(DatabaseSync)
    } catch {}
  }
  if (!adapter && !preferBun) {
    try {
      const { Database } = requireFn("bun:sqlite")
      if (Database) adapter = makeBunAdapter(Database)
    } catch {}
  }
  if (useCache) cachedDefaultAdapter = adapter
  return adapter
}

export function sqliteAvailability(options = {}) {
  const adapter = loadSqliteAdapter({ ...options, useCache: !options.requireFn && options.preferBun === undefined })
  if (adapter) return { available: true, runtime: adapter.runtime, reason: null }
  return {
    available: false,
    runtime: null,
    reason: "sqlite_unavailable",
  }
}

export function hasSqliteWriter(options = {}) {
  return sqliteAvailability(options).available
}

function normalizeColumnType(type) {
  return String(type ?? "").trim().toUpperCase()
}

function normalizeDefaultValue(value) {
  if (value === null || value === undefined) return null
  const trimmed = String(value).trim()
  if ((trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith("\"") && trimmed.endsWith("\""))) {
    return trimmed.slice(1, -1)
  }
  if (/^(?:true|false)$/i.test(trimmed)) return trimmed.toLowerCase()
  return trimmed
}

export function inspectSessionDbSchema(dbPath, { openReader } = {}) {
  const readerFactory = openReader || loadSqliteAdapter({ useCache: true })?.openReader
  if (!readerFactory) return { ok: false, reason: "sqlite_unavailable" }
  let db = null
  try {
    db = readerFactory(dbPath)
    const uvRow = db.get("PRAGMA user_version")
    const userVersion = Number(uvRow?.user_version ?? uvRow?.USER_VERSION ?? -1)
    if (userVersion !== AGY_SCHEMA_CONTRACT.userVersion) {
      return {
        ok: false,
        reason: `user_version_mismatch:expected_${AGY_SCHEMA_CONTRACT.userVersion}_got_${userVersion}`,
        userVersion,
      }
    }

    const masterRows = db.all("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")
    const tableSet = new Set(masterRows.filter(r => r.type === "table").map(r => r.name))
    const indexSet = new Set(masterRows.filter(r => r.type === "index").map(r => r.name))

    const missingTables = []
    const missingColumns = {}
    const extraColumns = {}
    const columnMismatches = {}
    for (const [table, expectedCols] of Object.entries(AGY_SCHEMA_CONTRACT.tableColumns)) {
      if (!tableSet.has(table)) {
        missingTables.push(table)
        continue
      }
      const infoRows = db.all(`PRAGMA table_info(\`${table}\`)`)
      const byName = new Map(infoRows.map(r => [r.name, r]))
      const expectedNames = new Set(expectedCols.map(c => c.name))

      const missing = []
      const mismatched = []
      for (const spec of expectedCols) {
        const actual = byName.get(spec.name)
        if (!actual) {
          missing.push(spec.name)
          continue
        }
        const actualType = normalizeColumnType(actual.type)
        const actualNotNull = Number(actual.notnull ? 1 : 0)
        const actualDefault = normalizeDefaultValue(actual.dflt_value)
        const actualPk = Number(actual.pk || 0)
        if (actualType !== spec.type ||
          actualNotNull !== spec.notnull ||
          actualDefault !== spec.dflt_value ||
          actualPk !== spec.pk) {
          mismatched.push({
            name: spec.name,
            expected: spec,
            actual: { name: spec.name, type: actualType, notnull: actualNotNull, dflt_value: actualDefault, pk: actualPk },
          })
        }
      }
      const extras = infoRows
        .filter(r => !expectedNames.has(r.name))
        .map(r => ({
          name: r.name,
          type: normalizeColumnType(r.type),
          notnull: Number(r.notnull ? 1 : 0),
          dflt_value: normalizeDefaultValue(r.dflt_value),
          pk: Number(r.pk || 0),
        }))
      if (missing.length > 0) missingColumns[table] = missing
      if (mismatched.length > 0) columnMismatches[table] = mismatched
      if (extras.length > 0) extraColumns[table] = extras
    }

    const missingIndexes = []
    const indexMismatches = {}
    for (const [idxName, spec] of Object.entries(AGY_SCHEMA_CONTRACT.indexDefs)) {
      if (!indexSet.has(idxName)) {
        missingIndexes.push(idxName)
        continue
      }
      if (!tableSet.has(spec.table)) continue
      const listRows = db.all(`PRAGMA index_list(\`${spec.table}\`)`)
      const idxRow = listRows.find(r => r.name === idxName)
      if (!idxRow) {
        indexMismatches[idxName] = { expected: spec, actual: { table: null, unique: null, columns: [] } }
        continue
      }
      const cols = db.all(`PRAGMA index_info(\`${idxName}\`)`)
        .sort((a, b) => Number(a.seqno) - Number(b.seqno))
        .map(r => r.name)
      const actualUnique = Number(idxRow.unique ? 1 : 0)
      const colsMatch = cols.length === spec.columns.length && cols.every((c, i) => c === spec.columns[i])
      if (actualUnique !== spec.unique || !colsMatch) {
        indexMismatches[idxName] = {
          expected: spec,
          actual: { table: spec.table, unique: actualUnique, columns: cols },
        }
      }
    }

    if (missingTables.length ||
      Object.keys(missingColumns).length ||
      Object.keys(extraColumns).length ||
      Object.keys(columnMismatches).length ||
      missingIndexes.length ||
      Object.keys(indexMismatches).length) {
      return {
        ok: false,
        reason: "sqlite_schema_drift",
        userVersion,
        missingTables,
        missingColumns,
        extraColumns,
        columnMismatches,
        missingIndexes,
        indexMismatches,
      }
    }

    const metaRow = db.get("SELECT trajectory_id, cascade_id, trajectory_type, source FROM trajectory_meta LIMIT 1")
    if (!metaRow ||
      Number(metaRow.trajectory_type) !== AGY_SCHEMA_CONTRACT.trajectoryType ||
      Number(metaRow.source) !== AGY_SCHEMA_CONTRACT.trajectorySource) {
      return {
        ok: false,
        reason: "trajectory_meta_mismatch",
        userVersion,
        trajectoryMeta: metaRow || null,
      }
    }

    const blobRow = db.get("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
    const blobBytes = blobRow?.data instanceof Uint8Array
      ? blobRow.data
      : blobRow?.data ? Buffer.from(blobRow.data) : null
    if (!blobBytes || blobBytes.length === 0) {
      return { ok: false, reason: "trajectory_metadata_blob_missing", userVersion }
    }
    const blobCheck = validateMetadataBlobWire(blobBytes)
    if (!blobCheck.ok) {
      return { ok: false, reason: blobCheck.reason, userVersion, metadataBlob: blobCheck }
    }

    return {
      ok: true,
      userVersion,
      tables: [...tableSet].sort(),
      indexes: [...indexSet].sort(),
      trajectoryMeta: {
        trajectory_type: Number(metaRow.trajectory_type),
        source: Number(metaRow.source),
      },
      metadataBlob: blobCheck,
    }
  } catch (error) {
    return { ok: false, reason: `sqlite_inspect_error:${error?.message || String(error)}` }
  } finally {
    if (db) {
      try { db.close() } catch {}
    }
  }
}

const schemaProbeCache = new Map()
const schemaProbeInflight = new Map()

export function clearSchemaProbeCache() {
  schemaProbeCache.clear()
  schemaProbeInflight.clear()
}

function binaryIdentityKey(agyPath, expectedVersion = "", allowUnvalidatedVersion = false) {
  try {
    const canonical = fs.realpathSync(agyPath)
    const stat = fs.statSync(canonical)
    return `${canonical}|${stat.size}|${stat.mtimeMs}|${expectedVersion || ""}|${allowUnvalidatedVersion ? "allow-unval" : "strict"}`
  } catch {
    return null
  }
}

export function getCachedSchemaProbe(agyPath, expectedVersion = "") {
  if (!agyPath) return null
  if (expectedVersion && !isValidatedSynthesisVersion(expectedVersion)) {
    return {
      compatible: false,
      reason: "unvalidated_agy_version",
      version: expectedVersion,
      versionValidated: false,
      schemaChecked: false,
    }
  }
  const key = binaryIdentityKey(agyPath, expectedVersion, false)
  return key ? schemaProbeCache.get(key) || null : null
}

function buildSterileProbeEnv({ homeDir, xdgConfig, xdgData, xdgState, platform = process.platform, baseEnv = process.env }) {
  const env = {
    PATH: baseEnv.PATH || baseEnv.Path || (platform === "win32" ? "" : "/usr/bin:/bin"),
    HOME: homeDir,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    XDG_STATE_HOME: xdgState,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  }
  if (platform === "win32") {
    env.USERPROFILE = homeDir
    env.APPDATA = xdgConfig
    env.LOCALAPPDATA = xdgData
    for (const key of ["SystemRoot", "SYSTEMROOT", "ComSpec", "COMSPEC", "PATHEXT", "TEMP", "TMP"]) {
      if (baseEnv[key]) env[key] = baseEnv[key]
    }
  }
  return env
}

function buildBridgeAgentMarkdown(agentBody = DEFAULT_BRIDGE_AGENT_BODY) {
  return [
    "---",
    "name: magpie-bridge",
    "description: Bridges only client-declared tools",
    "mainAgent: true",
    "subagent: false",
    "tools: []",
    "inheritMcp: false",
    "inheritCustomizations: false",
    "excludeDefaultComponents: true",
    "---",
    agentBody,
    "",
  ].join("\n")
}

function waitForExit(child, timeoutMs = 3_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise(resolve => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve()
    }
    child.once("exit", finish)
    child.once("close", finish)
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL") } catch {}
      finish()
    }, timeoutMs)
    timer.unref?.()
  })
}

export async function runSterileSchemaProbe(agyPath, {
  expectedVersion = null,
  allowUnvalidatedVersion = false,
  timeoutMs = DEFAULT_SCHEMA_PROBE_TIMEOUT_MS,
  spawnAgyFn = spawnAgy,
  openReader,
  tempRoot = os.tmpdir(),
  agentBody = DEFAULT_BRIDGE_AGENT_BODY,
  signal = null,
} = {}) {
  if (!openReader && !hasSqliteWriter()) {
    return {
      compatible: false,
      reason: "sqlite_unavailable",
      version: expectedVersion,
      versionValidated: expectedVersion ? isValidatedSynthesisVersion(expectedVersion) : false,
      schemaChecked: false,
    }
  }
  if (signal?.aborted) {
    return {
      compatible: false,
      reason: "probe_aborted",
      version: expectedVersion,
      versionValidated: expectedVersion ? isValidatedSynthesisVersion(expectedVersion) : false,
      schemaChecked: false,
    }
  }
  const tmpDir = fs.mkdtempSync(path.join(tempRoot, "agy-schema-probe-"))
  let child = null
  let onAbort = null
  try {
    try { fs.chmodSync(tmpDir, 0o700) } catch {}
    const geminiDir = path.join(tmpDir, "gemini")
    const homeDir = path.join(tmpDir, "home")
    const xdgConfig = path.join(tmpDir, "xdg-config")
    const xdgData = path.join(tmpDir, "xdg-data")
    const xdgState = path.join(tmpDir, "xdg-state")
    const wsDir = path.join(tmpDir, "ws")
    const agentDir = path.join(wsDir, ".agents", "agents", "magpie-bridge")
    for (const dir of [geminiDir, homeDir, xdgConfig, xdgData, xdgState, agentDir]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    }
    fs.writeFileSync(path.join(agentDir, "agent.md"), buildBridgeAgentMarkdown(agentBody), { mode: 0o600 })

    const env = buildSterileProbeEnv({ homeDir, xdgConfig, xdgData, xdgState })
    const args = ["acp", "--agent", "magpie-bridge", "--gemini-dir", geminiDir, "--app-data-dir", "antigravity-cli"]
    child = spawnAgyFn(agyPath, args, {
      cwd: wsDir,
      env,
      isolatedEnv: true,
      stdio: ["pipe", "pipe", "pipe"],
    })

    const deadline = Date.now() + Math.max(1_000, timeoutMs)
    let stderrText = ""
    child.stderr?.on("data", chunk => {
      if (stderrText.length < 4_096) stderrText += String(chunk)
    })

    let stdoutBuf = ""
    const pending = new Map()
    let nextId = 0
    let fatalError = null

    const rejectAll = err => {
      if (!fatalError) fatalError = err
      for (const [, entry] of pending) {
        clearTimeout(entry.timer)
        entry.reject(err)
      }
      pending.clear()
    }
    if (signal) {
      onAbort = () => {
        rejectAll(new Error("probe_aborted"))
        if (child && child.exitCode === null && child.signalCode === null) {
          try { child.stdin?.end() } catch {}
          try { child.kill("SIGTERM") } catch {}
        }
      }
      if (signal.aborted) onAbort()
      else signal.addEventListener("abort", onAbort, { once: true })
    }
    child.stdout?.on("data", chunk => {
      stdoutBuf += String(chunk)
      let nl
      while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim()
        stdoutBuf = stdoutBuf.slice(nl + 1)
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.id !== undefined && pending.has(msg.id)) {
          const entry = pending.get(msg.id)
          pending.delete(msg.id)
          clearTimeout(entry.timer)
          entry.resolve(msg)
        }
      }
    })
    child.once("error", err => rejectAll(err))
    child.once("exit", (code, sig) => rejectAll(new Error(`probe child exited (${code ?? sig})`)))

    const rpc = (method, params) => {
      if (fatalError) return Promise.reject(fatalError)
      const remaining = deadline - Date.now()
      if (remaining <= 0) return Promise.reject(new Error(`probe_timeout:${method}`))
      const id = ++nextId
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`probe_timeout:${method}`))
        }, remaining)
        timer.unref?.()
        pending.set(id, { resolve, reject, timer })
        try {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
        } catch (err) {
          pending.delete(id)
          clearTimeout(timer)
          reject(err)
        }
      })
    }

    const initReply = await rpc("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "agy-bridge-schema-probe", version: "0.10.0" },
    })
    if (initReply.error) {
      return { compatible: false, reason: `probe_init_error:${initReply.error.message || initReply.error.code}`, version: expectedVersion, versionValidated: false, schemaChecked: false }
    }
    const initResult = initReply.result || {}
    const initVersion = initResult.agentInfo?.version ?? null
    const versionValidated = isValidatedSynthesisVersion(initVersion)
    const caps = initResult.agentCapabilities || {}
    const sessionCaps = caps.sessionCapabilities || caps.session_capabilities || {}
    const supportsResume = Boolean(sessionCaps.resume)

    if (!allowUnvalidatedVersion && !versionValidated) {
      return {
        compatible: false,
        reason: "unvalidated_agy_version",
        version: initVersion,
        versionValidated: false,
        supportsResume,
        schemaChecked: false,
      }
    }
    if (expectedVersion && normalizeValidatedVersion(initVersion) !== normalizeValidatedVersion(expectedVersion)) {
      return {
        compatible: false,
        reason: `version_mismatch:expected_${expectedVersion}_got_${initVersion}`,
        version: initVersion,
        versionValidated,
        supportsResume,
        schemaChecked: false,
      }
    }
    if (!supportsResume) {
      return {
        compatible: false,
        reason: "acp_resume_unsupported",
        version: initVersion,
        versionValidated,
        supportsResume: false,
        schemaChecked: false,
      }
    }

    const newReply = await rpc("session/new", { cwd: wsDir, mcpServers: [] })
    if (newReply.error || !newReply.result?.sessionId) {
      return {
        compatible: false,
        reason: `probe_session_new_error:${newReply.error?.message || "missing_session_id"}`,
        version: initVersion,
        versionValidated,
        supportsResume,
        schemaChecked: false,
      }
    }
    const sessionId = String(newReply.result.sessionId)

    // Terminate probe child and wait for exit before reading SQLite (prevents Windows handle locks).
    try { child.stdin?.end() } catch {}
    try { child.kill("SIGTERM") } catch {}
    await waitForExit(child, 3_000)
    child = null

    const dbPath = path.join(geminiDir, "antigravity-cli", "conversations", `${sessionId}.db`)
    if (!fs.existsSync(dbPath)) {
      return {
        compatible: false,
        reason: "probe_db_not_created",
        version: initVersion,
        versionValidated,
        supportsResume,
        schemaChecked: false,
      }
    }

    const schema = inspectSessionDbSchema(dbPath, { openReader })
    if (!schema.ok) {
      return {
        compatible: false,
        reason: schema.reason,
        version: initVersion,
        versionValidated,
        supportsResume,
        schemaChecked: true,
        schema,
      }
    }

    return {
      compatible: versionValidated || allowUnvalidatedVersion,
      reason: versionValidated ? null : "unvalidated_agy_version",
      version: initVersion,
      versionValidated,
      supportsResume,
      schemaChecked: true,
      schema,
      capabilities: {
        resume: supportsResume,
        image: Boolean(caps.promptCapabilities?.image),
        systemPromptAppend: Boolean(caps._meta?.antigravity?.systemPrompt?.append),
      },
    }
  } catch (error) {
    return {
      compatible: false,
      reason: error?.message || "probe_failed",
      version: expectedVersion,
      versionValidated: expectedVersion ? isValidatedSynthesisVersion(expectedVersion) : false,
      schemaChecked: false,
    }
  } finally {
    if (signal && onAbort) {
      try { signal.removeEventListener("abort", onAbort) } catch {}
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.stdin?.end() } catch {}
      try { child.kill("SIGTERM") } catch {}
      await waitForExit(child, 2_000)
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    } catch {}
  }
}

export async function verifyAgyRuntimeSchema(agyPath, options = {}) {
  const {
    expectedVersion = null,
    allowUnvalidatedVersion = false,
    useCache = true,
    signal = null,
  } = options

  if (signal?.aborted) {
    return {
      compatible: false,
      reason: "probe_aborted",
      version: expectedVersion,
      versionValidated: expectedVersion ? isValidatedSynthesisVersion(expectedVersion) : false,
      schemaChecked: false,
    }
  }

  // Part 1: Fast allowlist gate — unvalidated versions fail immediately with zero spawns and zero DB writes.
  if (!allowUnvalidatedVersion && expectedVersion !== null && expectedVersion !== undefined && !isValidatedSynthesisVersion(expectedVersion)) {
    return {
      compatible: false,
      reason: "unvalidated_agy_version",
      version: expectedVersion,
      versionValidated: false,
      schemaChecked: false,
    }
  }
  if (!agyPath) {
    return { compatible: false, reason: "agy_path_missing", version: expectedVersion, versionValidated: false, schemaChecked: false }
  }

  const key = useCache ? binaryIdentityKey(agyPath, expectedVersion || "", allowUnvalidatedVersion) : null
  if (key && schemaProbeCache.has(key)) return schemaProbeCache.get(key)

  let entry = key ? schemaProbeInflight.get(key) : null
  if (!entry) {
    const controller = new AbortController()
    const promise = runSterileSchemaProbe(agyPath, { ...options, signal: controller.signal }).then(result => {
      if (key && result.reason !== "probe_aborted") schemaProbeCache.set(key, result)
      return result
    }).finally(() => {
      if (key && schemaProbeInflight.get(key) === entry) schemaProbeInflight.delete(key)
    })
    entry = { controller, waiters: 0, promise }
    if (key) schemaProbeInflight.set(key, entry)
  }

  entry.waiters += 1
  let released = false
  const release = () => {
    if (released) return
    released = true
    entry.waiters = Math.max(0, entry.waiters - 1)
    if (entry.waiters === 0) entry.controller.abort()
  }

  if (!signal) {
    try {
      return await entry.promise
    } finally {
      released = true
      entry.waiters = Math.max(0, entry.waiters - 1)
    }
  }

  let onAbort
  const abortPromise = new Promise(resolve => {
    onAbort = () => {
      release()
      resolve({
        compatible: false,
        reason: "probe_aborted",
        version: expectedVersion,
        versionValidated: expectedVersion ? isValidatedSynthesisVersion(expectedVersion) : false,
        schemaChecked: false,
      })
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  })
  try {
    return await Promise.race([entry.promise, abortPromise])
  } finally {
    try { signal.removeEventListener("abort", onAbort) } catch {}
    if (!released) {
      released = true
      entry.waiters = Math.max(0, entry.waiters - 1)
    }
  }
}

// Strict write-destination resolution: ALWAYS derived from the child agy process's
// real account root (<geminiDir> or <homeDir>/.gemini). Never writes to
// AGY_BRIDGE_CONVERSATIONS_DIR (which stays a read-only override for step-usage.mjs).
export function resolveWritableConversationsDir({ geminiDir = null, homeDir = os.homedir(), createIfMissing = true } = {}) {
  const accountRoot = geminiDir
    ? path.resolve(geminiDir)
    : path.join(path.resolve(homeDir), ".gemini")

  let rootStat = null
  try {
    rootStat = fs.lstatSync(accountRoot)
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw new SyntheticSessionError("synthetic_path_escape", `agy bridge: cannot inspect account root ${accountRoot}: ${err.message}`)
    }
    if (!createIfMissing) {
      throw new SyntheticSessionError("synthetic_path_missing", `agy bridge: account root does not exist: ${accountRoot}`)
    }
    fs.mkdirSync(accountRoot, { recursive: true, mode: 0o700 })
    rootStat = fs.lstatSync(accountRoot)
  }

  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new SyntheticSessionError("synthetic_path_escape", "agy bridge: refusing to synthesize into symlinked or non-directory account root")
  }
  const canonicalRoot = fs.realpathSync(accountRoot)

  let current = canonicalRoot
  for (const segment of ["antigravity-cli", "conversations"]) {
    const next = path.join(current, segment)
    let st = null
    try {
      st = fs.lstatSync(next)
    } catch (err) {
      if (err?.code !== "ENOENT") {
        throw new SyntheticSessionError("synthetic_path_escape", `agy bridge: cannot inspect ${segment}: ${err.message}`)
      }
      if (!createIfMissing) {
        throw new SyntheticSessionError("synthetic_path_missing", `agy bridge: conversations directory missing`)
      }
      fs.mkdirSync(next, { mode: 0o700 })
      st = fs.lstatSync(next)
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new SyntheticSessionError("synthetic_path_escape", `agy bridge: refusing to traverse symlinked ${segment} directory`)
    }
    current = next
  }

  const canonicalConv = fs.realpathSync(current)
  const expected = path.join(canonicalRoot, "antigravity-cli", "conversations")
  if (canonicalConv !== expected || !canonicalConv.startsWith(canonicalRoot + path.sep)) {
    throw new SyntheticSessionError("synthetic_path_escape", "agy bridge: conversations directory escaped account root")
  }
  return { conversationsDir: canonicalConv, accountRoot: canonicalRoot }
}

function unlinkRegularFileIfPresent(filePath) {
  try {
    const st = fs.lstatSync(filePath)
    if (st.isFile() && !st.isSymbolicLink()) fs.unlinkSync(filePath)
  } catch {}
}

function cleanupTempArtifacts(tmpPath) {
  unlinkRegularFileIfPresent(tmpPath)
  unlinkRegularFileIfPresent(tmpPath + "-wal")
  unlinkRegularFileIfPresent(tmpPath + "-shm")
}

// Remove ONLY a verified bridge-owned synthetic DB and its WAL/SHM sidecars.
// MUST ONLY be invoked pre-RPC (child never saw sessionId) or AFTER child exit.
export function removeOwnedSyntheticDb({ dbPath, conversationsDir, owned } = {}) {
  if (!owned || !dbPath || !conversationsDir) return false
  try {
    const canonicalDir = fs.realpathSync(conversationsDir)
    const dirOfDb = fs.realpathSync(path.dirname(dbPath))
    if (dirOfDb !== canonicalDir) return false
    const base = path.basename(dbPath)
    if (!UUID_DB_RE.test(base)) return false
    const target = path.join(canonicalDir, base)
    let removed = false
    for (const candidate of [target, target + "-wal", target + "-shm"]) {
      try {
        const st = fs.lstatSync(candidate)
        if (st.isFile() && !st.isSymbolicLink()) {
          fs.unlinkSync(candidate)
          if (candidate === target) removed = true
        }
      } catch {}
    }
    return removed
  } catch {
    return false
  }
}

// Write and atomically publish a synthetic agy SQLite DB without ever clobbering
// an existing file. Uses atomic linkSync + unlinkSync(tmpPath) ONLY (never
// lstatSync -> renameSync). Writes ZERO rows into gen_metadata.
export function writeSyntheticSessionDb({
  conversationsDir,
  workspaceDir,
  agentMdPath,
  agentBody = DEFAULT_BRIDGE_AGENT_BODY,
  checkpointConfig = null,
  steps = [],
  openWriter,
  idGenerator = randomUUID,
  linkSyncFn = fs.linkSync,
  createdAtSec = Math.floor(Date.now() / 1000),
} = {}) {
  const writerFactory = openWriter === undefined ? loadSqliteAdapter({ useCache: true })?.openWriter : openWriter
  if (typeof writerFactory !== "function") {
    throw new SyntheticSessionError("sqlite_unavailable", "agy bridge: SQLite writer is unavailable in this runtime")
  }
  const convStat = fs.lstatSync(conversationsDir)
  if (convStat.isSymbolicLink() || !convStat.isDirectory()) {
    throw new SyntheticSessionError("synthetic_path_escape", "agy bridge: refusing to write into non-directory or symlinked conversations directory")
  }
  const canonicalConv = fs.realpathSync(conversationsDir)

  const maxAttempts = 2
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const cascadeId = String(idGenerator())
    const trajectoryId = randomUUID()
    const initStateId = randomUUID()
    const rootConversationId = randomUUID()
    const tmpName = `.synth-${cascadeId}-${process.pid}-${randomBytes(4).toString("hex")}.tmp`
    const tmpPath = path.join(canonicalConv, tmpName)
    const finalPath = path.join(canonicalConv, `${cascadeId}.db`)

    const metadataBlob = encodeTrajectoryMetadataBlob({
      workspaceDir,
      agentMdPath,
      initStateId,
      rootConversationId,
      createdAtSec,
      agentBody,
      checkpointConfig,
    })

    let db = null
    let inTx = false
    let insertStepStmt = null
    try {
      const fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600)
      fs.closeSync(fd)

      db = writerFactory(tmpPath)
      if (!db) {
        throw new SyntheticSessionError("sqlite_unavailable", "agy bridge: SQLite writer returned no database handle")
      }
      db.exec(AGY_SQLITE_DDL)
      db.exec("BEGIN IMMEDIATE;")
      inTx = true
      db.run(
        "INSERT INTO trajectory_meta (trajectory_id, cascade_id, trajectory_type, source) VALUES (?, ?, ?, ?)",
        trajectoryId,
        cascadeId,
        AGY_SCHEMA_CONTRACT.trajectoryType,
        AGY_SCHEMA_CONTRACT.trajectorySource,
      )
      db.run(
        "INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)",
        metadataBlob,
      )
      if (steps.length > 0) {
        const stepSql = "INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, error_details, step_payload, step_format) VALUES (?, ?, ?, 0, ?, ?, ?, ?)"
        insertStepStmt = typeof db.prepare === "function" ? db.prepare(stepSql) : null
        try {
          for (let i = 0; i < steps.length; i++) {
            const step = steps[i]
            const args = [
              i,
              step.stepType,
              step.status,
              step.metadata,
              step.errorDetails,
              step.stepPayload,
              AGY_SCHEMA_CONTRACT.stepFormatProtobuf,
            ]
            if (insertStepStmt) insertStepStmt.run(...args)
            else db.run(stepSql, ...args)
          }
        } finally {
          if (insertStepStmt) {
            try { insertStepStmt.finalize() } catch {}
            insertStepStmt = null
          }
        }
      }
      db.exec("COMMIT;")
      inTx = false
      // Deliberately insert ZERO rows into gen_metadata so step-usage.mjs and external
      // DB readers observe only genuine server-billed generations.
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);")
      db.close()
      db = null

      unlinkRegularFileIfPresent(tmpPath + "-wal")
      unlinkRegularFileIfPresent(tmpPath + "-shm")
      try { fs.chmodSync(tmpPath, 0o600) } catch {}
      try {
        linkSyncFn(tmpPath, finalPath)
      } catch (linkErr) {
        cleanupTempArtifacts(tmpPath)
        if (linkErr?.code === "EEXIST") {
          // Pre-existing file collision: NEVER touch finalPath; retry at most once with a fresh UUID.
          if (attempt + 1 < maxAttempts) continue
          throw new SyntheticSessionError(
            "synthetic_publish_collision",
            "agy bridge: synthetic session publish collided with existing conversation files",
          )
        }
        if (PUBLISH_UNSUPPORTED_CODES.has(linkErr?.code)) {
          throw new SyntheticSessionError(
            "synthetic_publish_unsupported",
            `agy bridge: atomic no-clobber session publish is unavailable on this filesystem (${linkErr.code})`,
          )
        }
        throw linkErr
      }

      // linkSync succeeded: finalPath is now exclusively owned by us; remove temporary hardlink.
      unlinkRegularFileIfPresent(tmpPath)
      return {
        sessionId: cascadeId,
        dbPath: finalPath,
        conversationsDir: canonicalConv,
        owned: true,
        stepCount: steps.length,
      }
    } catch (err) {
      if (insertStepStmt) {
        try { insertStepStmt.finalize() } catch {}
      }
      if (db && inTx) {
        try { db.exec("ROLLBACK;") } catch {}
      }
      if (db) {
        try { db.close() } catch {}
      }
      cleanupTempArtifacts(tmpPath)
      throw err
    }
  }
  throw new SyntheticSessionError("synthetic_publish_collision", "agy bridge: failed to publish synthetic session")
}

// --- Pure Preflight Planner & UTF-8 / Media Helpers ---

function utf8Bytes(text) {
  return Buffer.byteLength(String(text || ""), "utf8")
}

// Split a UTF-8 string into chunks of at most maxBytes UTF-8 bytes without splitting
// surrogate pairs or multi-byte code points; prefers splitting at newline boundaries.
export function splitUtf8Text(text, maxBytes) {
  const str = String(text || "")
  if (!str) return []
  if (utf8Bytes(str) <= maxBytes) return [str]
  if (maxBytes < 4) throw new RangeError("maxBytes must be >= 4")

  const chunks = []
  let start = 0
  while (start < str.length) {
    let bytes = 0
    let end = start
    let lastNewlineEnd = -1
    while (end < str.length) {
      const code = str.codePointAt(end)
      const step = code > 0xffff ? 2 : 1
      const charBytes = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4
      if (bytes + charBytes > maxBytes) break
      bytes += charBytes
      end += step
      if (code === 0x0a && bytes >= Math.floor(maxBytes * 0.5)) {
        lastNewlineEnd = end
      }
    }
    if (end === start) {
      // Defensive forward progress (maxBytes >= 4 guarantees at least 1 codepoint fits).
      const code = str.codePointAt(start)
      end = start + (code > 0xffff ? 2 : 1)
    } else if (end < str.length && lastNewlineEnd > start) {
      end = lastNewlineEnd
    }
    chunks.push(str.slice(start, end))
    start = end
  }
  return chunks
}

function truncateHeadTailUtf8(text, maxBytes, label = "historical tool output truncated") {
  const str = String(text || "")
  const originalBytes = utf8Bytes(str)
  if (originalBytes <= maxBytes) return str
  const marker = `\n...[${label}: ${originalBytes} bytes -> <=${maxBytes} bytes]...\n`
  const markerBytes = utf8Bytes(marker)
  const avail = maxBytes - markerBytes
  if (avail < 32) return splitUtf8Text(marker.trim(), Math.max(4, maxBytes))[0] || ""
  const headBudget = Math.floor(avail * 0.65)
  const tailBudget = avail - headBudget
  const head = splitUtf8Text(str, headBudget)[0] || ""

  // Extract suffix within tailBudget UTF-8 bytes without splitting codepoints.
  let tailBytes = 0
  let tailStart = str.length
  while (tailStart > head.length) {
    let prev = tailStart - 1
    const lo = str.charCodeAt(prev)
    if (lo >= 0xdc00 && lo <= 0xdfff && prev > head.length) {
      const hi = str.charCodeAt(prev - 1)
      if (hi >= 0xd800 && hi <= 0xdbff) prev -= 1
    }
    const code = str.codePointAt(prev)
    const charBytes = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4
    if (tailBytes + charBytes > tailBudget) break
    tailBytes += charBytes
    tailStart = prev
  }
  return head + marker + str.slice(tailStart)
}

function estimateBase64DecodedBytes(data) {
  if (typeof data !== "string" || !data || data.length % 4 !== 0) return -1
  if (/[^A-Za-z0-9+/]/.test(data.replace(/={1,2}$/, ""))) return -1
  const pad = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0
  return Math.floor((data.length * 3) / 4) - pad
}

function parseSynthImageBlock(block, { supportsImages, mediaTracker }) {
  if (!supportsImages) {
    throw new SyntheticSessionError("unsupported_content", "agy bridge: images are not supported by this agy session")
  }
  const source = block?.source
  if (source?.type !== "base64") {
    throw new SyntheticSessionError("unsupported_content", "agy bridge: an image source other than base64 is not supported")
  }
  const rawMime = String(source.media_type || "").toLowerCase()
  const mimeType = rawMime === "image/jpg" ? "image/jpeg" : rawMime
  if (!IMAGE_MIME_TYPES.has(mimeType)) {
    throw new SyntheticSessionError("unsupported_content", "agy bridge: an image media type other than PNG, JPEG, GIF or WebP is not supported")
  }
  const decodedBytes = estimateBase64DecodedBytes(source.data)
  if (decodedBytes <= 0) {
    throw new SyntheticSessionError("unsupported_content", "agy bridge: invalid base64 image data")
  }
  if (decodedBytes > SYNTHETIC_MAX_IMAGE_BYTES) {
    throw new SyntheticSessionError(
      "synthetic_media_too_large",
      `agy bridge: single image (${decodedBytes} bytes) exceeds synthetic media limit (${SYNTHETIC_MAX_IMAGE_BYTES} bytes).`,
    )
  }
  if (mediaTracker.totalImages + 1 > SYNTHETIC_MAX_TOTAL_IMAGES) {
    throw new SyntheticSessionError(
      "synthetic_media_too_large",
      `agy bridge: conversation has more than ${SYNTHETIC_MAX_TOTAL_IMAGES} images, above the synthetic media count limit.`,
    )
  }
  if (mediaTracker.totalMediaBytes + decodedBytes > SYNTHETIC_MAX_TOTAL_MEDIA_BYTES) {
    throw new SyntheticSessionError(
      "synthetic_media_too_large",
      `agy bridge: aggregate decoded image size (${mediaTracker.totalMediaBytes + decodedBytes} bytes) exceeds synthetic media limit (${SYNTHETIC_MAX_TOTAL_MEDIA_BYTES} bytes).`,
    )
  }
  mediaTracker.totalImages += 1
  mediaTracker.totalMediaBytes += decodedBytes
  return { type: "image", mimeType, data: source.data, decodedBytes }
}

function parseDocumentText(block) {
  const title = typeof block.title === "string" && block.title.trim() ? block.title.trim() : ""
  const src = block.source
  let text = null
  if (src?.type === "text" && typeof src.data === "string") {
    text = src.data
  } else if (src?.type === "content") {
    if (typeof src.content === "string") text = src.content
    else if (Array.isArray(src.content) && src.content.every(part => part?.type === "text" && typeof part.text === "string")) {
      text = src.content.map(part => part.text).join("\n")
    }
  }
  if (text === null) {
    throw new SyntheticSessionError("unsupported_content", "agy bridge: binary or URL document blocks are not supported")
  }
  return title ? `[document: ${title}]\n${text}\n[end of document]` : text
}

function parseSearchResultText(block) {
  const header = [block.title, block.source].filter(item => typeof item === "string" && item.trim()).join(" — ")
  const body = Array.isArray(block.content)
    ? block.content.map(part => typeof part?.text === "string" ? part.text : "").join("\n")
    : typeof block.content === "string" ? block.content : ""
  return header ? `[search result: ${header}]\n${body}\n[end of search result]` : body
}

function extractUserContentParts(content, { supportsImages, mediaTracker }) {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : []
  if (!Array.isArray(content)) {
    const s = String(content ?? "")
    return s ? [{ type: "text", text: s }] : []
  }
  const parts = []
  const pushText = text => {
    if (!text) return
    const last = parts.at(-1)
    if (last?.type === "text") last.text += text
    else parts.push({ type: "text", text })
  }
  for (const block of content) {
    if (typeof block === "string") { pushText(block); continue }
    if (!block || typeof block !== "object" || Array.isArray(block)) {
      throw new SyntheticSessionError("unsupported_content", "agy bridge: non-object content block is not supported")
    }
    if (block.type === "text") pushText(typeof block.text === "string" ? block.text : "")
    else if (block.type === "tool_addition" || block.type === "tool_removal") continue
    else if (block.type === "tool_reference" && typeof block.tool_name === "string") pushText(`Loaded tool: ${block.tool_name}`)
    else if (block.type === "document") pushText(parseDocumentText(block))
    else if (block.type === "search_result") pushText(parseSearchResultText(block))
    else if (block.type === "image") parts.push(parseSynthImageBlock(block, { supportsImages, mediaTracker }))
    else if (block.type === "tool_result") {
      throw new SyntheticSessionError("unsupported_synthetic_tool_history", "agy bridge: unexpected unpaired tool_result block in conversation history")
    } else if (block.type === "tool_use") {
      throw new SyntheticSessionError("unsupported_content", "agy bridge: tool_use block in a user message is not supported")
    } else {
      throw new SyntheticSessionError("unsupported_content", `agy bridge: content block of type ${JSON.stringify(block.type)} is not supported`)
    }
  }
  return parts
}

function emitUserPartsAsSteps(parts, outSteps) {
  // Preserve exact interleaved text / image / text ordering by starting a new
  // USER_INPUT step whenever text follows media (since agy serializes each
  // USER_INPUT step's text before its attached media).
  const groups = []
  let curText = ""
  let curMedia = []
  const flush = () => {
    if (curText || curMedia.length) {
      groups.push({ text: curText, media: curMedia })
      curText = ""
      curMedia = []
    }
  }
  for (const part of parts) {
    if (part.type === "text") {
      if (curMedia.length > 0) flush()
      curText += part.text
    } else if (part.type === "image") {
      curMedia.push(part)
    }
  }
  flush()

  for (const group of groups) {
    const mediaReserve = group.media.length * IMAGE_TEXT_ENVELOPE_RESERVE
    const firstChunkMax = USER_STEP_MAX_BYTES
    const lastChunkMax = Math.max(4_096, USER_STEP_MAX_BYTES - mediaReserve)
    const textChunks = group.text ? splitUtf8Text(group.text, firstChunkMax) : []

    if (textChunks.length === 0) {
      if (group.media.length > 0) {
        // Split very large image counts across consecutive USER_INPUT steps if their
        // envelope reserves alone would exceed USER_STEP_MAX_BYTES.
        const maxPerStep = Math.max(1, Math.floor(USER_STEP_MAX_BYTES / IMAGE_TEXT_ENVELOPE_RESERVE))
        for (let i = 0; i < group.media.length; i += maxPerStep) {
          outSteps.push({ kind: "user_input", text: "", media: group.media.slice(i, i + maxPerStep) })
        }
      }
      continue
    }

    for (let i = 0; i < textChunks.length - 1; i++) {
      outSteps.push({ kind: "user_input", text: textChunks[i], media: [] })
    }
    const tail = textChunks.at(-1)
    if (group.media.length === 0) {
      outSteps.push({ kind: "user_input", text: tail, media: [] })
    } else if (utf8Bytes(tail) <= lastChunkMax) {
      outSteps.push({ kind: "user_input", text: tail, media: group.media })
    } else {
      const subChunks = splitUtf8Text(tail, lastChunkMax)
      for (let i = 0; i < subChunks.length - 1; i++) {
        outSteps.push({ kind: "user_input", text: subChunks[i], media: [] })
      }
      outSteps.push({ kind: "user_input", text: subChunks.at(-1), media: group.media })
    }
  }
}

function parseToolResultBlock(block, { supportsImages, mediaTracker }) {
  if (!block || typeof block.tool_use_id !== "string" || !block.tool_use_id) {
    throw new SyntheticSessionError("unsupported_synthetic_tool_history", "agy bridge: tool_result without tool_use_id in history")
  }
  const media = []
  let text = ""
  if (typeof block.content === "string") {
    text = block.content
  } else if (Array.isArray(block.content)) {
    const pieces = []
    for (const part of block.content) {
      if (part?.type === "text" && typeof part.text === "string") pieces.push(part.text)
      else if (part?.type === "tool_reference" && typeof part.tool_name === "string") pieces.push(`Loaded tool: ${part.tool_name}`)
      else if (part?.type === "document") pieces.push(parseDocumentText(part))
      else if (part?.type === "search_result") pieces.push(parseSearchResultText(part))
      else if (part?.type === "image") media.push(parseSynthImageBlock(part, { supportsImages, mediaTracker }))
      else throw new SyntheticSessionError("unsupported_content", "agy bridge: unsupported tool_result content block in history")
    }
    text = pieces.join("")
  } else if (block.content !== null && block.content !== undefined) {
    throw new SyntheticSessionError("unsupported_content", "agy bridge: non-text tool_result content in history")
  }
  return { toolUseId: block.tool_use_id, text, media, isError: block.is_error === true }
}

function measurePromptPartsBytes(parts) {
  let total = 0
  for (const part of parts) {
    if (part.type === "text") total += utf8Bytes(part.text)
    else if (part.type === "image") total += IMAGE_TEXT_ENVELOPE_RESERVE
  }
  return total
}

function measurePlanStepTextBytes(step) {
  if (step.kind === "user_input") {
    return utf8Bytes(step.text) + (step.media?.length || 0) * IMAGE_TEXT_ENVELOPE_RESERVE
  }
  if (step.kind === "planner_response") {
    let total = utf8Bytes(step.text)
    for (const tc of step.toolCalls || []) {
      total += utf8Bytes(tc.id) + utf8Bytes(tc.name) + utf8Bytes(tc.argsJson) + 32
    }
    return total
  }
  if (step.kind === "generic_tool") {
    return utf8Bytes(step.isError ? step.errorText : step.resultText) + (step.media?.length || 0) * IMAGE_TEXT_ENVELOPE_RESERVE
  }
  return 0
}

const DEFAULT_PREFILL_CARRIER_NOTE = "Continue the response directly from this starting text without repeating it:"

function assistantPlainTextOf(message) {
  if (!message || message.role !== "assistant") return null
  if (typeof message.content === "string") return message.content
  if (!Array.isArray(message.content)) return null
  let text = ""
  for (const block of message.content) {
    if (!block || block.type !== "text" || typeof block.text !== "string") return null
    text += block.text
  }
  return text
}

function defaultSplitTrailingMessages(messages) {
  const last = messages.at(-1)
  if (last?.role === "assistant" && assistantPlainTextOf(last) !== null) {
    let runStart = messages.length
    while (runStart > 0 && messages[runStart - 1]?.role === "assistant" && assistantPlainTextOf(messages[runStart - 1]) !== null) {
      runStart--
    }
    let boundary = runStart
    while (boundary > 0 && messages[boundary - 1]?.role !== "assistant") boundary--
    return {
      history: messages.slice(0, boundary),
      current: messages.slice(boundary),
      prefillStartInCurrent: runStart - boundary,
    }
  }
  let start = messages.length
  while (start > 0 && messages[start - 1]?.role !== "assistant") start--
  return {
    history: messages.slice(0, start),
    current: messages.slice(start),
    prefillStartInCurrent: -1,
  }
}

function formatSystemReminderText(raw) {
  const trimmed = String(raw || "").trim()
  if (!trimmed) return ""
  return /^<system-reminder(?:\s[^>]*)?>[\s\S]*<\/system-reminder(?:\s[^>]*)?>$/.test(trimmed)
    ? trimmed
    : `<system-reminder>\n${trimmed}\n</system-reminder>`
}

function extractNonUserReminderParts(content) {
  if (typeof content === "string") {
    const wrapped = formatSystemReminderText(content)
    return wrapped ? [{ type: "text", text: wrapped }] : []
  }
  if (!Array.isArray(content)) return []
  const pieces = []
  for (const block of content) {
    if (!block || typeof block !== "object") continue
    if (block.type === "tool_addition" || block.type === "tool_removal") continue
    if (block.type === "text" && typeof block.text === "string") {
      pieces.push(block.text)
      continue
    }
    throw new SyntheticSessionError("unsupported_content", `agy bridge: unsupported system/developer block type ${JSON.stringify(block.type)}`)
  }
  const wrapped = formatSystemReminderText(pieces.join(""))
  return wrapped ? [{ type: "text", text: wrapped }] : []
}

function validateRenderedParts(parts, { supportsImages, mediaTracker }) {
  const out = []
  for (const part of parts || []) {
    if (!part || typeof part !== "object") continue
    if (part.type === "text") {
      if (typeof part.text === "string" && part.text.length > 0) {
        const prev = out.at(-1)
        if (prev?.type === "text") prev.text += part.text
        else out.push({ type: "text", text: part.text })
      }
      continue
    }
    if (part.type === "image") {
      if (!supportsImages) {
        throw new SyntheticSessionError("unsupported_content", "agy bridge: image input with this agy ACP server; update to an image-capable agy version")
      }
      const mimeType = String(part.mimeType || part.mime_type || "").toLowerCase()
      if (!IMAGE_MIME_TYPES.has(mimeType)) {
        throw new SyntheticSessionError("unsupported_content", `agy bridge: unsupported image media type ${JSON.stringify(mimeType)}`)
      }
      const data = typeof part.data === "string" ? part.data.replace(/\s+/g, "") : ""
      if (!data) throw new SyntheticSessionError("unsupported_content", "agy bridge: empty image data")
      const estBytes = estimateBase64DecodedBytes(data)
      if (estBytes === 0 || estBytes > SYNTHETIC_MAX_IMAGE_BYTES) {
        throw new SyntheticSessionError(
          "synthetic_media_too_large",
          `agy bridge: historical image exceeds per-image limit (${estBytes} > ${SYNTHETIC_MAX_IMAGE_BYTES} bytes)`,
        )
      }
      mediaTracker.totalImages += 1
      if (mediaTracker.totalImages > SYNTHETIC_MAX_TOTAL_IMAGES) {
        throw new SyntheticSessionError(
          "synthetic_media_too_large",
          `agy bridge: conversation exceeds maximum historical image count (${SYNTHETIC_MAX_TOTAL_IMAGES})`,
        )
      }
      mediaTracker.totalMediaBytes += estBytes
      if (mediaTracker.totalMediaBytes > SYNTHETIC_MAX_TOTAL_MEDIA_BYTES) {
        throw new SyntheticSessionError(
          "synthetic_media_too_large",
          `agy bridge: aggregate historical image size exceeds limit (${SYNTHETIC_MAX_TOTAL_MEDIA_BYTES} bytes)`,
        )
      }
      out.push({ type: "image", data, mimeType })
      continue
    }
    throw new SyntheticSessionError("unsupported_content", `agy bridge: unsupported prompt part type ${JSON.stringify(part.type)}`)
  }
  return out
}

function joinPartGroups(groups) {
  const nonEmpty = groups.filter(g => g && g.length > 0)
  const out = []
  for (let i = 0; i < nonEmpty.length; i++) {
    if (i > 0) {
      const prev = out.at(-1)
      if (prev?.type === "text") prev.text += "\n\n"
      else out.push({ type: "text", text: "\n\n" })
    }
    for (const part of nonEmpty[i]) {
      if (part.type === "text" && out.at(-1)?.type === "text") out.at(-1).text += part.text
      else out.push(part.type === "text" ? { type: "text", text: part.text } : { ...part })
    }
  }
  return out
}

function renderStandaloneCurrentMessages(currentMessages, prefillStart, { supportsImages, mediaTracker }) {
  const groups = currentMessages.map((msg, idx) => {
    if (prefillStart >= 0 && idx >= prefillStart) {
      const body = (assistantPlainTextOf(msg) || "").trim()
      return body ? [{ type: "text", text: `${DEFAULT_PREFILL_CARRIER_NOTE}\n${body}` }] : []
    }
    if (msg.role === "system" || msg.role === "developer") {
      return extractNonUserReminderParts(msg.content)
    }
    if (msg.role === "user") {
      return extractUserContentParts(msg.content, { supportsImages, mediaTracker })
    }
    throw new SyntheticSessionError("unsupported_content", `agy bridge: unsupported current-turn role ${JSON.stringify(msg.role)}`)
  })
  return joinPartGroups(groups)
}

// Pure in-memory preflight planner for synthetic agy sessions.
// Performs zero filesystem writes and zero base64 Buffer allocations; rejects
// oversized or unrepresentable histories BEFORE retiring any active agy process.
export function planSyntheticSession({
  messages = [],
  historyMessages = null,
  currentMessages = null,
  currentPromptParts = null,
  outputReminderParts = null,
  renderHistoricalMessageParts = null,
  renderTrailingMessagesParts = null,
  systemText = "",
  workDirNoteText = "",
  instructionsInSession = false,
  model = "",
  supportsImages = true,
  resolvedCompactThreshold,
  mapToolName = name => `mcp_ide-tools_${name}`,
  truncateHistoricalToolResults = false,
  compacted = false,
} = {}) {
  if (!Number.isSafeInteger(resolvedCompactThreshold) || resolvedCompactThreshold <= 0) {
    throw new SyntheticSessionError(
      "invalid_auto_compact_override",
      "agy bridge: cannot plan synthetic session without a resolved positive compaction threshold",
    )
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    return {
      mode: "fresh",
      steps: [],
      finalPromptParts: null,
      systemPromptAppend: instructionsInSession && systemText ? systemText : null,
      stats: {
        stepCount: 0,
        totalTextBytes: utf8Bytes(systemText),
        finalPromptBytes: 0,
        maxTurn1TextBytes: turn1TextByteBudget(resolvedCompactThreshold),
        totalMediaBytes: 0,
        totalImages: 0,
        resolvedCompactThreshold,
      },
    }
  }

  const maxTurn1TextBytes = turn1TextByteBudget(resolvedCompactThreshold)
  const mediaTracker = { totalMediaBytes: 0, totalImages: 0 }

  const defaultSplit = defaultSplitTrailingMessages(messages)
  const history = Array.isArray(historyMessages) ? historyMessages : defaultSplit.history
  const current = Array.isArray(currentMessages) ? currentMessages : defaultSplit.current
  const prefillStart = Array.isArray(currentMessages)
    ? -1
    : defaultSplit.prefillStartInCurrent
  const reminderParts = Array.isArray(outputReminderParts) && outputReminderParts.length > 0
    ? validateRenderedParts(outputReminderParts, { supportsImages, mediaTracker })
    : []

  if (current.length === 0) {
    throw new SyntheticSessionError("unsupported_content", "agy bridge: conversation has no current turn to deliver")
  }

  const firstCurrent = current[0]
  const firstCurrentBlocks = firstCurrent?.role === "user" && Array.isArray(firstCurrent.content) ? firstCurrent.content : null
  const currentStartsWithToolResults = Boolean(firstCurrentBlocks?.some(b => b?.type === "tool_result"))

  // When there is no prior history and no live tool_result turn, check whether the
  // actual post-reminder current turn fits cleanly in an ordinary 0-step fresh session.
  if (history.length === 0 && !currentStartsWithToolResults) {
    const openingParts = currentPromptParts
      ? validateRenderedParts(currentPromptParts, { supportsImages, mediaTracker })
      : joinPartGroups([
          renderStandaloneCurrentMessages(current, prefillStart, { supportsImages, mediaTracker }),
          reminderParts,
        ])
    const inlinePieces = []
    if (!instructionsInSession) {
      if (systemText) inlinePieces.push(`<external_system_instructions>\n${systemText}\n</external_system_instructions>`)
      if (workDirNoteText) inlinePieces.push(workDirNoteText)
    }
    const inlinePrefix = inlinePieces.length ? inlinePieces.join("\n\n") + "\n\n" : ""
    const framingMargin = inlinePrefix ? 64 : 0
    const turn1PromptBytes = utf8Bytes(inlinePrefix) + framingMargin + measurePromptPartsBytes(openingParts)
    const totalBytes = turn1PromptBytes + (instructionsInSession ? utf8Bytes(systemText) : 0)
    if (turn1PromptBytes <= OFFICIAL_ACP_PROMPT_TEXT_BYTES && totalBytes <= maxTurn1TextBytes) {
      return {
        mode: "fresh",
        steps: [],
        finalPromptParts: null,
        systemPromptAppend: instructionsInSession && systemText ? systemText : null,
        stats: {
          stepCount: 0,
          totalTextBytes: totalBytes,
          finalPromptBytes: turn1PromptBytes,
          maxTurn1TextBytes,
          totalMediaBytes: mediaTracker.totalMediaBytes,
          totalImages: mediaTracker.totalImages,
          resolvedCompactThreshold,
        },
      }
    }
    // Reset mediaTracker before re-planning oversized Turn-1 as chunked synthetic USER_INPUT + finalPromptParts.
    mediaTracker.totalMediaBytes = 0
    mediaTracker.totalImages = 0
  }

  const steps = []

  // Deliver system instructions as opening USER_INPUT step(s) when not using session systemPrompt.append.
  if (!instructionsInSession) {
    const sysPieces = []
    if (systemText) sysPieces.push(`<external_system_instructions>\n${systemText}\n</external_system_instructions>`)
    if (workDirNoteText) sysPieces.push(workDirNoteText)
    const openingSys = sysPieces.join("\n\n")
    if (openingSys) emitUserPartsAsSteps([{ type: "text", text: openingSys }], steps)
  }

  // When the current turn begins with tool_result blocks (replay right after client tool execution),
  // include firstCurrent in the paired history loop so its tool_result blocks emit as native GENERIC steps.
  const historyStream = currentStartsWithToolResults ? [...history, firstCurrent] : history
  let trailingExtraUserBlocksFromLastTools = []

  for (let i = 0; i < historyStream.length; i++) {
    const msg = historyStream[i]
    if (!msg || typeof msg !== "object") {
      throw new SyntheticSessionError("unsupported_content", "agy bridge: invalid message in conversation history")
    }
    if (msg.role === "system" || msg.role === "developer") {
      const parts = typeof renderHistoricalMessageParts === "function"
        ? validateRenderedParts(renderHistoricalMessageParts(msg), { supportsImages, mediaTracker })
        : extractNonUserReminderParts(msg.content)
      emitUserPartsAsSteps(parts, steps)
      continue
    }
    if (msg.role === "user") {
      const hasBareToolResult = Array.isArray(msg.content) && msg.content.some(b => b?.type === "tool_result")
      if (hasBareToolResult) {
        throw new SyntheticSessionError("unsupported_synthetic_tool_history", "agy bridge: unexpected unpaired tool_result block in conversation history")
      }
      const parts = typeof renderHistoricalMessageParts === "function"
        ? validateRenderedParts(renderHistoricalMessageParts(msg), { supportsImages, mediaTracker })
        : extractUserContentParts(msg.content, { supportsImages, mediaTracker })
      emitUserPartsAsSteps(parts, steps)
      continue
    }
    if (msg.role !== "assistant") {
      throw new SyntheticSessionError("unsupported_content", `agy bridge: unsupported message role ${JSON.stringify(msg.role)}`)
    }

    // Assistant turn
    const blocks = typeof msg.content === "string"
      ? (msg.content ? [{ type: "text", text: msg.content }] : [])
      : Array.isArray(msg.content) ? msg.content : []

    let prose = ""
    const toolUses = []
    for (const block of blocks) {
      if (!block || typeof block !== "object") continue
      if (block.type === "thinking" || block.type === "redacted_thinking") continue
      if (SERVER_TOOL_BLOCK_TYPES.has(block.type)) {
        throw new SyntheticSessionError(
          "unsupported_synthetic_tool_history",
          `agy bridge: historical ${block.type} blocks cannot be represented faithfully in native agy tool steps`,
        )
      }
      if (block.type === "text") {
        prose += typeof block.text === "string" ? block.text : ""
      } else if (block.type === "tool_use") {
        if (typeof block.id !== "string" || !block.id || typeof block.name !== "string" || !block.name) {
          throw new SyntheticSessionError("unsupported_synthetic_tool_history", "agy bridge: malformed tool_use block in history")
        }
        toolUses.push(block)
      } else {
        throw new SyntheticSessionError("unsupported_content", `agy bridge: unsupported assistant block type ${JSON.stringify(block.type)}`)
      }
    }

    if (toolUses.length === 0) {
      if (prose) {
        for (const chunk of splitUtf8Text(prose, USER_STEP_MAX_BYTES)) {
          steps.push({ kind: "planner_response", text: chunk, toolCalls: [] })
        }
      }
      continue
    }

    // Native tool calls require verified model family (gemini-* or claude-*).
    if (!isNativeToolHistoryModel(model)) {
      throw new SyntheticSessionError(
        "unsupported_synthetic_tool_history",
        `agy bridge: native synthetic tool history is not validated for model ${JSON.stringify(model)}; cannot silently convert tool output to user text`,
      )
    }

    // Must be paired immediately with a following user message containing matching tool_result blocks.
    const nextMsg = i + 1 < historyStream.length ? historyStream[i + 1] : null
    if (!nextMsg || nextMsg.role !== "user" || !Array.isArray(nextMsg.content)) {
      throw new SyntheticSessionError(
        "unsupported_synthetic_tool_history",
        "agy bridge: assistant tool_use turn in history has no paired user tool_result turn",
      )
    }

    const resultBlocks = []
    const extraUserBlocks = []
    for (const block of nextMsg.content) {
      if (block?.type === "tool_result") resultBlocks.push(block)
      else extraUserBlocks.push(block)
    }

    const callIds = toolUses.map(tu => tu.id)
    const callIdSet = new Set(callIds)
    if (callIdSet.size !== callIds.length) {
      throw new SyntheticSessionError("unsupported_synthetic_tool_history", "agy bridge: duplicate tool_use IDs in historical turn")
    }
    const resultsById = new Map()
    for (const rb of resultBlocks) {
      const parsed = parseToolResultBlock(rb, { supportsImages, mediaTracker })
      if (!callIdSet.has(parsed.toolUseId) || resultsById.has(parsed.toolUseId)) {
        throw new SyntheticSessionError(
          "unsupported_synthetic_tool_history",
          `agy bridge: unpaired or duplicate tool_result (${parsed.toolUseId}) in history`,
        )
      }
      resultsById.set(parsed.toolUseId, parsed)
    }
    if (resultsById.size !== callIds.length) {
      throw new SyntheticSessionError(
        "unsupported_synthetic_tool_history",
        "agy bridge: historical tool_use turn is missing one or more paired tool_result blocks",
      )
    }

    // Serialize tool_calls and enforce PLANNER_STEP_MAX_BYTES including serialized args.
    const serializedCalls = toolUses.map(tu => ({
      id: tu.id,
      name: mapToolName(tu.name),
      argsJson: JSON.stringify(tu.input ?? {}),
    }))
    let callsOverheadBytes = 0
    for (const tc of serializedCalls) {
      callsOverheadBytes += utf8Bytes(tc.id) + utf8Bytes(tc.name) + utf8Bytes(tc.argsJson) + 64
    }
    if (callsOverheadBytes > PLANNER_STEP_MAX_BYTES) {
      throw new SyntheticSessionError(
        "synthetic_step_too_large",
        `agy bridge: historical assistant tool_calls payload (${callsOverheadBytes} bytes) exceeds safe planner step limit (${PLANNER_STEP_MAX_BYTES} bytes).`,
      )
    }

    const proseAllowanceOnCallStep = PLANNER_STEP_MAX_BYTES - callsOverheadBytes
    if (prose && utf8Bytes(prose) > proseAllowanceOnCallStep) {
      const chunks = splitUtf8Text(prose, USER_STEP_MAX_BYTES)
      const tail = chunks.at(-1)
      if (utf8Bytes(tail) <= proseAllowanceOnCallStep) {
        for (let c = 0; c < chunks.length - 1; c++) {
          steps.push({ kind: "planner_response", text: chunks[c], toolCalls: [] })
        }
        steps.push({ kind: "planner_response", text: tail, toolCalls: serializedCalls })
      } else {
        for (const chunk of chunks) {
          steps.push({ kind: "planner_response", text: chunk, toolCalls: [] })
        }
        steps.push({ kind: "planner_response", text: "", toolCalls: serializedCalls })
      }
    } else {
      steps.push({ kind: "planner_response", text: prose, toolCalls: serializedCalls })
    }

    // Emit one native GENERIC (132) step per tool result in exact parallel call order.
    for (const tc of serializedCalls) {
      const res = resultsById.get(tc.id)
      const mediaReserve = res.media.length * IMAGE_TEXT_ENVELOPE_RESERVE
      const framingReserve = 128
      const textAllowance = GENERIC_STEP_MAX_BYTES - mediaReserve - framingReserve
      if (textAllowance < 256) {
        throw new SyntheticSessionError(
          "synthetic_tool_result_too_large",
          `agy bridge: historical tool_result (${tc.id}) media envelope exceeds safe native tool step budget (${GENERIC_STEP_MAX_BYTES} bytes).`,
        )
      }
      let bodyText = res.text
      const bodyBytes = utf8Bytes(bodyText)
      if (bodyBytes > textAllowance) {
        if (!truncateHistoricalToolResults) {
          throw new SyntheticSessionError(
            "synthetic_tool_result_too_large",
            `agy bridge: historical tool_result (${tc.id}) is ${bodyBytes} UTF-8 bytes, above agy's safe native tool-step limit (${textAllowance} bytes). ` +
            "Set AGY_BRIDGE_TRUNCATE_HISTORICAL_TOOL_RESULTS=1 to opt into lossy truncation inside the native tool step, or compact the conversation.",
          )
        }
        bodyText = truncateHeadTailUtf8(bodyText, textAllowance)
      }
      steps.push({
        kind: "generic_tool",
        toolCall: tc,
        resultText: res.isError ? "" : bodyText,
        errorText: res.isError ? (bodyText || "tool execution error") : "",
        isError: res.isError,
        media: res.media,
      })
    }

    // Advance past paired user tool_result message.
    i += 1
    if (extraUserBlocks.length > 0) {
      if (currentStartsWithToolResults && i === historyStream.length - 1) {
        trailingExtraUserBlocksFromLastTools = extraUserBlocks
      } else {
        const extraParts = typeof renderHistoricalMessageParts === "function"
          ? validateRenderedParts(renderHistoricalMessageParts({ role: "user", content: extraUserBlocks }), { supportsImages, mediaTracker })
          : extractUserContentParts(extraUserBlocks, { supportsImages, mediaTracker })
        emitUserPartsAsSteps(extraParts, steps)
      }
    }
  }

  // Build the ACTUAL post-reminder live ACP payload for session/prompt,
  // strictly bounded <= OFFICIAL_ACP_PROMPT_TEXT_BYTES.
  let liveCurrentParts
  if (currentStartsWithToolResults) {
    const tailMsgs = [
      ...(trailingExtraUserBlocksFromLastTools.length > 0 ? [{ role: "user", content: trailingExtraUserBlocksFromLastTools }] : []),
      ...current.slice(1),
    ]
    const tailParts = tailMsgs.length > 0
      ? (typeof renderTrailingMessagesParts === "function"
          ? validateRenderedParts(renderTrailingMessagesParts(tailMsgs), { supportsImages, mediaTracker })
          : renderStandaloneCurrentMessages(tailMsgs, prefillStart >= 1 ? prefillStart - 1 + (trailingExtraUserBlocksFromLastTools.length ? 1 : 0) : -1, { supportsImages, mediaTracker }))
      : []
    liveCurrentParts = joinPartGroups([
      tailParts.length > 0 ? tailParts : [{ type: "text", text: "Continue from the tool results above." }],
      reminderParts,
    ])
  } else if (currentPromptParts) {
    liveCurrentParts = validateRenderedParts(currentPromptParts, { supportsImages, mediaTracker })
  } else {
    liveCurrentParts = joinPartGroups([
      renderStandaloneCurrentMessages(current, prefillStart, { supportsImages, mediaTracker }),
      reminderParts,
    ])
  }

  const finalPromptParts = liveCurrentParts.length > 0
    ? splitFinalPromptWithOverflow(liveCurrentParts, steps)
    : [{ type: "text", text: "Continue." }]

  const finalPromptBytes = measurePromptPartsBytes(finalPromptParts)
  if (finalPromptBytes > OFFICIAL_ACP_PROMPT_TEXT_BYTES) {
    throw new SyntheticSessionError(
      compacted ? "prompt_budget_exceeded" : "context_length_exceeded",
      `prompt is too long: agy bridge final ACP turn is ${finalPromptBytes} UTF-8 bytes after reminders (limit ${OFFICIAL_ACP_PROMPT_TEXT_BYTES} bytes).`,
    )
  }

  // Enforce Turn-1 conservative bytes/3 text admission guard (0.80 x resolvedCompactThreshold x 3).
  let totalTextBytes = instructionsInSession ? utf8Bytes(systemText) : 0
  for (const step of steps) totalTextBytes += measurePlanStepTextBytes(step)
  totalTextBytes += finalPromptBytes

  if (totalTextBytes > maxTurn1TextBytes) {
    throw new SyntheticSessionError(
      compacted ? "prompt_budget_exceeded" : "context_length_exceeded",
      `prompt is too long: agy bridge synthetic Turn-1 history is ${totalTextBytes} UTF-8 text bytes ` +
      `(enforced Turn-1 limit ${maxTurn1TextBytes} bytes = 0.80 x ${resolvedCompactThreshold} x 3 without fabricated usage rows). ` +
      "Compact the conversation in the client and retry. No model prompt or tool result from this request was sent.",
    )
  }

  return {
    mode: "synthetic",
    steps,
    finalPromptParts,
    systemPromptAppend: instructionsInSession && systemText ? systemText : null,
    stats: {
      stepCount: steps.length,
      totalTextBytes,
      finalPromptBytes,
      maxTurn1TextBytes,
      totalMediaBytes: mediaTracker.totalMediaBytes,
      totalImages: mediaTracker.totalImages,
      resolvedCompactThreshold,
    },
  }
}

function splitFinalPromptWithOverflow(parts, steps) {
  if (measurePromptPartsBytes(parts) <= OFFICIAL_ACP_PROMPT_TEXT_BYTES) {
    return parts.map(part => part.type === "image"
      ? { type: "image", data: part.data, mimeType: part.mimeType }
      : { type: "text", text: part.text })
  }
  // Spill leading chunks of an oversized user prompt into consecutive USER_INPUT steps
  // in the synthetic DB while keeping the final chunk (with trailing reminders) safely <= USER_STEP_MAX_BYTES.
  const spilledSteps = []
  emitUserPartsAsSteps(parts, spilledSteps)
  if (spilledSteps.length === 0) return [{ type: "text", text: "Continue." }]
  for (let i = 0; i < spilledSteps.length - 1; i++) steps.push(spilledSteps[i])
  const lastStep = spilledSteps.at(-1)
  const finalParts = []
  if (lastStep.text) finalParts.push({ type: "text", text: lastStep.text })
  for (const img of lastStep.media || []) {
    finalParts.push({ type: "image", data: img.data, mimeType: img.mimeType })
  }
  return finalParts.length ? finalParts : [{ type: "text", text: "Continue." }]
}

// Convert planned pure steps into wire-encoded protobuf Step records.
// Re-verifies decoded image byte lengths after Buffer.from allocation.
export function materializeSyntheticSteps(planSteps, { createdAtSec = Math.floor(Date.now() / 1000) - Math.max(10, planSteps.length + 2), executionId = randomUUID() } = {}) {
  let totalDecodedBytes = 0
  const decodeMediaList = list => (list || []).map(item => {
    const buf = Buffer.from(item.data, "base64")
    if (buf.length === 0 || buf.length > SYNTHETIC_MAX_IMAGE_BYTES) {
      throw new SyntheticSessionError("synthetic_media_too_large", `agy bridge: decoded image size (${buf.length} bytes) out of bounds`)
    }
    totalDecodedBytes += buf.length
    if (totalDecodedBytes > SYNTHETIC_MAX_TOTAL_MEDIA_BYTES) {
      throw new SyntheticSessionError("synthetic_media_too_large", `agy bridge: aggregate decoded media size (${totalDecodedBytes} bytes) exceeds limit`)
    }
    return { mimeType: item.mimeType, inlineData: buf }
  })

  return planSteps.map((step, idx) => {
    const ts = createdAtSec + idx
    if (step.kind === "user_input") {
      const stepMeta = encodeStepMetadata({ createdAtSec: ts, executionId })
      return encodeUserInputStep({
        text: step.text,
        media: decodeMediaList(step.media),
        stepMeta,
      })
    }
    if (step.kind === "planner_response") {
      const stepMeta = encodeStepMetadata({ createdAtSec: ts, executionId })
      const toolCalls = (step.toolCalls || []).map(tc => encodeChatToolCall(tc))
      return encodePlannerResponseStep({
        text: step.text,
        toolCalls,
        stepMeta,
      })
    }
    if (step.kind === "generic_tool") {
      const tcBytes = encodeChatToolCall(step.toolCall)
      const stepMeta = encodeStepMetadata({ createdAtSec: ts, executionId, toolCall: tcBytes })
      return encodeGenericToolStep({
        resultText: step.resultText,
        errorText: step.errorText,
        isError: step.isError,
        media: decodeMediaList(step.media),
        stepMeta,
      })
    }
    throw new SyntheticSessionError("unsupported_content", `agy bridge: unknown synthetic step kind ${step.kind}`)
  })
}
