import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { concatBytes, pbBytes, pbString, pbVarint } from "./protobuf.mjs"
import {
  assertAcpRpcOk,
  assertModelSelected,
  checkEmbeddedProtoDescriptors,
  extractFileDescriptorProto,
  isAllowedCanaryPermissionTool,
  makeSolidPng,
  runDriftCli,
  runLiveCanary,
} from "./scripts/check-agy-drift.mjs"
import { hasSqliteWriter } from "./session-synth.mjs"

function encodeFieldDescriptor(name, number) {
  return concatBytes([pbString(1, name), pbVarint(3, number)])
}

function encodeMessageDescriptor(name, fields) {
  return concatBytes([
    pbString(1, name),
    ...Object.entries(fields).map(([num, fname]) => pbBytes(2, encodeFieldDescriptor(fname, Number(num)))),
  ])
}

function encodeEnumDescriptor(name, values) {
  return concatBytes([
    pbString(1, name),
    ...Object.entries(values).map(([num, vname]) => pbBytes(2, concatBytes([pbString(1, vname), pbVarint(2, Number(num))]))),
  ])
}

function encodeFileDescriptor(fileName, { messages = {}, enums = {} }) {
  return concatBytes([
    pbString(1, fileName),
    ...Object.entries(messages).map(([mname, fields]) => pbBytes(4, encodeMessageDescriptor(mname, fields))),
    ...Object.entries(enums).map(([ename, values]) => pbBytes(5, encodeEnumDescriptor(ename, values))),
  ])
}

test("extractFileDescriptorProto and checkEmbeddedProtoDescriptors validate exact field tags and catch shifted tags", () => {
  const sampleContract = {
    "demo/trajectory.proto": {
      messages: {
        Step: { 1: "type", 4: "status", 31: "error", 140: "generic" },
      },
    },
    "demo/cortex.proto": {
      messages: {
        CheckpointConfig: { 5: "max_token_limit", 6: "enabled" },
      },
      enums: {
        CortexStepStatus: { 3: "CORTEX_STEP_STATUS_DONE", 7: "CORTEX_STEP_STATUS_ERROR" },
      },
    },
  }

  // Embed two consecutive FileDescriptorProtos surrounded by arbitrary binary noise
  const goodBinary = concatBytes([
    Buffer.from("ELF-NOISE-HEADER\x00\xff\xfe"),
    encodeFileDescriptor("demo/trajectory.proto", sampleContract["demo/trajectory.proto"]),
    encodeFileDescriptor("demo/cortex.proto", sampleContract["demo/cortex.proto"]),
    Buffer.from("TRAILING-RODATA\x00"),
  ])

  const fdp1 = extractFileDescriptorProto(goodBinary, "demo/trajectory.proto")
  assert.ok(fdp1)
  assert.equal(fdp1.messages.get("Step").get(31), "error")
  // Stopping on second field 1 ensures adjacent FileDescriptorProto is NOT merged into fdp1
  assert.equal(fdp1.messages.has("CheckpointConfig"), false)

  const okRes = checkEmbeddedProtoDescriptors(goodBinary, sampleContract)
  assert.equal(okRes.ok, true)
  assert.equal(okRes.checkedFields, 6)
  assert.equal(okRes.checkedEnums, 2)

  // Shifted field tag (31 -> 32) and renamed enum value MUST fail with exact diff
  const driftedBinary = concatBytes([
    encodeFileDescriptor("demo/trajectory.proto", {
      messages: { Step: { 1: "type", 4: "status", 32: "error", 140: "generic" } },
    }),
    encodeFileDescriptor("demo/cortex.proto", {
      messages: { CheckpointConfig: { 5: "max_token_limit", 6: "enabled" } },
      enums: { CortexStepStatus: { 3: "CORTEX_STEP_STATUS_DONE", 7: "CORTEX_STEP_STATUS_FAILED" } },
    }),
  ])
  const failRes = checkEmbeddedProtoDescriptors(driftedBinary, sampleContract)
  assert.equal(failRes.ok, false)
  assert.equal(failRes.fieldMismatches.length, 1)
  assert.equal(failRes.fieldMismatches[0].fieldNumber, 31)
  assert.equal(failRes.fieldMismatches[0].expected, "error")
  assert.equal(failRes.fieldMismatches[0].actual, null)
  assert.equal(failRes.enumMismatches.length, 1)
  assert.equal(failRes.enumMismatches[0].valueNumber, 7)
})

test("makeSolidPng produces valid PNG bytes with exact magic header and IEND footer", () => {
  const png = makeSolidPng(8, 8, [0, 255, 255])
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  assert.equal(png.subarray(png.length - 8, png.length - 4).toString("ascii"), "IEND")
})

test("runDriftCli reports pass on valid 1.5.25 schema, fails non-zero on schema drift, and enforces AGY_CLI_DISABLE_AUTO_UPDATE=true", { skip: !hasSqliteWriter() }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-drift-cli-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const envLog = path.join(root, "drift-env.jsonl")
  const protoUrl = new URL("./protobuf.mjs", import.meta.url).href
  const synthUrl = new URL("./session-synth.mjs", import.meta.url).href
  const shellQuote = v => `'${String(v).replaceAll("'", "'\\''")}'`

  const makeMock = (name, { version, userVersion = 1, dropGenSize = false }) => {
    const dir = path.join(root, name)
    fs.mkdirSync(dir, { recursive: true })
    const script = path.join(dir, "mock.mjs")
    fs.writeFileSync(script, `
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { encodeTrajectoryMetadataBlob } from ${JSON.stringify(protoUrl)};
import { loadSqliteAdapter } from ${JSON.stringify(synthUrl)};
fs.appendFileSync(${JSON.stringify(envLog)}, JSON.stringify({ autoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE }) + "\\n");
const args = process.argv.slice(2);
const getArg = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const convDir = path.join(getArg("--gemini-dir"), getArg("--app-data-dir") || "antigravity-cli", "conversations");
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
    const send = result => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
    if (msg.method === "initialize") {
      send({ protocolVersion: 1, agentInfo: { version: ${JSON.stringify(version)} }, agentCapabilities: { sessionCapabilities: { resume: true } } });
    } else if (msg.method === "session/new") {
      const sid = randomUUID();
      fs.mkdirSync(convDir, { recursive: true });
      const db = loadSqliteAdapter().openWriter(path.join(convDir, sid + ".db"));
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
      const blob = encodeTrajectoryMetadataBlob({
        workspaceDir: msg.params.cwd,
        agentMdPath: path.join(msg.params.cwd, ".agents", "agents", "magpie-bridge", "agent.md"),
        initStateId: randomUUID(),
        rootConversationId: randomUUID(),
        createdAtSec: Math.floor(Date.now() / 1000),
      });
      db.run("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)", blob);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      db.close();
      send({ sessionId: sid });
    }
  }
});
`)
    const bin = process.platform === "win32" ? path.join(dir, "agy.cmd") : path.join(dir, "agy")
    fs.writeFileSync(bin, process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`, { mode: 0o755 })
    return bin
  }

  // 1. Valid 1.5.25 passes with --strict-version
  const okBin = makeMock("ok", { version: "1.5.25" })
  const outOk = []
  const rcOk = await runDriftCli(["--binary", okBin, "--strict-version", "--json"], { out: line => outOk.push(line) })
  assert.equal(rcOk, 0, outOk.join("\n"))
  const parsedOk = JSON.parse(outOk.join("\n"))
  assert.equal(parsedOk.ok, true)
  assert.equal(parsedOk.runtimeSchema.version, "1.5.25")
  assert.equal(parsedOk.runtimeSchema.versionValidated, true)

  // Verify probe spawned strictly with AGY_CLI_DISABLE_AUTO_UPDATE === "true"
  const envRows = fs.readFileSync(envLog, "utf8").trim().split("\n").map(JSON.parse)
  assert.ok(envRows.length >= 1 && envRows.every(r => r.autoUpdate === "true"))

  // 2. Bumped user_version = 2 fails non-zero
  const uvBin = makeMock("bad-uv", { version: "1.5.25", userVersion: 2 })
  const outUv = []
  const rcUv = await runDriftCli(["--binary", uvBin, "--json"], { out: line => outUv.push(line) })
  assert.equal(rcUv, 1)
  assert.match(JSON.parse(outUv.join("\n")).runtimeSchema.reason, /user_version_mismatch/)

  // 3. Missing gen_metadata.size fails non-zero
  const colBin = makeMock("bad-col", { version: "1.5.25", dropGenSize: true })
  const outCol = []
  const rcCol = await runDriftCli(["--binary", colBin, "--json"], { out: line => outCol.push(line) })
  assert.equal(rcCol, 1)
  assert.equal(JSON.parse(outCol.join("\n")).runtimeSchema.reason, "sqlite_schema_drift")

  // 4. --live without AGY_BRIDGE_LIVE_CANARY=1 refuses without spending tokens
  await assert.rejects(
    runDriftCli(["--binary", okBin, "--live"], { out: () => {}, env: {} }),
    /AGY_BRIDGE_LIVE_CANARY=1/,
  )
})
test("canary RPC helpers fail closed on errors, unconfirmed model selection, and unauthorized tool permission requests", async () => {
  // 1. assertAcpRpcOk fails on JSON-RPC errors and empty replies
  assert.throws(() => assertAcpRpcOk(null, "resume"), /empty ACP response/)
  assert.throws(
    () => assertAcpRpcOk({ msg: { error: { code: -32603, message: "boom" } } }, "resume"),
    /ACP error.*"boom"/,
  )
  assert.equal(assertAcpRpcOk({ msg: { result: { ok: true } }, text: "hi" }, "ok").text, "hi")

  // 2. assertModelSelected fails on RPC error
  await assert.rejects(
    assertModelSelected(async () => ({ msg: { error: { code: -32602, message: "bad model" } } }), "s1", "claude-sonnet-5-5"),
    /bad model/,
  )

  // 3. assertModelSelected fails when server silently leaves a different model active
  await assert.rejects(
    assertModelSelected(
      async () => ({
        msg: { result: { configOptions: [{ id: "model", currentValue: "gemini-4-neon" }] } },
      }),
      "s1",
      "claude-sonnet-5-5",
    ),
    /model selection not confirmed: expected "claude-sonnet-5-5", got "gemini-4-neon"/,
  )

  // 4. assertModelSelected fails when thought_level does not confirm
  await assert.rejects(
    assertModelSelected(
      async (_m, params) => ({
        msg: {
          result: {
            configOptions: params.configId === "model"
              ? [{ id: "model", currentValue: "claude-sonnet-5-5" }]
              : [{ id: "thought_level", currentValue: "high" }],
          },
        },
      }),
      "s1",
      "claude-sonnet-5-5",
      "low",
    ),
    /thought_level selection not confirmed: expected "low", got "high"/,
  )

  // 5. assertModelSelected succeeds when confirmed via configOptions or update cache
  const okSel = await assertModelSelected(
    async (_m, params) => ({
      msg: {
        result: {
          configOptions: params.configId === "model"
            ? [{ id: "model", currentValue: "claude-sonnet-5-5" }]
            : [{ id: "thought_level", currentValue: "low" }],
        },
      },
    }),
    "s1",
    "claude-sonnet-5-5",
    "low",
  )
  assert.deepEqual(okSel, { confirmedModel: "claude-sonnet-5-5", confirmedEffort: "low" })

  // 6. Permission allowlist strictly permits canary_echo and denies arbitrary tools
  assert.equal(isAllowedCanaryPermissionTool({ name: "canary_echo" }), true)
  assert.equal(isAllowedCanaryPermissionTool({ name: "mcp_ide-tools_canary_echo" }), true)
  assert.equal(isAllowedCanaryPermissionTool({ title: "mcp(ide-tools/canary_echo)" }), true)
  assert.equal(isAllowedCanaryPermissionTool({ name: "run_command" }), false)
  assert.equal(isAllowedCanaryPermissionTool({ title: 'mcp "ide-tools/read_file"' }), false)
  assert.equal(isAllowedCanaryPermissionTool({}), false)
})

test("SIGTERM during delayed private usage probe aborts cleanly without starting ACP and removes temp dir after child exit", { skip: !hasSqliteWriter() || process.platform === "win32" }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-drift-sigterm-"))
  const homeDir = path.join(root, "home")
  const tmpRoot = path.join(root, "tmp")
  fs.mkdirSync(path.join(homeDir, ".gemini"), { recursive: true, mode: 0o700 })
  fs.mkdirSync(tmpRoot, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(homeDir, ".gemini", "jetski-standalone-oauth-token"), '{"access_token":"dummy"}\n', { mode: 0o600 })
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

  const usageStartedFile = path.join(root, "usage-started.txt")
  const usagePidFile = path.join(root, "usage-pid.txt")
  const acpStartedFile = path.join(root, "acp-started.txt")
  const protoUrl = new URL("./protobuf.mjs", import.meta.url).href
  const synthUrl = new URL("./session-synth.mjs", import.meta.url).href
  const mockScript = path.join(root, "mock-sigterm-agy.mjs")
  fs.writeFileSync(mockScript, `
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { encodeTrajectoryMetadataBlob } from ${JSON.stringify(protoUrl)};
import { loadSqliteAdapter } from ${JSON.stringify(synthUrl)};

const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("1.5.25"); process.exit(0); }
if (args.includes("usage")) {
  fs.writeFileSync(${JSON.stringify(usagePidFile)}, String(process.pid));
  fs.writeFileSync(${JSON.stringify(usageStartedFile)}, "started");
  setTimeout(() => process.exit(0), 15_000);
} else if (args.includes("acp")) {
  if (args.includes("--ide-mcp-port")) {
    fs.writeFileSync(${JSON.stringify(acpStartedFile)}, "acp-started");
  }
  const getArg = name => {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === name && args[i + 1]) return args[i + 1];
      if (args[i].startsWith(name + "=")) return args[i].slice(name.length + 1);
    }
    return null;
  };
  const convDir = path.join(getArg("--gemini-dir") || path.join(process.env.HOME, ".gemini"), getArg("--app-data-dir") || "antigravity-cli", "conversations");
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
      const send = result => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
      if (msg.method === "initialize") {
        send({ protocolVersion: 1, agentInfo: { version: "1.5.25" }, agentCapabilities: { sessionCapabilities: { resume: true } } });
      } else if (msg.method === "session/new") {
        const sid = randomUUID();
        fs.mkdirSync(convDir, { recursive: true });
        const db = loadSqliteAdapter().openWriter(path.join(convDir, sid + ".db"));
        db.exec(\`
          PRAGMA journal_mode = WAL;
          PRAGMA user_version = 1;
          CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text, trajectory_type integer, source integer);
          CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, has_subtrajectory numeric NOT NULL DEFAULT false, metadata blob, error_details blob, permissions blob, task_details blob, render_info blob, step_payload blob, step_format integer NOT NULL DEFAULT 0);
          CREATE INDEX idx_steps_status ON steps(status);
          CREATE INDEX idx_steps_step_type ON steps(step_type);
          CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0);
          CREATE TABLE executor_metadata (idx integer PRIMARY KEY, data blob);
          CREATE TABLE parent_references (idx integer PRIMARY KEY, data blob);
          CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main" PRIMARY KEY, data blob);
          CREATE TABLE battle_mode_infos (idx integer PRIMARY KEY, data blob);
        \`);
        db.run("INSERT INTO trajectory_meta VALUES (?, ?, 4, 17)", randomUUID(), sid);
        const blob = encodeTrajectoryMetadataBlob({
          workspaceDir: msg.params.cwd,
          agentMdPath: path.join(msg.params.cwd, ".agents", "agents", "magpie-bridge", "agent.md"),
          initStateId: randomUUID(),
          rootConversationId: randomUUID(),
          createdAtSec: Math.floor(Date.now() / 1000),
        });
        db.run("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)", blob);
        db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        db.close();
        send({ sessionId: sid });
      }
    }
  });
}
`)
  const mockBin = path.join(root, "mock-agy")
  fs.writeFileSync(mockBin, `#!/bin/sh\nexec '${process.execPath}' '${mockScript}' "$@"\n`, { mode: 0o755 })

  const cliScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "scripts", "check-agy-drift.mjs")
  const child = spawn(process.execPath, [cliScript, "--live", "--binary", mockBin], {
    env: {
      PATH: process.env.PATH || "/usr/bin:/bin",
      HOME: homeDir,
      TMPDIR: tmpRoot,
      AGY_BRIDGE_LIVE_CANARY: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  const exitPromise = new Promise(resolve => child.once("close", (code, sig) => resolve({ code, sig })))

  // Wait until the delayed private usage subprocess is live, then deliver SIGTERM to the canary CLI
  const waitDeadline = Date.now() + 10_000
  while (Date.now() < waitDeadline && !fs.existsSync(usageStartedFile)) {
    await new Promise(r => setTimeout(r, 20))
  }
  assert.equal(fs.existsSync(usageStartedFile), true, "delayed usage probe should have started")
  child.kill("SIGTERM")

  const { code, sig } = await exitPromise
  assert.equal(sig, null)
  assert.equal(code, 143, "SIGTERM must exit cleanly with status 143 after owner teardown")
  assert.equal(fs.existsSync(acpStartedFile), false, "cancelling during usage must never start the ACP harness")

  // Verify the usage child has exited and the canary temp directory was removed
  const usagePid = Number(fs.readFileSync(usagePidFile, "utf8").trim())
  let alive = true
  try { process.kill(usagePid, 0) } catch { alive = false }
  assert.equal(alive, false, "usage subprocess must be confirmed dead before canary finishes teardown")
  const leftover = fs.readdirSync(tmpRoot).filter(f => f.startsWith("agy-drift-canary-"))
  assert.deepEqual(leftover, [], "canary temp directory must be cleaned after child exit")
})

test("canary abort awaits confirmed usage child exit before removing usage workspace or credential tree", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-drift-exit-barrier-"))
  const homeDir = path.join(root, "home")
  const tmpRoot = path.join(root, "tmp")
  fs.mkdirSync(path.join(homeDir, ".gemini"), { recursive: true, mode: 0o700 })
  fs.mkdirSync(tmpRoot, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(homeDir, ".gemini", "jetski-standalone-oauth-token"), '{"access_token":"dummy"}\n', { mode: 0o600 })
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

  let heldChild = null
  let heldCwd = null
  let killed = false
  let usageSpawnedResolve
  const usageSpawned = new Promise(resolve => { usageSpawnedResolve = resolve })

  const fakeSpawn = (file, args, options) => {
    const child = new EventEmitter()
    child.pid = 2_147_483_640
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => { killed = true; return true }
    if (/taskkill\.exe$/i.test(file)) {
      killed = true
      queueMicrotask(() => { child.emit("close", 0, null) })
      return child
    }
    if (args.includes("--version")) {
      queueMicrotask(() => {
        child.stdout.end("1.5.25\n")
        child.stderr.end()
        child.emit("exit", 0, null)
        child.emit("close", 0, null)
      })
      return child
    }
    if (args.includes("usage")) {
      heldChild = child
      heldCwd = options.cwd
      usageSpawnedResolve()
      return child
    }
    throw new Error(`unexpected spawn during usage barrier test: ${file} ${args.join(" ")}`)
  }

  const controller = new AbortController()
  let settled = false
  const canaryPromise = runLiveCanary("/nonexistent/mock-agy", {
    env: {
      PATH: "",
      HOME: homeDir,
      USERPROFILE: homeDir,
      TMPDIR: tmpRoot,
      AGY_BRIDGE_LIVE_CANARY: "1",
    },
    signal: controller.signal,
    usageSpawn: fakeSpawn,
  }).finally(() => { settled = true })

  await usageSpawned
  const canaryDirs = fs.readdirSync(tmpRoot).filter(f => f.startsWith("agy-drift-canary-"))
  assert.equal(canaryDirs.length, 1, "canary credential tree should exist while usage child runs")
  const canaryDir = path.join(tmpRoot, canaryDirs[0])
  assert.equal(fs.existsSync(heldCwd), true, "usage workspace should exist while usage child runs")

  const cancelErr = new Error("canary interrupted by SIGTERM")
  cancelErr.aborted = true
  cancelErr.signal = "SIGTERM"
  cancelErr.exitCode = 143
  controller.abort(cancelErr)

  // Hold back child exit event after kill: neither usage workspace nor canary credential dir may be removed yet.
  await new Promise(r => setTimeout(r, 80))
  assert.equal(killed, true, "abort must send kill to the usage child")
  assert.equal(settled, false, "runLiveCanary must wait for confirmed usage child exit before settling")
  assert.equal(fs.existsSync(heldCwd), true, "usage workspace must remain intact until child exit is observed")
  assert.equal(fs.existsSync(canaryDir), true, "canary credential tree must remain intact until child exit is observed")

  // Release the child exit event and verify cleanup now completes cleanly.
  heldChild.emit("exit", null, "SIGKILL")
  heldChild.emit("close", null, "SIGKILL")
  await assert.rejects(canaryPromise, err => err?.exitCode === 143)
  assert.equal(fs.existsSync(heldCwd), false, "usage workspace must be removed after child exit")
  assert.equal(fs.existsSync(canaryDir), false, "canary credential tree must be removed after child exit")
})
