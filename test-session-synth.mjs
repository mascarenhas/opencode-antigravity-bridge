import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import {
  AGY_SCHEMA_CONTRACT,
  DEFAULT_BRIDGE_AGENT_BODY,
  VALIDATED_SYNTHESIS_VERSIONS,
  decodeVarint,
  encodeCheckpointConfig,
  encodeGenericToolStep,
  encodePlannerResponseStep,
  encodeStepMetadata,
  encodeTrajectoryMetadataBlob,
  encodeUserInputStep,
  encodeVarint,
  isValidatedSynthesisVersion,
  normalizeValidatedVersion,
  validateMetadataBlobWire,
  walkFields,
} from "./protobuf.mjs"
import {
  GENERIC_STEP_MAX_BYTES,
  PLANNER_STEP_MAX_BYTES,
  SYNTHETIC_MAX_IMAGE_BYTES,
  SYNTHETIC_MAX_TOTAL_IMAGES,
  SYNTHETIC_MAX_TOTAL_MEDIA_BYTES,
  SyntheticSessionError,
  USER_STEP_MAX_BYTES,
  clearSchemaProbeCache,
  hasSqliteWriter,
  inspectSessionDbSchema,
  loadSqliteAdapter,
  materializeSyntheticSteps,
  planSyntheticSession,
  removeOwnedSyntheticDb,
  resolveWritableConversationsDir,
  splitUtf8Text,
  sqliteAvailability,
  turn1TextByteBudget,
  verifyAgyRuntimeSchema,
  writeSyntheticSessionDb,
} from "./session-synth.mjs"
import { modelUsageAfter, modelUsageCursor } from "./step-usage.mjs"
import { spawnAgy } from "./platform.mjs"

const TINY_PNG_B64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41,
  0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
  0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d,
  0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]).toString("base64")

const shellQuote = v => `'${String(v).replaceAll("'", "'\\''")}'`

function writeFakeProbeAgy(dir, {
  version,
  userVersion = 1,
  dropGenSize = false,
  dropBlob = false,
  supportsResume = true,
  rejectResume = false,
  rejectResumeMessage = "Conversation Not Found",
  probeDelayMs = 0,
  resumeDelayMs = 0,
  resumeSignalFile = null,
  setConfigDelayMs = 0,
  setConfigSignalFile = null,
  envLogPath = null,
  promptLogPath = null,
  pidLogPath = null,
}) {
  fs.mkdirSync(dir, { recursive: true })
  const scriptPath = path.join(dir, "fake-agy.mjs")
  const protoUrl = new URL("./protobuf.mjs", import.meta.url).href
  const synthUrl = new URL("./session-synth.mjs", import.meta.url).href
  const script = `
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { encodeTrajectoryMetadataBlob } from ${JSON.stringify(protoUrl)};
import { loadSqliteAdapter } from ${JSON.stringify(synthUrl)};

const args = process.argv.slice(2);
const pidLog = ${JSON.stringify(pidLogPath)};
if (pidLog) fs.appendFileSync(pidLog, String(process.pid) + "\\n");
const envLog = ${JSON.stringify(envLogPath)};
if (envLog) {
  fs.appendFileSync(envLog, JSON.stringify({
    pid: process.pid,
    args,
    autoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
    autoCompact: process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE,
  }) + "\\n");
}
if (args.includes("models")) {
  console.log("gemini-4-neon-high Gemini 4 Neon (high)\\ngemini-4-neon-xhigh Gemini 4 Neon (xhigh)\\nclaude-sonnet-5-5-high Claude Sonnet 5.5 (high)\\ngpt-oss-120b-medium GPT-OSS 120B (medium)");
  process.exit(0);
}
if (!args.includes("acp")) process.exit(0);

const getArg = name => {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1]) return args[i + 1];
    if (args[i].startsWith(name + "=")) return args[i].slice(name.length + 1);
  }
  return null;
};
const geminiDir = getArg("--gemini-dir") || getArg("--gemini_dir") || path.join(process.env.HOME || process.env.USERPROFILE, ".gemini");
const appDataDir = getArg("--app-data-dir") || "antigravity-cli";
const convDir = path.join(geminiDir, appDataDir, "conversations");
const promptLog = ${JSON.stringify(promptLogPath)};
const isProbe = !args.includes("--ide-mcp-port");
const confirmToolCatalog = () => {
  if (isProbe || !process.env.AGY_BRIDGE_CONTROL_PORT || !process.env.AGY_BRIDGE_TOKEN) return;
  const sock = net.connect(Number(process.env.AGY_BRIDGE_CONTROL_PORT), "127.0.0.1", () => {
    sock.write(JSON.stringify({ kind: "list", token: process.env.AGY_BRIDGE_TOKEN }) + "\\n");
  });
  sock.on("data", () => { sock.end(); });
  sock.on("error", () => {});
};

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
    const fail = (code, message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code, message } }) + "\\n");

    if (msg.method === "initialize") {
      reply({
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: ${JSON.stringify(version)} },
        agentCapabilities: {
          promptCapabilities: { image: true },
          sessionCapabilities: { resume: ${supportsResume}, close: true },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
      });
    } else if (msg.method === "session/new") {
      const finishNew = () => {
        const sid = randomUUID();
        fs.mkdirSync(convDir, { recursive: true });
        const dbPath = path.join(convDir, sid + ".db");
        const adapter = loadSqliteAdapter();
        const db = adapter.openWriter(dbPath);
        db.exec(\`
          PRAGMA journal_mode = WAL;
          PRAGMA user_version = ${userVersion};
          CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text, trajectory_type integer, source integer);
          CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, has_subtrajectory numeric NOT NULL DEFAULT false, metadata blob, error_details blob, permissions blob, task_details blob, render_info blob, step_payload blob, step_format integer NOT NULL DEFAULT 0);
          CREATE INDEX idx_steps_status ON steps(status);
          CREATE INDEX idx_steps_step_type ON steps(step_type);
          CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob${dropGenSize ? "" : ", size integer NOT NULL DEFAULT 0"});
          CREATE TABLE executor_metadata (idx integer PRIMARY KEY, data blob);
          CREATE TABLE parent_references (idx integer PRIMARY KEY, data blob);
          CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main" PRIMARY KEY, data blob);
          CREATE TABLE battle_mode_infos (idx integer PRIMARY KEY, data blob);
        \`);
        db.run("INSERT INTO trajectory_meta VALUES (?, ?, 4, 17)", randomUUID(), sid);
        if (!${dropBlob}) {
          const blob = encodeTrajectoryMetadataBlob({
            workspaceDir: msg.params?.cwd || process.cwd(),
            agentMdPath: path.join(msg.params?.cwd || process.cwd(), ".agents", "agents", "magpie-bridge", "agent.md"),
            initStateId: randomUUID(),
            rootConversationId: randomUUID(),
            createdAtSec: Math.floor(Date.now() / 1000),
          });
          db.run("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)", blob);
        }
        db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        db.close();
        confirmToolCatalog();
        reply({ sessionId: sid, models: { currentModelId: "gemini-4-neon" }, configOptions: [] });
      };
      if (isProbe && ${probeDelayMs} > 0) setTimeout(finishNew, ${probeDelayMs});
      else finishNew();
    } else if (msg.method === "session/resume") {
      const sigFile = ${JSON.stringify(resumeSignalFile)};
      if (sigFile && ${resumeDelayMs} > 0) fs.writeFileSync(sigFile, String(msg.params?.sessionId || ""));
      const finishResume = () => {
        if (${rejectResume}) {
          fail(-32603, ${JSON.stringify(rejectResumeMessage)});
        } else {
          const dbFile = path.join(convDir, String(msg.params?.sessionId || "") + ".db");
          if (!fs.existsSync(dbFile)) fail(-32603, "Conversation Not Found");
          else {
            if (sigFile && ${resumeDelayMs} <= 0) fs.writeFileSync(sigFile, String(msg.params.sessionId));
            const cfgOpts = ${setConfigDelayMs} > 0
              ? [{ id: "model", type: "select", category: "model", currentValue: "other-model", options: [{ value: "gemini-4-neon", name: "Neon" }] }]
              : [];
            confirmToolCatalog();
            reply({ sessionId: msg.params.sessionId, models: { currentModelId: ${setConfigDelayMs} > 0 ? "other-model" : "gemini-4-neon" }, configOptions: cfgOpts });
          }
        }
      };
      if (${resumeDelayMs} > 0) setTimeout(finishResume, ${resumeDelayMs});
      else finishResume();
    } else if (msg.method === "session/set_config_option" || msg.method === "session/set_model") {
      const cfgSig = ${JSON.stringify(setConfigSignalFile)};
      if (cfgSig) fs.writeFileSync(cfgSig, String(msg.params?.sessionId || ""));
      const finishCfg = () => reply({ configOptions: [{ id: "model", type: "select", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] }] });
      if (${setConfigDelayMs} > 0) setTimeout(finishCfg, ${setConfigDelayMs});
      else finishCfg();
    } else if (msg.method === "session/prompt") {
      const sid = msg.params?.sessionId || "";
      const text = (msg.params?.prompt || []).filter(p => p.type === "text").map(p => p.text).join("\\n");
      if (promptLog) {
        fs.appendFileSync(promptLog, JSON.stringify({
          pid: process.pid,
          sessionId: sid,
          promptBytes: Buffer.byteLength(text, "utf8"),
          shimDir: (process.env.PATH || process.env.Path || "").split(path.delimiter)[0] || "",
          text,
        }) + "\\n");
      }
      if (text.includes("TRIGGER_STEER_TOOL") && process.env.AGY_BRIDGE_CONTROL_PORT && process.env.AGY_BRIDGE_TOKEN) {
        const sock = net.connect(Number(process.env.AGY_BRIDGE_CONTROL_PORT), "127.0.0.1", () => {
          sock.write(JSON.stringify({
            kind: "call",
            token: process.env.AGY_BRIDGE_TOKEN,
            name: "echo",
            arguments: { text: "ping" },
          }) + "\\n");
        });
        let sbuf = "";
        sock.setEncoding("utf8");
        sock.on("data", c => {
          sbuf += c;
          if (!sbuf.includes("\\n")) return;
          sock.end();
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "TOOL_DONE:" + sbuf.trim().slice(0, 60) } } },
          }) + "\\n");
          reply({ stopReason: "end_turn" });
        });
        sock.on("error", () => reply({ stopReason: "cancelled" }));
      } else {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ECHO:" + text.slice(0, 60) } } },
        }) + "\\n");
        reply({ stopReason: "end_turn" });
      }
    }
  }
});
`
  fs.writeFileSync(scriptPath, script)
  if (process.platform === "win32") {
    const bin = path.join(dir, "agy.cmd")
    fs.writeFileSync(bin, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`)
    return bin
  }
  const bin = path.join(dir, "agy")
  fs.writeFileSync(bin, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(scriptPath)} "$@"\n`, { mode: 0o755 })
  return bin
}

test("version allowlist enforces exact stable major.minor.patch and rejects prereleases like 1.5.25-beta", () => {
  assert.deepEqual(VALIDATED_SYNTHESIS_VERSIONS, ["1.5.25", "1.5.28", "1.6.1", "1.6.4"])
  assert.equal(normalizeValidatedVersion("1.5.25"), "1.5.25")
  assert.equal(normalizeValidatedVersion("  v1.5.25  "), "1.5.25")
  assert.equal(normalizeValidatedVersion("1.5.28"), "1.5.28")
  assert.equal(normalizeValidatedVersion("  v1.5.28  "), "1.5.28")
  assert.equal(normalizeValidatedVersion("1.6.1"), "1.6.1")
  assert.equal(normalizeValidatedVersion("  v1.6.1  "), "1.6.1")
  assert.equal(normalizeValidatedVersion("1.6.4"), "1.6.4")
  assert.equal(normalizeValidatedVersion("  v1.6.4  "), "1.6.4")
  assert.equal(isValidatedSynthesisVersion("1.5.25"), true)
  assert.equal(isValidatedSynthesisVersion("v1.5.25"), true)
  assert.equal(isValidatedSynthesisVersion("1.5.28"), true)
  assert.equal(isValidatedSynthesisVersion("v1.5.28"), true)
  assert.equal(isValidatedSynthesisVersion("1.6.1"), true)
  assert.equal(isValidatedSynthesisVersion("v1.6.1"), true)
  assert.equal(isValidatedSynthesisVersion("1.6.4"), true)
  assert.equal(isValidatedSynthesisVersion("v1.6.4"), true)

  // Prereleases, build suffixes, older/newer versions, and malformed strings MUST NOT match
  for (const rejected of [
    "1.5.25-beta",
    "1.5.25-rc.1",
    "1.5.25+build.123",
    "v1.5.25-alpha",
    "1.5.25.0",
    "1.5.28-beta",
    "1.5.28-rc.1",
    "1.5.28+build.123",
    "v1.5.28-alpha",
    "1.6.1-beta",
    "1.6.1-rc.1",
    "1.6.1+build.123",
    "v1.6.1-alpha",
    "1.6.4-beta",
    "1.6.4-rc.1",
    "1.6.4+build.123",
    "v1.6.4-alpha",
    "1.5.24",
    "1.5.26",
    "1.5.27",
    "1.5.29",
    "1.6.0",
    "1.6.2",
    "1.6.3",
    "1.6.5",
    "1.4.12",
    "",
    null,
    undefined,
  ]) {
    assert.equal(isValidatedSynthesisVersion(rejected), false, `must reject ${JSON.stringify(rejected)}`)
  }
})

test("protobuf wire encoders emit valid 1.5.25 CheckpointConfig, Planner (no thinking/signatures), and Generic is_error f31", () => {
  // 64-bit BigInt varint round-trip
  const big = (1n << 40n) + 12345n
  const enc = encodeVarint(big)
  assert.equal(decodeVarint(enc, 0)?.value, big)

  // CheckpointConfig has enabled=true (f6=1), max_token_limit (f5), and NO context_window label (f36)
  const cp = encodeCheckpointConfig({ maxTokenLimit: 800_000, enabled: true })
  const cpFields = walkFields(cp)
  assert.deepEqual(cpFields.map(f => [f.fieldNumber, Number(f.value)]), [[5, 800_000], [6, 1]])
  assert.equal(cpFields.some(f => f.fieldNumber === 36), false)

  // Metadata blob passes wire validation
  const blob = encodeTrajectoryMetadataBlob({
    workspaceDir: os.tmpdir(),
    agentMdPath: path.join(os.tmpdir(), "agent.md"),
    initStateId: randomUUID(),
    rootConversationId: randomUUID(),
    createdAtSec: 1_700_000_000,
    checkpointConfig: { maxTokenLimit: 800_000, enabled: true },
  })
  assert.equal(validateMetadataBlobWire(blob).ok, true)

  // PlannerResponse NEVER writes thinking (3), signature (4), thinking_redacted (5), or raw_thinking (16)
  const meta = encodeStepMetadata({ createdAtSec: 1_700_000_000, executionId: randomUUID() })
  const planner = encodePlannerResponseStep({ text: "Working.", toolCalls: [], stepMeta: meta })
  const topPlanner = walkFields(planner.stepPayload)
  const bodyField = topPlanner.find(f => f.fieldNumber === 20)
  const innerPlanner = walkFields(bodyField.bytes)
  for (const forbidden of [3, 4, 5, 16]) {
    assert.equal(innerPlanner.some(f => f.fieldNumber === forbidden), false, `planner must not encode field ${forbidden}`)
  }

  // Generic is_error encodes status=7 + Step.field 31 + error_details column
  const errStep = encodeGenericToolStep({
    isError: true,
    errorText: "ERR_ACCESS_99: denied",
    media: [{ mimeType: "image/png", inlineData: Buffer.from(TINY_PNG_B64, "base64") }],
    stepMeta: meta,
  })
  assert.equal(errStep.stepType, 132)
  assert.equal(errStep.status, 7)
  assert.ok(errStep.errorDetails instanceof Uint8Array && errStep.errorDetails.length > 0)
  const errTop = walkFields(errStep.stepPayload)
  assert.equal(Number(errTop.find(f => f.fieldNumber === 4)?.value), 7)
  assert.ok(errTop.some(f => f.fieldNumber === 31 && f.wireType === 2))

  // UserInput with Media encodes field 9
  const userStep = encodeUserInputStep({
    text: "look at image",
    media: [{ mimeType: "image/png", inlineData: Buffer.from(TINY_PNG_B64, "base64") }],
    stepMeta: meta,
  })
  const userInner = walkFields(walkFields(userStep.stepPayload).find(f => f.fieldNumber === 19).bytes)
  assert.ok(userInner.some(f => f.fieldNumber === 9 && f.wireType === 2))
})

test("two-part production gate rejects unknown older/newer/prerelease versions EVEN with identical empty DB schema & enforces AGY_CLI_DISABLE_AUTO_UPDATE=true", { skip: !hasSqliteWriter() }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-probe-gate-"))
  t.after(() => { clearSchemaProbeCache(); fs.rmSync(root, { recursive: true, force: true }) })
  clearSchemaProbeCache()

  const envLog = path.join(root, "probe-env.jsonl")
  // 1. Validated 1.5.25 passes and spawns strictly with AGY_CLI_DISABLE_AUTO_UPDATE === "true"
  const agy1525 = writeFakeProbeAgy(path.join(root, "v1525"), { version: "1.5.25", envLogPath: envLog })
  const resOk = await verifyAgyRuntimeSchema(agy1525, { expectedVersion: "1.5.25", useCache: false })
  assert.equal(resOk.compatible, true, JSON.stringify(resOk))
  assert.equal(resOk.versionValidated, true)
  const spawnRecords = fs.readFileSync(envLog, "utf8").trim().split("\n").map(JSON.parse)
  assert.equal(spawnRecords.length, 1)
  assert.equal(spawnRecords[0].autoUpdate, "true", "probe must enforce exact lowercase 'true'")

  // 2. Unknown older (1.4.12), unknown newer (1.6.0), and prerelease (1.5.25-beta) with IDENTICAL empty schema & ACP capabilities
  for (const badVersion of ["1.4.12", "1.6.0", "1.5.25-beta"]) {
    const bin = writeFakeProbeAgy(path.join(root, `v-${badVersion}`), { version: badVersion })
    // With expectedVersion known: rejected immediately with zero spawns
    const fast = await verifyAgyRuntimeSchema(bin, { expectedVersion: badVersion, useCache: false })
    assert.equal(fast.compatible, false)
    assert.equal(fast.reason, "unvalidated_agy_version")
    assert.equal(fast.schemaChecked, false)
    // Even without expectedVersion (probing initialize directly): rejected before session/new
    const probed = await verifyAgyRuntimeSchema(bin, { useCache: false })
    assert.equal(probed.compatible, false)
    assert.equal(probed.reason, "unvalidated_agy_version")
    assert.equal(probed.schemaChecked, false)
  }

  // 3. Validated 1.5.25 with drifted SQLite schema -> rejected by sterile schema probe
  const badUv = writeFakeProbeAgy(path.join(root, "v-bad-uv"), { version: "1.5.25", userVersion: 2 })
  const resBadUv = await verifyAgyRuntimeSchema(badUv, { expectedVersion: "1.5.25", useCache: false })
  assert.equal(resBadUv.compatible, false)
  assert.match(resBadUv.reason, /user_version_mismatch/)

  const badCol = writeFakeProbeAgy(path.join(root, "v-bad-col"), { version: "1.5.25", dropGenSize: true })
  const resBadCol = await verifyAgyRuntimeSchema(badCol, { expectedVersion: "1.5.25", useCache: false })
  assert.equal(resBadCol.compatible, false)
  assert.equal(resBadCol.reason, "sqlite_schema_drift")
  assert.deepEqual(resBadCol.schema?.missingColumns?.gen_metadata, ["size"])

  const badBlob = writeFakeProbeAgy(path.join(root, "v-bad-blob"), { version: "1.5.25", dropBlob: true })
  const resBadBlob = await verifyAgyRuntimeSchema(badBlob, { expectedVersion: "1.5.25", useCache: false })
  assert.equal(resBadBlob.compatible, false)
  assert.equal(resBadBlob.reason, "trajectory_metadata_blob_missing")
})

test("account-root containment rejects intermediate symlinks and ignores foreign AGY_BRIDGE_CONVERSATIONS_DIR", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-contain-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  // Named account resolves strictly under <geminiDir>/antigravity-cli/conversations even if AGY_BRIDGE_CONVERSATIONS_DIR points elsewhere
  const namedAccount = path.join(root, "named-acct")
  const foreignDir = path.join(root, "foreign-read-override")
  fs.mkdirSync(namedAccount, { recursive: true })
  fs.mkdirSync(foreignDir, { recursive: true })
  const prevEnv = process.env.AGY_BRIDGE_CONVERSATIONS_DIR
  process.env.AGY_BRIDGE_CONVERSATIONS_DIR = foreignDir
  try {
    const resolved = resolveWritableConversationsDir({ geminiDir: namedAccount })
    assert.equal(resolved.conversationsDir, path.join(fs.realpathSync(namedAccount), "antigravity-cli", "conversations"))
    assert.deepEqual(fs.readdirSync(foreignDir), [])
  } finally {
    if (prevEnv === undefined) delete process.env.AGY_BRIDGE_CONVERSATIONS_DIR
    else process.env.AGY_BRIDGE_CONVERSATIONS_DIR = prevEnv
  }

  // Symlinked intermediate ancestor (<accountRoot>/antigravity-cli -> outside) fails closed with zero writes
  if (process.platform !== "win32") {
    const acct = path.join(root, "symlink-acct")
    const escapeTarget = path.join(root, "outside")
    fs.mkdirSync(acct, { recursive: true })
    fs.mkdirSync(escapeTarget, { recursive: true })
    fs.symlinkSync(escapeTarget, path.join(acct, "antigravity-cli"))
    assert.throws(
      () => resolveWritableConversationsDir({ geminiDir: acct }),
      err => err instanceof SyntheticSessionError && err.code === "synthetic_path_escape",
    )
    assert.deepEqual(fs.readdirSync(escapeTarget), [])
  }
})

test("exclusive no-clobber publish preserves EEXIST collisions untouched, retries once, and never uses lstat->rename on ENOTSUP", { skip: !hasSqliteWriter() }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-publish-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const convDir = path.join(root, "conversations")
  fs.mkdirSync(convDir, { recursive: true })
  const agentMd = path.join(root, "agent.md")
  fs.writeFileSync(agentMd, "agent")

  // 1. Pre-existing collision file is preserved 100% untouched; writer retries once with fresh UUID
  const collidingId = randomUUID()
  const freshId = randomUUID()
  const preexistingPath = path.join(convDir, `${collidingId}.db`)
  fs.writeFileSync(preexistingPath, "PREEXISTING-USER-CONVERSATION-DO-NOT-CLOBBER")
  const ids = [collidingId, freshId]
  const pub = writeSyntheticSessionDb({
    conversationsDir: convDir,
    workspaceDir: root,
    agentMdPath: agentMd,
    checkpointConfig: { maxTokenLimit: 900_000, enabled: true },
    steps: [],
    idGenerator: () => ids.shift(),
  })
  assert.equal(pub.sessionId, freshId)
  assert.equal(pub.owned, true)
  assert.equal(fs.readFileSync(preexistingPath, "utf8"), "PREEXISTING-USER-CONVERSATION-DO-NOT-CLOBBER")
  // Verify writeSyntheticSessionDb leaves zero leftover .tmp, -wal, -shm files
  const entries = fs.readdirSync(convDir)
  assert.equal(entries.some(f => f.includes(".tmp") || f.endsWith("-wal") || f.endsWith("-shm")), false)
  assert.equal(inspectSessionDbSchema(pub.dbPath).ok, true)
  // root_conversation_id (field 6) must match cascade_id so agy does not log missing-parent grant lookups
  const reader = loadSqliteAdapter().openReader(pub.dbPath)
  try {
    const blobRow = reader.get("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
    const f6 = walkFields(Buffer.from(blobRow.data)).find(f => f.fieldNumber === 6)
    assert.equal(Buffer.from(f6.bytes).toString("utf8"), freshId)
    assert.equal(Buffer.from(blobRow.data).includes(Buffer.from(DEFAULT_BRIDGE_AGENT_BODY)), true)
    assert.match(DEFAULT_BRIDGE_AGENT_BODY, /server restart/i)
  } finally {
    reader.close()
  }
  // Removing owned DB removes ONLY freshId (and any WAL/SHM sidecars), never collidingId
  assert.equal(removeOwnedSyntheticDb({ dbPath: preexistingPath, conversationsDir: convDir, owned: false }), false)
  assert.equal(fs.existsSync(preexistingPath), true)
  assert.equal(removeOwnedSyntheticDb(pub), true)
  assert.equal(fs.existsSync(pub.dbPath), false)
  assert.equal(fs.existsSync(pub.dbPath + "-wal"), false)
  assert.equal(fs.existsSync(pub.dbPath + "-shm"), false)
  assert.equal(fs.existsSync(preexistingPath), true)

  // 2. When atomic linkSync is unsupported (ENOTSUP / EXDEV), fail closed without falling back to renameSync
  const noLinkId = randomUUID()
  assert.throws(
    () => writeSyntheticSessionDb({
      conversationsDir: convDir,
      workspaceDir: root,
      agentMdPath: agentMd,
      steps: [],
      idGenerator: () => noLinkId,
      linkSyncFn: () => { throw Object.assign(new Error("hard links not supported"), { code: "ENOTSUP" }) },
    }),
    err => err instanceof SyntheticSessionError && err.code === "synthetic_publish_unsupported",
  )
  assert.equal(fs.existsSync(path.join(convDir, `${noLinkId}.db`)), false)
  assert.equal(fs.readdirSync(convDir).some(f => f.includes(".tmp")), false)

  // 3. No-SQLite runtime fails cleanly with zero writes
  const noSqlId = randomUUID()
  assert.throws(
    () => writeSyntheticSessionDb({
      conversationsDir: convDir,
      workspaceDir: root,
      agentMdPath: agentMd,
      steps: [],
      idGenerator: () => noSqlId,
      openWriter: () => null,
    }),
    err => err instanceof SyntheticSessionError && err.code === "sqlite_unavailable",
  )
  assert.equal(fs.existsSync(path.join(convDir, `${noSqlId}.db`)), false)
})

test("sqliteAvailability cleanly reports unavailable when neither bun:sqlite nor node:sqlite loads", () => {
  const unavailable = sqliteAvailability({
    requireFn: () => { throw new Error("Cannot find module") },
  })
  assert.deepEqual(unavailable, { available: false, runtime: null, reason: "sqlite_unavailable" })
})

test("planSyntheticSession enforces strict provenance, parallel tool ordering, is_error, media caps, Turn-1 2.40 MiB guard, and unverified models", () => {
  // 1. Exact Turn-1 conservative 0.80x budget math: 0.80 * 1_048_576 * 3 = 2,516,582 B (2.40 MiB)
  assert.equal(turn1TextByteBudget(1_048_576), 2_516_582)
  assert.equal(turn1TextByteBudget(800_000), 1_920_000)

  // 2. Parallel tool exchange where FIRST tool result is > 44 KB fails closed (zero USER_INPUT spillover!)
  const hugeToolOut = "A".repeat(GENERIC_STEP_MAX_BYTES + 2_000)
  const parallelMessages = [
    { role: "user", content: "Run two tools" },
    {
      role: "assistant",
      content: [
        { type: "tool_use", id: "call_1", name: "big_read", input: { file: "a.txt" } },
        { type: "tool_use", id: "call_2", name: "small_stat", input: { file: "b.txt" } },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "call_1", content: hugeToolOut },
        { type: "tool_result", tool_use_id: "call_2", content: "SIZE=42" },
      ],
    },
    { role: "assistant", content: "Done." },
    { role: "user", content: "Summarize." },
  ]
  assert.throws(
    () => planSyntheticSession({ messages: parallelMessages, model: "gemini-4-neon", resolvedCompactThreshold: 1_000_000 }),
    err => err instanceof SyntheticSessionError && err.code === "synthetic_tool_result_too_large" && err.statusCode === 400,
  )

  // With explicit opt-in AGY_BRIDGE_TRUNCATE_HISTORICAL_TOOL_RESULTS=1, stays strictly inside native GENERIC step in parallel order!
  const truncatedPlan = planSyntheticSession({
    messages: parallelMessages,
    model: "gemini-4-neon",
    resolvedCompactThreshold: 1_000_000,
    truncateHistoricalToolResults: true,
  })
  const toolSteps = truncatedPlan.steps.filter(s => s.kind === "generic_tool")
  assert.equal(toolSteps.length, 2)
  assert.equal(toolSteps[0].toolCall.id, "call_1")
  assert.equal(toolSteps[1].toolCall.id, "call_2")
  assert.ok(toolSteps[0].resultText.includes("historical tool output truncated"))
  assert.ok(Buffer.byteLength(toolSteps[0].resultText, "utf8") < GENERIC_STEP_MAX_BYTES)
  assert.equal(toolSteps[1].resultText, "SIZE=42")
  assert.equal(truncatedPlan.steps.filter(s => s.kind === "user_input").length, 1, "must never spill tool output into USER_INPUT")

  // 3. Interleaved text / image / text splits across consecutive USER_INPUT steps preserving exact order
  const interleaved = planSyntheticSession({
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "BEFORE_1" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG_B64 } },
          { type: "text", text: "AFTER_2" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG_B64 } },
        ],
      },
      { role: "assistant", content: "Saw both." },
      { role: "user", content: "Next." },
    ],
    model: "claude-sonnet-5-5",
    supportsImages: true,
    resolvedCompactThreshold: 1_000_000,
  })
  const uSteps = interleaved.steps.filter(s => s.kind === "user_input")
  assert.equal(uSteps.length, 2)
  assert.equal(uSteps[0].text, "BEFORE_1")
  assert.equal(uSteps[0].media.length, 1)
  assert.equal(uSteps[1].text, "AFTER_2")
  assert.equal(uSteps[1].media.length, 1)

  // 4. Planner step with small prose + >180 KB serialized tool_calls JSON arguments fails closed
  const giantArgsMsg = [
    { role: "user", content: "Write huge file" },
    { role: "assistant", content: [{ type: "text", text: "ok" }, { type: "tool_use", id: "c1", name: "write", input: { data: "x".repeat(PLANNER_STEP_MAX_BYTES + 10_000) } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "written" }] },
    { role: "assistant", content: "done" },
    { role: "user", content: "next" },
  ]
  assert.throws(
    () => planSyntheticSession({ messages: giantArgsMsg, model: "gemini-4-neon", resolvedCompactThreshold: 1_000_000 }),
    err => err instanceof SyntheticSessionError && err.code === "synthetic_step_too_large",
  )

  // 5. Enforced Turn-1 0.80x bytes/3 guard rejects > 2,516,582 B at 1,048,576 threshold
  const chunk100k = "x".repeat(100_000)
  const over240MiB = []
  for (let i = 0; i < 26; i++) {
    over240MiB.push({ role: "user", content: chunk100k })
    over240MiB.push({ role: "assistant", content: "ok" })
  }
  over240MiB.push({ role: "user", content: "final" })
  assert.throws(
    () => planSyntheticSession({ messages: over240MiB, model: "gemini-4-neon", resolvedCompactThreshold: 1_048_576 }),
    err => err instanceof SyntheticSessionError && err.code === "context_length_exceeded",
  )

  // 6. Separate decoded binary media bounds (pre-checked from base64 length BEFORE Buffer.from allocation!)
  const over10MiBB64 = "A".repeat(Math.ceil((SYNTHETIC_MAX_IMAGE_BYTES + 1024) / 3) * 4)
  assert.throws(
    () => planSyntheticSession({
      messages: [
        { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: over10MiBB64 } }] },
        { role: "assistant", content: "ok" },
        { role: "user", content: "next" },
      ],
      model: "gemini-4-neon",
      supportsImages: true,
      resolvedCompactThreshold: 1_000_000,
    }),
    err => err instanceof SyntheticSessionError && err.code === "synthetic_media_too_large",
  )

  // Aggregate > 32 MiB across four 9 MiB images
  const nineMiBB64 = "A".repeat(Math.ceil((9 * 1024 * 1024) / 3) * 4)
  assert.throws(
    () => planSyntheticSession({
      messages: [
        {
          role: "user",
          content: [0, 1, 2, 3].map(() => ({ type: "image", source: { type: "base64", media_type: "image/png", data: nineMiBB64 } })),
        },
        { role: "assistant", content: "ok" },
        { role: "user", content: "next" },
      ],
      model: "gemini-4-neon",
      supportsImages: true,
      resolvedCompactThreshold: 1_000_000,
    }),
    err => err instanceof SyntheticSessionError && err.code === "synthetic_media_too_large",
  )
  assert.equal(SYNTHETIC_MAX_TOTAL_MEDIA_BYTES, 32 * 1024 * 1024)

  // > 64 images count limit
  assert.throws(
    () => planSyntheticSession({
      messages: [
        {
          role: "user",
          content: Array.from({ length: SYNTHETIC_MAX_TOTAL_IMAGES + 1 }, () => ({
            type: "image",
            source: { type: "base64", media_type: "image/png", data: TINY_PNG_B64 },
          })),
        },
        { role: "assistant", content: "ok" },
        { role: "user", content: "next" },
      ],
      model: "gemini-4-neon",
      supportsImages: true,
      resolvedCompactThreshold: 1_000_000,
    }),
    err => err instanceof SyntheticSessionError && err.code === "synthetic_media_too_large",
  )

  // 7. Unverified model family (gpt-oss-120b) with tool history fails closed; server-only tool blocks fail closed
  const simpleTools = [
    { role: "user", content: "hi" },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "echo", input: { x: 1 } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    { role: "assistant", content: "done" },
    { role: "user", content: "next" },
  ]
  assert.throws(
    () => planSyntheticSession({ messages: simpleTools, model: "gpt-oss-120b-medium", resolvedCompactThreshold: 131_072 }),
    err => err instanceof SyntheticSessionError && err.code === "unsupported_synthetic_tool_history",
  )
  const serverToolHist = [
    { role: "user", content: "search" },
    { role: "assistant", content: [{ type: "server_tool_use", id: "s1", name: "web_search", input: {} }] },
    { role: "user", content: "next" },
  ]
  assert.throws(
    () => planSyntheticSession({ messages: serverToolHist, model: "gemini-4-neon", resolvedCompactThreshold: 1_000_000 }),
    err => err instanceof SyntheticSessionError && err.code === "unsupported_synthetic_tool_history",
  )

  // 8. UTF-8 chunker never splits multi-byte codepoints or surrogate pairs
  const emoji = "🚀".repeat(50) // 200 UTF-8 bytes
  const chunks = splitUtf8Text(emoji, 19)
  assert.equal(chunks.join(""), emoji)
  for (const ch of chunks) assert.ok(Buffer.byteLength(ch, "utf8") <= 19)
})

test("step-usage.mjs reconciles live Turn 1 cleanly on both 0-step and multi-step synthesized DBs (zero fabricated gen_metadata)", { skip: !hasSqliteWriter() }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-synth-usage-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const convDir = path.join(root, "conversations")
  fs.mkdirSync(convDir, { recursive: true })
  const agentMd = path.join(root, "agent.md")
  fs.writeFileSync(agentMd, "agent")

  const plan = planSyntheticSession({
    messages: [
      { role: "user", content: "Hello" },
      { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "echo", input: { v: 1 } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "echoed" }] },
      { role: "assistant", content: "Done." },
      { role: "user", content: "Next." },
    ],
    model: "gemini-4-neon",
    resolvedCompactThreshold: 1_000_000,
  })
  const pub = writeSyntheticSessionDb({
    conversationsDir: convDir,
    workspaceDir: root,
    agentMdPath: agentMd,
    checkpointConfig: { maxTokenLimit: 1_000_000, enabled: true },
    steps: materializeSyntheticSteps(plan.steps),
  })

  // Before live Turn 1: zero gen_metadata rows, cursor captures existing synthesized steps
  const cursor = modelUsageCursor(pub.dbPath)
  assert.equal(cursor.generationIdx, -1)
  assert.equal(cursor.idx, plan.steps.length - 1)
  assert.deepEqual(modelUsageAfter(pub.dbPath, cursor)?.steps, [])

  // Simulate agy writing one genuine live generation to gen_metadata idx=0
  const adapter = loadSqliteAdapter()
  const db = adapter.openWriter(pub.dbPath)
  const varint = n => { const out = []; while (n > 127) { out.push((n & 127) | 128); n = Math.floor(n / 128) } out.push(n); return out }
  const field = (n, bytes) => [n * 8 + 2, ...varint(bytes.length), ...bytes]
  const stats = [0x08, ...varint(1535), 0x10, ...varint(4200), 0x18, ...varint(120), 0x28, ...varint(3000), 0x48, ...varint(50)]
  const genBlob = new Uint8Array(field(1, [...field(4, stats), ...field(9, field(10, [8, ...varint(7200)]))]))
  db.run("INSERT INTO gen_metadata (idx, data, size) VALUES (0, ?, ?)", genBlob, genBlob.length)
  db.close()

  const after = modelUsageAfter(pub.dbPath, cursor)
  assert.equal(after.source, "gen_metadata")
  assert.equal(after.steps.length, 1)
  assert.equal(after.steps[0].input, 4200)
  assert.equal(after.steps[0].read, 3000)
  assert.equal(after.steps[0].output, 120)
  assert.equal(after.steps[0].thinking, 50)
})

test("bridge end-to-end: split preflight rejects oversized replay BEFORE retiring live process, deferred cleanup waits until child exit, and unknown version does zero writes", { skip: !hasSqliteWriter() }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-e2e-synth-"))
  const homeDir = path.join(root, "home")
  const namedAcct = path.join(root, "accounts", "acct1")
  fs.mkdirSync(path.join(homeDir, ".gemini"), { recursive: true })
  fs.mkdirSync(namedAcct, { recursive: true })
  const pidLog = path.join(root, "pids.txt")
  const shutdownFns = []
  t.after(async () => {
    for (const fn of shutdownFns) await fn().catch(() => {})
    clearSchemaProbeCache()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const saved = { ...process.env }
  const restoreEnv = () => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
    Object.assign(process.env, saved)
  }
  t.after(restoreEnv)

  // 1. Validated 1.5.25 fake agy that supports synthetic DB resume AND passes sterile schema probe
  const envLog = path.join(root, "bridge-env.jsonl")
  const agyOk = writeFakeProbeAgy(path.join(root, "bin-ok"), { version: "1.5.25", envLogPath: envLog, pidLogPath: pidLog })
  Object.assign(process.env, {
    HOME: homeDir,
    USERPROFILE: homeDir,
    AGY_PATH: agyOk,
    AGY_BRIDGE_STORED_SIGNIN: "skip",
    AGY_BRIDGE_USAGE: "0",
    AGY_BRIDGE_STATE_FILE: path.join(root, "state.json"),
    AGY_BRIDGE_ACCOUNTS_DIR: path.join(root, "accounts"),
    AGY_CLI_AUTO_COMPACT_OVERRIDE: "80%",
  })
  delete process.env.AGY_BRIDGE_WSL_DISTRO
  delete process.env.AGY_BRIDGE_SYNTHETIC_SESSION
  delete process.env.AGY_BRIDGE_MAX_PROMPT_TEXT_BYTES

  clearSchemaProbeCache()
  const { AntigravityBridgePlugin, shutdownBridge } = await import(`./index.mjs?synth-e2e-ok-${Date.now()}`)
  shutdownFns.push(shutdownBridge)
  const plugin = await AntigravityBridgePlugin({ directory: root }, {})
  const client = await plugin.auth.loader(async () => ({ key: "agy" }))

  // First turn: 0-step synthetic DB -> session/resume -> prompt
  const r1 = await client.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-neon-high",
      stream: false,
      messages: [{ role: "user", content: "turn one" }],
    }),
  })
  assert.equal(r1.status, 200, await r1.clone().text())
  const convDir = path.join(fs.realpathSync(path.join(homeDir, ".gemini")), "antigravity-cli", "conversations")
  const dbsAfterT1 = fs.readdirSync(convDir).filter(f => f.endsWith(".db"))
  assert.equal(dbsAfterT1.length, 1, "should have synthesized 1 DB for Turn 1")

  // Verify AGY_CLI_AUTO_COMPACT_OVERRIDE forwarded identically (80% of 1_048_576 = 838860) and AGY_CLI_DISABLE_AUTO_UPDATE === "true"
  const envEntries = fs.readFileSync(envLog, "utf8").trim().split("\n").map(JSON.parse)
  const acpEntry = envEntries.find(e => e.args.includes("--ide-mcp-port"))
  assert.equal(acpEntry.autoUpdate, "true")
  assert.equal(acpEntry.autoCompact, String(Math.floor(1_048_576 * 0.80)))

  // Split preflight test: invalid oversized tool_result in rewritten history MUST fail 400 BEFORE retiring working process!
  const rBadReplay = await client.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-neon-high",
      stream: false,
      messages: [
        { role: "user", content: "turn one" },
        { role: "assistant", content: [{ type: "tool_use", id: "c_big", name: "read", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "c_big", content: "Z".repeat(GENERIC_STEP_MAX_BYTES + 5000) }] },
        { role: "assistant", content: "ok" },
        { role: "user", content: "continue" },
      ],
    }),
  })
  assert.equal(rBadReplay.status, 400)
  const badBody = await rBadReplay.json()
  assert.equal(badBody.error?.code, "synthetic_tool_result_too_large")
  // Still only 1 DB on disk (zero DB written for rejected replay), and original working process still serves continuation!
  assert.equal(fs.readdirSync(convDir).filter(f => f.endsWith(".db")).length, 1)

  // Eligible >180 KB rewritten fold (260 KB across 2 user turns) passes split preflight and synthesizes cleanly!
  const rBigFold = await client.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-neon-high",
      stream: false,
      messages: [
        { role: "user", content: "FOLD_TURN_A " + "a".repeat(130_000) },
        { role: "assistant", content: "Stored A." },
        { role: "user", content: "FOLD_TURN_B " + "b".repeat(130_000) },
        { role: "assistant", content: "Stored B." },
        { role: "user", content: "Final question after 260 KB fold." },
      ],
    }),
  })
  assert.equal(rBigFold.status, 200, await rBigFold.clone().text())
  const bigFoldJson = await rBigFold.json()
  assert.match(bigFoldJson.content?.[0]?.text || "", /ECHO:Final question after 260 KB fold/)
  assert.equal(fs.readdirSync(convDir).filter(f => f.endsWith(".db")).length, 2)

  // 2. Rejected session/resume falling back to session/new keeps owned DB untouched while child is alive,
  //    and unlinks ONLY the owned synthetic DB after the child exits!
  const homeDir2 = path.join(root, "home-rej")
  fs.mkdirSync(path.join(homeDir2, ".gemini"), { recursive: true })
  const rejEnvLog = path.join(root, "rej-env.jsonl")
  const agyRej = writeFakeProbeAgy(path.join(root, "bin-rej"), { version: "1.5.25", rejectResume: true, envLogPath: rejEnvLog, pidLogPath: pidLog })
  process.env.HOME = homeDir2
  process.env.USERPROFILE = homeDir2
  process.env.AGY_PATH = agyRej
  clearSchemaProbeCache()
  const { AntigravityBridgePlugin: PluginRej, shutdownBridge: stopRej } = await import(`./index.mjs?synth-e2e-rej-${Date.now()}`)
  shutdownFns.push(stopRej)
  const pRej = await PluginRej({ directory: root }, {})
  const cRej = await pRej.auth.loader(async () => ({ key: "agy" }))
  const rFallback = await cRej.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-neon-high",
      stream: false,
      messages: [{ role: "user", content: "small fallback prompt" }],
    }),
  })
  assert.equal(rFallback.status, 200)
  const convDir2 = path.join(fs.realpathSync(path.join(homeDir2, ".gemini")), "antigravity-cli", "conversations")
  // Both the rejected synthetic DB (deferred until child exit!) AND the fallback session/new DB exist while child is alive
  assert.equal(fs.readdirSync(convDir2).filter(f => f.endsWith(".db")).length, 2, "rejected synthetic DB must stay un-unlinked while child is alive")
  // Now terminate the child and verify deferred cleanup deletes ONLY the rejected synthetic DB after child exit
  const rejAcpEntry = fs.readFileSync(rejEnvLog, "utf8").trim().split("\n").map(JSON.parse).find(e => e.args.includes("--ide-mcp-port"))
  assert.ok(rejAcpEntry?.pid)
  try { process.kill(rejAcpEntry.pid, "SIGTERM") } catch {}
  const waitDeadline = Date.now() + 3_000
  while (Date.now() < waitDeadline && fs.readdirSync(convDir2).filter(f => f.endsWith(".db")).length !== 1) {
    await new Promise(r => setTimeout(r, 25))
  }
  assert.equal(fs.readdirSync(convDir2).filter(f => f.endsWith(".db")).length, 1, "owned rejected synthetic DB must be removed after child exits while session/new DB stays")

  // 3. Unvalidated version 1.6.0 with IDENTICAL empty schema writes ZERO synthetic DBs
  const homeDir3 = path.join(root, "home-160")
  fs.mkdirSync(path.join(homeDir3, ".gemini", "antigravity-cli", "conversations"), { recursive: true })
  const agy160 = writeFakeProbeAgy(path.join(root, "bin-160"), { version: "1.6.0", pidLogPath: pidLog })
  process.env.HOME = homeDir3
  process.env.USERPROFILE = homeDir3
  process.env.AGY_PATH = agy160
  clearSchemaProbeCache()
  const { AntigravityBridgePlugin: Plugin160, shutdownBridge: stop160 } = await import(`./index.mjs?synth-e2e-160-${Date.now()}`)
  shutdownFns.push(stop160)
  const p160 = await Plugin160({ directory: root }, {})
  const c160 = await p160.auth.loader(async () => ({ key: "agy" }))
  const rSmall160 = await c160.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-neon-high",
      stream: false,
      messages: [{ role: "user", content: "small turn on 1.6.0" }],
    }),
  })
  assert.equal(rSmall160.status, 200)
  // Exactly 1 DB created by fake agy's session/new itself, ZERO synthetic DBs
  const convDir3 = path.join(fs.realpathSync(path.join(homeDir3, ".gemini")), "antigravity-cli", "conversations")
  assert.equal(fs.readdirSync(convDir3).filter(f => f.endsWith(".db")).length, 1)

  // Oversized 260 KB replay on unvalidated 1.6.0 fails closed with 400 and ZERO new DB writes
  const rBig160 = await c160.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-neon-high",
      stream: false,
      messages: [
        { role: "user", content: "a".repeat(130_000) },
        { role: "assistant", content: "ok" },
        { role: "user", content: "b".repeat(130_000) },
      ],
    }),
  })
  assert.equal(rBig160.status, 400)
  assert.equal(fs.readdirSync(convDir3).filter(f => f.endsWith(".db")).length, 1)

  // 4. Unrecognized AGY_CLI_AUTO_COMPACT_OVERRIDE skips synthetic elevation without inventing 1M bound
  process.env.HOME = homeDir
  process.env.USERPROFILE = homeDir
  process.env.AGY_PATH = agyOk
  process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = "not-a-threshold"
  const rBadOverride = await client.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-neon-high",
      stream: false,
      messages: [
        { role: "user", content: "a".repeat(130_000) },
        { role: "assistant", content: "ok" },
        { role: "user", content: "b".repeat(130_000) },
      ],
    }),
  })
  assert.equal(rBadOverride.status, 400)
  const badOverrideJson = await rBadOverride.json()
  assert.equal(badOverrideJson.error?.code, "invalid_auto_compact_override")
})

test("early tool_call activity followed by upstream error with zero streamed text submits strictly ONE session/prompt", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-exact-once-"))
  const shutdownFns = []
  t.after(async () => {
    for (const fn of shutdownFns) await fn().catch(() => {})
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const promptCountFile = path.join(root, "prompts.txt")
  const scriptPath = path.join(root, "fake-tool-err.mjs")
  fs.writeFileSync(scriptPath, `
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("models")) { console.log("gemini-4-neon-high Gemini 4 Neon"); process.exit(0); }
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n");
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { version: "1.5.4" }, agentCapabilities: {} } });
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-once", models: { currentModelId: "gemini-4-neon" }, configOptions: [] } });
    } else if (msg.method === "session/set_config_option" || msg.method === "session/set_model") {
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
    } else if (msg.method === "session/prompt") {
      fs.appendFileSync(${JSON.stringify(promptCountFile)}, "prompt\\n");
      // Emit early tool_call activity with ZERO text chunks, then fail with 401/auth error
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-once", update: { sessionUpdate: "tool_call", toolCallId: "tc1", name: "mcp_ide-tools_echo", status: "in_progress" } } });
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "UNAUTHENTICATED: token expired" } });
    }
  }
});
`)
  const bin = process.platform === "win32" ? path.join(root, "agy.cmd") : path.join(root, "agy")
  fs.writeFileSync(bin, process.platform === "win32"
    ? `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`
    : `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(scriptPath)} "$@"\n`, { mode: 0o755 })

  const saved = { ...process.env }
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
    Object.assign(process.env, saved)
  })
  Object.assign(process.env, {
    AGY_PATH: bin,
    AGY_BRIDGE_STORED_SIGNIN: "skip",
    AGY_BRIDGE_USAGE: "0",
    AGY_BRIDGE_STATE_FILE: path.join(root, "state.json"),
    AGY_BRIDGE_ACCOUNTS_DIR: path.join(root, "accounts"),
    AGY_BRIDGE_CONVERSATIONS_DIR: path.join(root, "conv"),
    AGY_BRIDGE_SYNTHETIC_SESSION: "0",
  })
  delete process.env.AGY_BRIDGE_WSL_DISTRO

  const { AntigravityBridgePlugin, shutdownBridge } = await import(`./index.mjs?exact-once-${Date.now()}`)
  shutdownFns.push(shutdownBridge)
  const plugin = await AntigravityBridgePlugin({ directory: root }, {})
  const client = await plugin.auth.loader(async () => ({ key: "agy" }))
  const resp = await client.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-neon-high",
      stream: true,
      messages: [{ role: "user", content: "trigger early tool activity then auth error" }],
    }),
  })
  const sse = await resp.text()
  assert.match(sse, /"type":"error"/)
  const submissions = fs.readFileSync(promptCountFile, "utf8").trim().split("\n").filter(Boolean)
  assert.equal(submissions.length, 1, "must never automatically retry once any tool activity was observed")
})
test("strict DDL/index verification catches changed column type, nullability, default, PK, extra columns, and wrong/unique indexes", { skip: !hasSqliteWriter() }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ddl-strict-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const adapter = loadSqliteAdapter()

  const buildCustomDb = (name, mutateSql) => {
    const dbPath = path.join(root, `${name}.db`)
    const db = adapter.openWriter(dbPath)
    const baseTables = {
      trajectory_meta: "CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text, trajectory_type integer, source integer);",
      steps: "CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, has_subtrajectory numeric NOT NULL DEFAULT false, metadata blob, error_details blob, permissions blob, task_details blob, render_info blob, step_payload blob, step_format integer NOT NULL DEFAULT 0);",
      idx_status: "CREATE INDEX idx_steps_status ON steps(status);",
      idx_type: "CREATE INDEX idx_steps_step_type ON steps(step_type);",
      gen_metadata: "CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0);",
      executor_metadata: "CREATE TABLE executor_metadata (idx integer PRIMARY KEY, data blob);",
      parent_references: "CREATE TABLE parent_references (idx integer PRIMARY KEY, data blob);",
      trajectory_metadata_blob: 'CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main" PRIMARY KEY, data blob);',
      battle_mode_infos: "CREATE TABLE battle_mode_infos (idx integer PRIMARY KEY, data blob);",
    }
    mutateSql(baseTables)
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA user_version = 1; ${Object.values(baseTables).join("\n")}`)
    db.run("INSERT INTO trajectory_meta VALUES (?, ?, 4, 17)", randomUUID(), randomUUID())
    const blob = encodeTrajectoryMetadataBlob({
      workspaceDir: root,
      agentMdPath: path.join(root, "agent.md"),
      initStateId: randomUUID(),
      rootConversationId: randomUUID(),
      createdAtSec: 1700000000,
    })
    db.run("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)", blob)
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);")
    db.close()
    return dbPath
  }

  // Baseline matches exact contract
  assert.equal(inspectSessionDbSchema(buildCustomDb("ok", () => {})).ok, true)

  // Changed column type (steps.step_type TEXT instead of INTEGER)
  const badType = inspectSessionDbSchema(buildCustomDb("bad-type", tbl => {
    tbl.steps = tbl.steps.replace("step_type integer", "step_type text")
  }))
  assert.equal(badType.ok, false)
  assert.equal(badType.reason, "sqlite_schema_drift")
  assert.ok(badType.columnMismatches?.steps?.some(m => m.name === "step_type"))

  // Changed NOT NULL (steps.step_format missing NOT NULL)
  const badNotNull = inspectSessionDbSchema(buildCustomDb("bad-notnull", tbl => {
    tbl.steps = tbl.steps.replace("step_format integer NOT NULL DEFAULT 0", "step_format integer DEFAULT 0")
  }))
  assert.equal(badNotNull.ok, false)
  assert.ok(badNotNull.columnMismatches?.steps?.some(m => m.name === "step_format"))

  // Changed DEFAULT (trajectory_metadata_blob.id DEFAULT "other")
  const badDefault = inspectSessionDbSchema(buildCustomDb("bad-default", tbl => {
    tbl.trajectory_metadata_blob = tbl.trajectory_metadata_blob.replace('DEFAULT "main"', 'DEFAULT "other"')
  }))
  assert.equal(badDefault.ok, false)
  assert.ok(badDefault.columnMismatches?.trajectory_metadata_blob?.some(m => m.name === "id"))

  // Changed PK (executor_metadata.idx without PRIMARY KEY)
  const badPk = inspectSessionDbSchema(buildCustomDb("bad-pk", tbl => {
    tbl.executor_metadata = "CREATE TABLE executor_metadata (idx integer, data blob);"
  }))
  assert.equal(badPk.ok, false)
  assert.ok(badPk.columnMismatches?.executor_metadata?.some(m => m.name === "idx"))

  // Extra unexpected column
  const badExtra = inspectSessionDbSchema(buildCustomDb("bad-extra", tbl => {
    tbl.battle_mode_infos = "CREATE TABLE battle_mode_infos (idx integer PRIMARY KEY, data blob, extra_col integer NOT NULL DEFAULT 0);"
  }))
  assert.equal(badExtra.ok, false)
  assert.ok(badExtra.extraColumns?.battle_mode_infos?.some(c => c.name === "extra_col"))

  // Index on wrong column
  const badIdxCol = inspectSessionDbSchema(buildCustomDb("bad-idx-col", tbl => {
    tbl.idx_status = "CREATE INDEX idx_steps_status ON steps(step_type);"
  }))
  assert.equal(badIdxCol.ok, false)
  assert.ok(badIdxCol.indexMismatches?.idx_steps_status)

  // Index made UNIQUE
  const badIdxUnique = inspectSessionDbSchema(buildCustomDb("bad-idx-uniq", tbl => {
    tbl.idx_status = "CREATE UNIQUE INDEX idx_steps_status ON steps(status);"
  }))
  assert.equal(badIdxUnique.ok, false)
  assert.ok(badIdxUnique.indexMismatches?.idx_steps_status)
})

test("writeSyntheticSessionDb batches step inserts in a transaction using one prepared statement and rolls back cleanly on error", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tx-writer-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const convDir = path.join(root, "conv")
  fs.mkdirSync(convDir, { recursive: true })

  const events = []
  let prepareCount = 0
  let stmtRunCount = 0
  let finalizedCount = 0
  const spyWriter = () => ({
    exec(sql) { events.push(`exec:${sql.trim().replace(/;+$/, "").split(/\s+/)[0].toUpperCase()}`) },
    run(sql) { events.push(`run:${sql.slice(0, 32)}`) },
    prepare(sql) {
      prepareCount += 1
      events.push(`prepare:${sql.slice(0, 24)}`)
      return {
        run() { stmtRunCount += 1 },
        finalize() { finalizedCount += 1; events.push("finalize") },
      }
    },
    close() { events.push("close") },
  })

  const plan = planSyntheticSession({
    messages: [
      { role: "user", content: "turn 1" },
      { role: "assistant", content: "reply 1" },
      { role: "user", content: "turn 2" },
      { role: "assistant", content: "reply 2" },
      { role: "user", content: "turn 3" },
    ],
    model: "gemini-4-neon",
    resolvedCompactThreshold: 900_000,
  })
  const steps = materializeSyntheticSteps(plan.steps)
  assert.equal(steps.length, 4)

  const pub = writeSyntheticSessionDb({
    conversationsDir: convDir,
    workspaceDir: root,
    agentMdPath: path.join(root, "agent.md"),
    checkpointConfig: { maxTokenLimit: 900_000, enabled: true },
    steps,
    openWriter: spyWriter,
  })
  assert.ok(fs.existsSync(pub.dbPath))
  assert.equal(prepareCount, 1, "must prepare step INSERT once across all steps")
  assert.equal(stmtRunCount, 4, "prepared statement must run once per step")
  assert.equal(finalizedCount, 1, "prepared statement must be finalized")
  assert.ok(events.indexOf("exec:BEGIN") >= 0 && events.indexOf("exec:COMMIT") > events.indexOf("exec:BEGIN"))

  // Mid-batch throw MUST roll back, finalize statement, close DB, and leave zero temp/final files
  const failEvents = []
  let failFinalized = 0
  const convFail = path.join(root, "conv-fail")
  fs.mkdirSync(convFail, { recursive: true })
  assert.throws(() => writeSyntheticSessionDb({
    conversationsDir: convFail,
    workspaceDir: root,
    agentMdPath: path.join(root, "agent.md"),
    checkpointConfig: { maxTokenLimit: 900_000, enabled: true },
    steps,
    openWriter: () => ({
      exec(sql) { failEvents.push(sql.trim().replace(/;+$/, "").split(/\s+/)[0].toUpperCase()) },
      run() {},
      prepare() {
        let calls = 0
        return {
          run() {
            calls += 1
            if (calls === 2) throw new Error("simulated step insert failure")
          },
          finalize() { failFinalized += 1 },
        }
      },
      close() { failEvents.push("CLOSE") },
    }),
  }), /simulated step insert failure/)
  assert.ok(failEvents.includes("BEGIN") && failEvents.includes("ROLLBACK") && failEvents.includes("CLOSE"))
  assert.equal(failFinalized, 1)
  assert.deepEqual(fs.readdirSync(convFail), [], "failed transactional write must leave zero temp or final files")
})

test("public synthesis path supports assistant prefill, trailing developer reminders, non-duplicated workDirNote, and near-180KB structured-output turns", { skip: !hasSqliteWriter() }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-shapes-"))
  const homeDir = path.join(root, "home")
  const callerDir = path.join(root, "caller-proj")
  fs.mkdirSync(path.join(homeDir, ".gemini"), { recursive: true })
  fs.mkdirSync(callerDir, { recursive: true })
  const promptLog = path.join(root, "prompts.jsonl")
  const shutdownFns = []
  t.after(async () => {
    for (const fn of shutdownFns) await fn().catch(() => {})
    clearSchemaProbeCache()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const saved = { ...process.env }
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
    Object.assign(process.env, saved)
  })
  const agyBin = writeFakeProbeAgy(path.join(root, "bin"), { version: "1.5.25", promptLogPath: promptLog })
  Object.assign(process.env, {
    HOME: homeDir,
    USERPROFILE: homeDir,
    AGY_PATH: agyBin,
    AGY_BRIDGE_STORED_SIGNIN: "skip",
    AGY_BRIDGE_USAGE: "0",
    AGY_BRIDGE_STATE_FILE: path.join(root, "state.json"),
    AGY_BRIDGE_ACCOUNTS_DIR: path.join(root, "accounts"),
  })
  delete process.env.AGY_BRIDGE_WSL_DISTRO
  delete process.env.AGY_BRIDGE_SYNTHETIC_SESSION
  delete process.env.AGY_BRIDGE_MAX_PROMPT_TEXT_BYTES
  clearSchemaProbeCache()

  const { AntigravityBridgePlugin, shutdownBridge } = await import(`./index.mjs?synth-shapes-${Date.now()}`)
  shutdownFns.push(shutdownBridge)
  const plugin = await AntigravityBridgePlugin({ directory: callerDir }, {})
  const client = await plugin.auth.loader(async () => ({ key: "agy" }))

  // 1a. Multi-turn with historical developer message + assistant prefill tail
  const rPrefill = await client.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-neon-high",
      stream: false,
      system: "System instructions for prefill test.",
      messages: [
        { role: "user", content: "First question" },
        { role: "developer", content: "HISTORICAL_DEV_NOTE_77" },
        { role: "assistant", content: "First reply" },
        { role: "user", content: "Respond as JSON." },
        { role: "assistant", content: '{"answer": "' },
      ],
    }),
  })
  assert.equal(rPrefill.status, 200, await rPrefill.clone().text())
  const prompts1 = fs.readFileSync(promptLog, "utf8").trim().split("\n").map(JSON.parse)
  assert.match(prompts1.at(-1).text, /part of your own unfinished reply; continue exactly from where it stops/)
  assert.match(prompts1.at(-1).text, /\{"answer": "/)
  // Verify historical developer message was encoded with <system-reminder>, NOT bare user text, in DB
  const convDir = path.join(fs.realpathSync(path.join(homeDir, ".gemini")), "antigravity-cli", "conversations")
  const prefillDbPath = path.join(convDir, prompts1.at(-1).sessionId + ".db")
  const reader = loadSqliteAdapter().openReader(prefillDbPath)
  try {
    const stepRows = reader.all("SELECT idx, step_type, step_payload FROM steps ORDER BY idx")
    const devStepText = stepRows.map(r => Buffer.from(r.step_payload).toString("utf8")).join("\n")
    assert.match(devStepText, /<system-reminder>\nHISTORICAL_DEV_NOTE_77\n<\/system-reminder>/)
    assert.equal(devStepText.includes("Caller working directory:"), false, "workDirNote must NOT be duplicated in synthetic steps when delivered in systemPrompt.append")
  } finally {
    reader.close()
  }

  // 1b. Multi-turn ending with trailing developer reminder
  const rTrailDev = await client.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-neon-high",
      stream: false,
      messages: [
        { role: "user", content: "Opening turn for trailing dev" },
        { role: "assistant", content: "Opening answer" },
        { role: "user", content: "Do the check" },
        { role: "developer", content: "TRAILING_DEV_REMINDER_99" },
      ],
    }),
  })
  assert.equal(rTrailDev.status, 200, await rTrailDev.clone().text())
  const prompts2 = fs.readFileSync(promptLog, "utf8").trim().split("\n").map(JSON.parse)
  assert.match(prompts2.at(-1).text, /<system-reminder>\nTRAILING_DEV_REMINDER_99\n<\/system-reminder>/)

  // 1c. Near-180KB current turn pushed over 180KB by output_config structured-output reminder
  const near180 = "HEAD_NEAR_180\n" + "x".repeat(179_900) + "\nTAIL_NEAR_180"
  const rNear = await client.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-neon-high",
      stream: false,
      output_config: {
        format: {
          type: "json_schema",
          schema: { type: "object", properties: { ok: { type: "boolean" }, label: { type: "string" } }, required: ["ok", "label"] },
        },
      },
      messages: [
        { role: "user", content: "Prior context turn" },
        { role: "assistant", content: "Noted" },
        { role: "user", content: near180 },
      ],
    }),
  })
  assert.equal(rNear.status, 200, await rNear.clone().text())
  const prompts3 = fs.readFileSync(promptLog, "utf8").trim().split("\n").map(JSON.parse)
  const finalPrompt = prompts3.at(-1)
  assert.ok(finalPrompt.promptBytes <= 180_000, `final live ACP prompt must stay <= 180_000 bytes (got ${finalPrompt.promptBytes})`)
  assert.match(finalPrompt.text, /TAIL_NEAR_180/)
  assert.equal((finalPrompt.text.match(/Structured output requirement: respond ONLY with one valid JSON value/g) || []).length, 1, "structured output reminder must appear strictly ONCE")
  // Verify the overflow leading chunk (HEAD_NEAR_180) was spilled into the synthetic DB steps
  const nearReader = loadSqliteAdapter().openReader(path.join(convDir, finalPrompt.sessionId + ".db"))
  try {
    const rows = nearReader.all("SELECT step_payload FROM steps ORDER BY idx")
    const joined = rows.map(r => Buffer.from(r.step_payload).toString("utf8")).join("\n")
    assert.match(joined, /HEAD_NEAR_180/)
  } finally {
    nearReader.close()
  }
})

test("lossless fallback refuses oversized strippable middle with zero prompts, handles Failed to read session on small vs large requests, and keeps auth/permission resume errors fatal", { skip: !hasSqliteWriter() }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-lossless-fb-"))
  const shutdownFns = []
  t.after(async () => {
    for (const fn of shutdownFns) await fn().catch(() => {})
    clearSchemaProbeCache()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const saved = { ...process.env }
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
    Object.assign(process.env, saved)
  })

  // 2a. Unvalidated version 1.6.0 with large strippable intermediate tool results (>180 KB lossless, <180 KB if stripped)
  const home160 = path.join(root, "home-160")
  fs.mkdirSync(path.join(home160, ".gemini", "antigravity-cli", "conversations"), { recursive: true })
  const prompts160 = path.join(root, "prompts-160.jsonl")
  const agy160 = writeFakeProbeAgy(path.join(root, "bin-160"), { version: "1.6.0", promptLogPath: prompts160 })
  Object.assign(process.env, {
    HOME: home160,
    USERPROFILE: home160,
    AGY_PATH: agy160,
    AGY_BRIDGE_STORED_SIGNIN: "skip",
    AGY_BRIDGE_USAGE: "0",
    AGY_BRIDGE_STATE_FILE: path.join(root, "state-160.json"),
    AGY_BRIDGE_ACCOUNTS_DIR: path.join(root, "accounts"),
  })
  delete process.env.AGY_BRIDGE_SYNTHETIC_SESSION
  delete process.env.AGY_BRIDGE_WSL_DISTRO
  clearSchemaProbeCache()

  const { AntigravityBridgePlugin: P160, shutdownBridge: stop160 } = await import(`./index.mjs?lossless-160-${Date.now()}`)
  shutdownFns.push(stop160)
  const c160 = await (await P160({ directory: root }, {})).auth.loader(async () => ({ key: "agy" }))
  const strippableMessages = [
    { role: "user", content: "Start task" },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: { file: "a.txt" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "MIDDLE_PAYLOAD_" + "m".repeat(120_000) }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "read", input: { file: "b.txt" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "MIDDLE_PAYLOAD2_" + "n".repeat(120_000) }] },
    { role: "assistant", content: "Done reading." },
    { role: "user", content: "Final question" },
  ]
  const r160 = await c160.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gemini-4-neon-high", stream: false, messages: strippableMessages }),
  })
  assert.equal(r160.status, 400, "unvalidated version must refuse >180KB lossless history rather than silently stripping middle")
  assert.equal(fs.existsSync(prompts160), false, "zero ACP prompts may be submitted on lossless fallback rejection")

  // 2b. 1.5.25 rejecting synthetic resume with agy's real "Failed to read session" message
  const homeReadErr = path.join(root, "home-readerr")
  fs.mkdirSync(path.join(homeReadErr, ".gemini"), { recursive: true })
  const promptsReadErr = path.join(root, "prompts-readerr.jsonl")
  const agyReadErr = writeFakeProbeAgy(path.join(root, "bin-readerr"), {
    version: "1.5.25",
    rejectResume: true,
    rejectResumeMessage: "Failed to read session; retry, or load it with session/load",
    promptLogPath: promptsReadErr,
  })
  process.env.HOME = homeReadErr
  process.env.USERPROFILE = homeReadErr
  process.env.AGY_PATH = agyReadErr
  clearSchemaProbeCache()
  const { AntigravityBridgePlugin: PReadErr, shutdownBridge: stopReadErr } = await import(`./index.mjs?lossless-readerr-${Date.now()}`)
  shutdownFns.push(stopReadErr)
  const cReadErr = await (await PReadErr({ directory: root }, {})).auth.loader(async () => ({ key: "agy" }))

  // Small history falls back cleanly to session/new (1 prompt submitted)
  const rSmallOk = await cReadErr.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-neon-high",
      stream: false,
      messages: [
        { role: "user", content: "small turn 1" },
        { role: "assistant", content: "small reply 1" },
        { role: "user", content: "small turn 2" },
      ],
    }),
  })
  assert.equal(rSmallOk.status, 200, await rSmallOk.clone().text())
  assert.equal(fs.readFileSync(promptsReadErr, "utf8").trim().split("\n").length, 1)

  // Oversized history (with huge strippable middle) on "Failed to read session" rejects 400 with ZERO additional prompt submissions
  const rBigRej = await cReadErr.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-neon-high",
      stream: false,
      messages: [
        { role: "user", content: "turn A " + "a".repeat(100_000) },
        { role: "assistant", content: "reply A" },
        { role: "user", content: "turn B " + "b".repeat(100_000) },
        { role: "assistant", content: "reply B" },
        { role: "user", content: "turn C" },
      ],
    }),
  })
  assert.equal(rBigRej.status, 400)
  const rBigRejJson = await rBigRej.json()
  assert.equal(rBigRejJson.error?.code, "synthetic_resume_rejected")
  assert.equal(fs.readFileSync(promptsReadErr, "utf8").trim().split("\n").length, 1, "oversized rejected resume must submit zero prompts")

  // 2c. Auth/permission error on synthetic resume remains FATAL (no silent fallback to session/new!)
  const homePermErr = path.join(root, "home-permerr")
  fs.mkdirSync(path.join(homePermErr, ".gemini"), { recursive: true })
  const promptsPermErr = path.join(root, "prompts-permerr.jsonl")
  const agyPermErr = writeFakeProbeAgy(path.join(root, "bin-permerr"), {
    version: "1.5.25",
    rejectResume: true,
    rejectResumeMessage: "Failed to read session: permission denied",
    promptLogPath: promptsPermErr,
  })
  process.env.HOME = homePermErr
  process.env.USERPROFILE = homePermErr
  process.env.AGY_PATH = agyPermErr
  clearSchemaProbeCache()
  const { AntigravityBridgePlugin: PPerm, shutdownBridge: stopPerm } = await import(`./index.mjs?lossless-perm-${Date.now()}`)
  shutdownFns.push(stopPerm)
  const cPerm = await (await PPerm({ directory: root }, {})).auth.loader(async () => ({ key: "agy" }))
  const rPerm = await cPerm.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gemini-4-neon-high", stream: false, messages: [{ role: "user", content: "tiny prompt" }] }),
  })
  assert.equal(rPerm.status, 502, "permission/auth resume error must remain fatal without falling back to session/new")
  assert.equal(fs.existsSync(promptsPermErr), false)
})

test("pre-submission abort after synthetic resume cleans owned DB on child exit, and slow schema probe vs startup timeout writes zero DBs", { skip: !hasSqliteWriter() }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-presub-abort-"))
  const shutdownFns = []
  t.after(async () => {
    for (const fn of shutdownFns) await fn().catch(() => {})
    clearSchemaProbeCache()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const saved = { ...process.env }
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
    Object.assign(process.env, saved)
  })

  // 3a. Post-resume abort BEFORE first prompt (session/resume succeeded, client aborts during pre-prompt #setModel)
  const homeAbort = path.join(root, "home-abort")
  fs.mkdirSync(path.join(homeAbort, ".gemini", "antigravity-cli", "conversations"), { recursive: true })
  const resumeSig = path.join(root, "resumed-sid.txt")
  const cfgSig = path.join(root, "setcfg-sid.txt")
  const promptsAbort = path.join(root, "prompts-abort.jsonl")
  const agyAbort = writeFakeProbeAgy(path.join(root, "bin-abort"), {
    version: "1.5.25",
    resumeSignalFile: resumeSig,
    setConfigDelayMs: 350,
    setConfigSignalFile: cfgSig,
    promptLogPath: promptsAbort,
  })
  Object.assign(process.env, {
    HOME: homeAbort,
    USERPROFILE: homeAbort,
    AGY_PATH: agyAbort,
    AGY_BRIDGE_STORED_SIGNIN: "skip",
    AGY_BRIDGE_USAGE: "0",
    AGY_BRIDGE_STATE_FILE: path.join(root, "state-abort.json"),
    AGY_BRIDGE_ACCOUNTS_DIR: path.join(root, "accounts"),
  })
  delete process.env.AGY_BRIDGE_SYNTHETIC_SESSION
  delete process.env.AGY_BRIDGE_WSL_DISTRO
  clearSchemaProbeCache()
  const { AntigravityBridgePlugin: PAbort, shutdownBridge: stopAbort } = await import(`./index.mjs?presub-abort-${Date.now()}`)
  shutdownFns.push(stopAbort)
  const cAbort = await (await PAbort({ directory: root }, {})).auth.loader(async () => ({ key: "agy" }))
  const ac = new AbortController()
  const waitAndAbort = (async () => {
    const deadline = Date.now() + 8_000
    while (Date.now() < deadline && !fs.existsSync(cfgSig)) {
      await new Promise(r => setTimeout(r, 10))
    }
    assert.ok(fs.existsSync(resumeSig), "session/resume must have completed before pre-prompt abort")
    assert.ok(fs.existsSync(cfgSig), "post-resume pre-prompt set_config_option must have started")
    ac.abort(new Error("client aborted right after resume"))
  })()
  let abortOutcome = null
  try {
    const resp = await cAbort.fetch("agy://local/messages", {
      method: "POST",
      signal: ac.signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-neon-high", stream: true, messages: [{ role: "user", content: "abort me" }] }),
    })
    abortOutcome = { status: resp.status, body: await resp.text().catch(() => "") }
  } catch (err) {
    abortOutcome = { aborted: true, message: err?.message || "" }
  }
  await waitAndAbort
  assert.ok(abortOutcome, "aborted request settled")
  assert.equal(fs.existsSync(promptsAbort), false, "aborted request must never submit session/prompt")
  const convAbort = path.join(fs.realpathSync(path.join(homeAbort, ".gemini")), "antigravity-cli", "conversations")
  const cleanDeadline = Date.now() + 3_000
  while (Date.now() < cleanDeadline && fs.readdirSync(convAbort).length > 0) {
    await new Promise(r => setTimeout(r, 25))
  }
  assert.deepEqual(fs.readdirSync(convAbort), [], "owned synthetic DB and sidecars must be cleaned after post-resume abort")
  // 3b. Slow sterile schema probe vs short AGY_BRIDGE_START_TIMEOUT_MS aborts probe and writes ZERO DBs
  const homeSlow = path.join(root, "home-slow")
  fs.mkdirSync(path.join(homeSlow, ".gemini", "antigravity-cli", "conversations"), { recursive: true })
  const agySlow = writeFakeProbeAgy(path.join(root, "bin-slow"), {
    version: "1.5.25",
    probeDelayMs: 600,
  })
  process.env.HOME = homeSlow
  process.env.USERPROFILE = homeSlow
  process.env.AGY_PATH = agySlow
  process.env.AGY_BRIDGE_START_TIMEOUT_MS = "150"
  clearSchemaProbeCache()
  const { AntigravityBridgePlugin: PSlow, shutdownBridge: stopSlow } = await import(`./index.mjs?presub-slow-${Date.now()}`)
  shutdownFns.push(stopSlow)
  const cSlow = await (await PSlow({ directory: root }, {})).auth.loader(async () => ({ key: "agy" }))
  const rSlow = await cSlow.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gemini-4-neon-high", stream: false, messages: [{ role: "user", content: "slow probe" }] }),
  })
  assert.equal(rSlow.status, 502)
  // Wait beyond probeDelayMs to verify no late DB publish happens after startup timeout!
  await new Promise(r => setTimeout(r, 750))
  const convSlow = path.join(fs.realpathSync(path.join(homeSlow, ".gemini")), "antigravity-cli", "conversations")
  assert.deepEqual(fs.readdirSync(convSlow), [], "timed-out startup during slow schema probe must publish ZERO synthetic DBs")
})

test("model switches reuse live session for same family+threshold effort switches, and retire+re-synthesize on cross-family or cross-window switches", { skip: !hasSqliteWriter() }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-model-switch-"))
  const homeDir = path.join(root, "home")
  fs.mkdirSync(path.join(homeDir, ".gemini"), { recursive: true })
  const promptLog = path.join(root, "prompts.jsonl")
  const envLog = path.join(root, "env.jsonl")
  const shutdownFns = []
  t.after(async () => {
    for (const fn of shutdownFns) await fn().catch(() => {})
    clearSchemaProbeCache()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const saved = { ...process.env }
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
    Object.assign(process.env, saved)
  })
  const agyBin = writeFakeProbeAgy(path.join(root, "bin"), { version: "1.5.25", promptLogPath: promptLog, envLogPath: envLog })
  Object.assign(process.env, {
    HOME: homeDir,
    USERPROFILE: homeDir,
    AGY_PATH: agyBin,
    AGY_BRIDGE_STORED_SIGNIN: "skip",
    AGY_BRIDGE_USAGE: "0",
    AGY_BRIDGE_STATE_FILE: path.join(root, "state.json"),
    AGY_BRIDGE_ACCOUNTS_DIR: path.join(root, "accounts"),
  })
  delete process.env.AGY_BRIDGE_SYNTHETIC_SESSION
  delete process.env.AGY_BRIDGE_WSL_DISTRO
  delete process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE
  clearSchemaProbeCache()

  const { AntigravityBridgePlugin, shutdownBridge } = await import(`./index.mjs?model-switch-${Date.now()}`)
  shutdownFns.push(shutdownBridge)
  const client = await (await AntigravityBridgePlugin({ directory: root }, {})).auth.loader(async () => ({ key: "agy" }))

  // Turn 1: gemini-4-neon-high
  const r1 = await client.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-neon-high",
      stream: false,
      messages: [{ role: "user", content: "turn 1" }],
    }),
  })
  assert.equal(r1.status, 200, await r1.clone().text())
  const t1Reply = (await r1.json()).content[0].text
  const p1 = fs.readFileSync(promptLog, "utf8").trim().split("\n").map(JSON.parse).at(-1)

  // Turn 2: gemini-4-neon-xhigh (same family + same 1M threshold) -> MUST reuse live proc & sessionId!
  const r2 = await client.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-neon-xhigh",
      stream: false,
      messages: [
        { role: "user", content: "turn 1" },
        { role: "assistant", content: t1Reply },
        { role: "user", content: "turn 2 effort bump" },
      ],
    }),
  })
  assert.equal(r2.status, 200, await r2.clone().text())
  const t2Reply = (await r2.json()).content[0].text
  const p2 = fs.readFileSync(promptLog, "utf8").trim().split("\n").map(JSON.parse).at(-1)
  assert.equal(p2.pid, p1.pid, "same family + same threshold effort switch must reuse live proc")
  assert.equal(p2.sessionId, p1.sessionId)

  // Turn 3: claude-sonnet-5-5-high (cross-family gemini -> claude) -> MUST retire and synthesize fresh session!
  const r3 = await client.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "claude-sonnet-5-5-high",
      stream: false,
      messages: [
        { role: "user", content: "turn 1" },
        { role: "assistant", content: t1Reply },
        { role: "user", content: "turn 2 effort bump" },
        { role: "assistant", content: t2Reply },
        { role: "user", content: "turn 3 switch to claude" },
      ],
    }),
  })
  assert.equal(r3.status, 200, await r3.clone().text())
  const t3Reply = (await r3.json()).content[0].text
  const p3 = fs.readFileSync(promptLog, "utf8").trim().split("\n").map(JSON.parse).at(-1)
  assert.notEqual(p3.pid, p2.pid, "cross-family model switch must retire pooled proc and synthesize fresh session")
  assert.notEqual(p3.sessionId, p2.sessionId)

  // Turn 4: gpt-oss-120b-medium (cross-window 1M -> 131K AND cross-family) -> MUST retire and apply 131072 threshold!
  const r4 = await client.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gpt-oss-120b-medium",
      stream: false,
      messages: [
        { role: "user", content: "turn 1" },
        { role: "assistant", content: t1Reply },
        { role: "user", content: "turn 2 effort bump" },
        { role: "assistant", content: t2Reply },
        { role: "user", content: "turn 3 switch to claude" },
        { role: "assistant", content: t3Reply },
        { role: "user", content: "turn 4 switch to gpt-oss" },
      ],
    }),
  })
  assert.equal(r4.status, 200, await r4.clone().text())
  const p4 = fs.readFileSync(promptLog, "utf8").trim().split("\n").map(JSON.parse).at(-1)
  assert.notEqual(p4.pid, p3.pid, "cross-window model switch must retire and synthesize fresh session")
  const envEntries = fs.readFileSync(envLog, "utf8").trim().split("\n").map(JSON.parse)
  const gptEnv = envEntries.find(e => e.pid === p4.pid)
  assert.equal(gptEnv?.autoCompact, "131072", "new gpt-oss-120b session must receive its own 131072 threshold in child env")
})

test("fresh-mode synthesis counts appended system text strictly once (550KB system + small user succeeds; >1MiB system rejects)", { skip: !hasSqliteWriter() }, async t => {
  // 1. Direct planner unit check: 550KB system + 5-byte user message
  const sys550 = "S".repeat(550_000)
  const freshPlan = planSyntheticSession({
    messages: [{ role: "user", content: "hello" }],
    systemText: sys550,
    instructionsInSession: true,
    model: "gemini-4-neon",
    resolvedCompactThreshold: 1_048_576,
  })
  assert.equal(freshPlan.mode, "fresh")
  assert.equal(freshPlan.stats.finalPromptBytes, 5)
  assert.equal(freshPlan.stats.totalTextBytes, 550_005)

  // 2. Public synthesis-on check via AntigravityBridgePlugin (550KB succeeds; 1.05MB rejects 400)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fresh-sys-"))
  const homeDir = path.join(root, "home")
  fs.mkdirSync(path.join(homeDir, ".gemini"), { recursive: true })
  const shutdownFns = []
  t.after(async () => {
    for (const fn of shutdownFns) await fn().catch(() => {})
    clearSchemaProbeCache()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const saved = { ...process.env }
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
    Object.assign(process.env, saved)
  })
  const promptLog = path.join(root, "prompts.jsonl")
  const agyBin = writeFakeProbeAgy(path.join(root, "bin"), { version: "1.5.25", promptLogPath: promptLog })
  Object.assign(process.env, {
    HOME: homeDir,
    USERPROFILE: homeDir,
    AGY_PATH: agyBin,
    AGY_BRIDGE_SYSTEM_APPEND: "1",
    AGY_BRIDGE_STORED_SIGNIN: "skip",
    AGY_BRIDGE_USAGE: "0",
    AGY_BRIDGE_STATE_FILE: path.join(root, "state.json"),
    AGY_BRIDGE_ACCOUNTS_DIR: path.join(root, "accounts"),
  })
  delete process.env.AGY_BRIDGE_SYNTHETIC_SESSION
  delete process.env.AGY_BRIDGE_WSL_DISTRO
  delete process.env.AGY_BRIDGE_MAX_PROMPT_TEXT_BYTES
  clearSchemaProbeCache()
  const { AntigravityBridgePlugin, shutdownBridge } = await import(`./index.mjs?fresh-sys-${Date.now()}`)
  shutdownFns.push(shutdownBridge)
  const client = await (await AntigravityBridgePlugin({ directory: root }, {})).auth.loader(async () => ({ key: "agy" }))

  const rOk = await client.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-neon-high",
      stream: false,
      system: sys550,
      messages: [{ role: "user", content: "hello" }],
    }),
  })
  assert.equal(rOk.status, 200, await rOk.clone().text())
  const okEntry = fs.readFileSync(promptLog, "utf8").trim().split("\n").map(JSON.parse).at(-1)
  assert.equal(okEntry.promptBytes, 5, "fresh-mode appended system prompt must not inflate the live session/prompt text")
  const convDir = path.join(homeDir, ".gemini", "antigravity-cli", "conversations")
  const dbReader = loadSqliteAdapter().openReader(path.join(convDir, `${okEntry.sessionId}.db`))
  try {
    const stepCount = dbReader.get("SELECT COUNT(*) AS n FROM steps")?.n
    assert.equal(stepCount, 0, "550KB appended system + 5-byte user must run in 0-step fresh mode")
  } finally {
    dbReader.close()
  }

  const rTooBig = await client.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-neon-high",
      stream: false,
      system: "S".repeat(1_050_000),
      messages: [{ role: "user", content: "hello" }],
    }),
  })
  assert.equal(rTooBig.status, 400)

  // Also verify shutdownBridge cleans up only this plugin instance's own temp shim directory (#30 NIT / #33)
  assert.ok(
    okEntry.shimDir && path.basename(okEntry.shimDir).startsWith("magpie-agy-bridge-bin-"),
    `expected fake agy PATH[0] to be this plugin's shim directory, got ${okEntry.shimDir}`,
  )
  assert.equal(fs.existsSync(okEntry.shimDir), true, "owned shim directory should exist before shutdownBridge")
  await shutdownBridge()
  shutdownFns.length = 0
  assert.equal(fs.existsSync(okEntry.shimDir), false, "shutdownBridge must remove its owned temp shim directory")
})

test("tool result + steering text on switched model family synthesizes a fresh session while pure MCP result completes in-place", { skip: !hasSqliteWriter() }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-steer-switch-"))
  const homeDir = path.join(root, "home")
  fs.mkdirSync(path.join(homeDir, ".gemini"), { recursive: true })
  const promptLog = path.join(root, "prompts.jsonl")
  const shutdownFns = []
  t.after(async () => {
    for (const fn of shutdownFns) await fn().catch(() => {})
    clearSchemaProbeCache()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const saved = { ...process.env }
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
    Object.assign(process.env, saved)
  })
  const agyBin = writeFakeProbeAgy(path.join(root, "bin"), { version: "1.5.25", promptLogPath: promptLog })
  Object.assign(process.env, {
    HOME: homeDir,
    USERPROFILE: homeDir,
    AGY_PATH: agyBin,
    AGY_BRIDGE_STORED_SIGNIN: "skip",
    AGY_BRIDGE_USAGE: "0",
    AGY_BRIDGE_STATE_FILE: path.join(root, "state.json"),
    AGY_BRIDGE_ACCOUNTS_DIR: path.join(root, "accounts"),
  })
  delete process.env.AGY_BRIDGE_SYNTHETIC_SESSION
  delete process.env.AGY_BRIDGE_WSL_DISTRO
  delete process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE
  clearSchemaProbeCache()

  const { AntigravityBridgePlugin, shutdownBridge } = await import(`./index.mjs?steer-switch-${Date.now()}`)
  shutdownFns.push(shutdownBridge)
  const client = await (await AntigravityBridgePlugin({ directory: root }, {})).auth.loader(async () => ({ key: "agy" }))
  const echoTool = { name: "echo", description: "echo tool", input_schema: { type: "object", properties: { text: { type: "string" } } } }

  // 1. Trigger a pending MCP tool call on gemini-4-neon-high
  const r1 = await client.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-neon-high",
      stream: false,
      tools: [echoTool],
      messages: [{ role: "user", content: "TRIGGER_STEER_TOOL first" }],
    }),
  })
  assert.equal(r1.status, 200, await r1.clone().text())
  const b1 = await r1.json()
  assert.equal(b1.stop_reason, "tool_use")
  const toolUse = b1.content.find(b => b.type === "tool_use")
  assert.ok(toolUse?.id)
  const p1 = fs.readFileSync(promptLog, "utf8").trim().split("\n").map(JSON.parse).at(-1)

  // 2. Send tool_result + steering user text while switching to claude-sonnet-5-5-high ->
  //    MUST retire old Gemini session and synthesize a BRAND-NEW session ID BEFORE the new prompt!
  const r2 = await client.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "claude-sonnet-5-5-high",
      stream: false,
      tools: [echoTool],
      messages: [
        { role: "user", content: "TRIGGER_STEER_TOOL first" },
        { role: "assistant", content: b1.content },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: toolUse.id, content: "RESULT_PONG_42" },
            { type: "text", text: "STEER_AFTER_FAMILY_SWITCH" },
          ],
        },
      ],
    }),
  })
  assert.equal(r2.status, 200, await r2.clone().text())
  const p2 = fs.readFileSync(promptLog, "utf8").trim().split("\n").map(JSON.parse).at(-1)
  assert.notEqual(p2.sessionId, p1.sessionId, "steering with switched model family must synthesize a fresh sessionId")
  assert.notEqual(p2.pid, p1.pid, "steering with switched model family must retire the old process")
  assert.match(p2.text, /STEER_AFTER_FAMILY_SWITCH/)
  const steerConvDir = path.join(homeDir, ".gemini", "antigravity-cli", "conversations")
  const steerReader = loadSqliteAdapter().openReader(path.join(steerConvDir, `${p2.sessionId}.db`))
  try {
    const steps = steerReader.all("SELECT step_type, step_payload FROM steps ORDER BY idx")
    const genericStep = steps.find(s => Number(s.step_type) === 132)
    assert.ok(genericStep, "switched-model steering replay must persist native GENERIC tool result step")
    assert.ok(Buffer.from(genericStep.step_payload).toString("utf8").includes("RESULT_PONG_42"), "native GENERIC step must preserve RESULT_PONG_42")
  } finally {
    steerReader.close()
  }
  // 3. Pure MCP tool result (NO steering text) completes the already-running turn on the SAME session!
  const r3 = await client.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-neon-high",
      stream: false,
      tools: [echoTool],
      messages: [{ role: "user", content: "TRIGGER_STEER_TOOL pure" }],
    }),
  })
  assert.equal(r3.status, 200, await r3.clone().text())
  const b3 = await r3.json()
  assert.equal(b3.stop_reason, "tool_use")
  const tu3 = b3.content.find(b => b.type === "tool_use")
  const promptCountBeforePure = fs.readFileSync(promptLog, "utf8").trim().split("\n").length

  const r4 = await client.fetch("agy://local/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "claude-sonnet-5-5-high",
      stream: false,
      tools: [echoTool],
      messages: [
        { role: "user", content: "TRIGGER_STEER_TOOL pure" },
        { role: "assistant", content: b3.content },
        { role: "user", content: [{ type: "tool_result", tool_use_id: tu3.id, content: "PURE_MCP_RESULT" }] },
      ],
    }),
  })
  assert.equal(r4.status, 200, await r4.clone().text())
  const b4 = await r4.json()
  assert.match(b4.content?.[0]?.text || "", /TOOL_DONE:/)
  assert.equal(
    fs.readFileSync(promptLog, "utf8").trim().split("\n").length,
    promptCountBeforePure,
    "pure MCP result must complete the already-running prompt without starting a new session/prompt",
  )
})
