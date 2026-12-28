# `agy` Upgrade Drift Runbook

This bridge uses **unmodified** official `agy` binaries (`v0.10.0+`). Binary patching (`context-unlock` / `agy-patch.py`) has been removed completely.

Instead, the bridge synthesizes ordinary `agy` SQLite/protobuf session databases and opens them through `agy acp`'s supported `session/resume` RPC. Because on-disk SQLite schemas and nested protobuf encodings are internal to `agy`, production session synthesis is gated by a **two-part fail-closed runtime guard**:

1. **Explicit validated version allowlist** (`VALIDATED_SYNTHESIS_VERSIONS` in `protobuf.mjs`, currently `["1.5.25", "1.5.28", "1.6.1", "1.6.4"]`). Exact `major.minor.patch` match only — prereleases such as `1.5.25-beta`, `1.5.28-beta`, `1.6.1-beta`, or `1.6.4-beta` are never admitted automatically.
2. **Sterile `session/new` schema probe** (`verifyAgyRuntimeSchema()` in `session-synth.mjs`), cached per binary identity `(realpath, size, mtimeMs, agentVersion)`, verifying `PRAGMA user_version = 1`, all 7 SQLite tables/columns, 2 indexes, `trajectory_meta (4, 17)`, outer `trajectory_metadata_blob` wire tags, and ACP `sessionCapabilities.resume`.

> **Important:** An empty-DB `session/new` probe verifies SQLite DDL, outer metadata tags, and ACP capabilities **only**. It cannot by itself prove that nested `Step`, `Media`, `CortexErrorDetails`, `ChatToolCall`, or `CheckpointConfig` encodings are unchanged across a new `agy` release. That is why unknown versions fail closed with **zero synthetic DB writes** until promoted through all three steps below.

---

## Upgrade & Version-Promotion Checklist

Every command below spawns `agy` via `spawnAgy` with `AGY_CLI_DISABLE_AUTO_UPDATE="true"` (exact lowercase `"true"`) inside isolated temporary directories.

### Step 1 — Zero-Token Runtime Schema Probe (Offline / Zero Quota)

```bash
node scripts/check-agy-drift.mjs --binary /path/to/agy
```

Verifies against a sterile `session/new` DB created by the candidate `agy` binary:
- ACP `initialize` reports `agentInfo.version` and `sessionCapabilities.resume`.
- `PRAGMA user_version === 1`.
- Exact 7 tables (`trajectory_meta`, `steps`, `gen_metadata` including `size`, `executor_metadata` with `idx`, `parent_references`, `trajectory_metadata_blob`, `battle_mode_infos`) and 2 indexes (`idx_steps_status`, `idx_steps_step_type`).
- `trajectory_meta` row `(trajectory_type = 4, source = 17)`.
- `trajectory_metadata_blob` (`id = 'main'`) outer wire tags (`1, 2, 3, 4, 6, 7, 10, 25`) and nested `agent_script`/`static_config` presence.

Pass `--strict-version` to also assert that the version is already listed in `VALIDATED_SYNTHESIS_VERSIONS`.

### Step 2 — Read-Only Embedded Protobuf Descriptor Check (Offline / Zero Quota)

```bash
node scripts/check-agy-drift.mjs --static --binary /path/to/agy
```

Parses the unmodified binary's embedded `FileDescriptorProto` definitions (zero disassembly, zero patching) against `PROTO_DESCRIPTOR_CONTRACT` in `protobuf.mjs`:
- `third_party/gemini_coder/proto/trajectory.proto`: `Step` fields (`1, 4, 5, 19, 20, 30, 31, 47, 114, 140`).
- `third_party/jetski/codeium_common_pb/codeium_common.proto`: `ChatToolCall` (`1, 2, 3`), `TextOrScopeItem` (`1`), `Media` (`1, 2`).
- `third_party/jetski/cortex_pb/cortex.proto`: `CortexTrajectoryMetadata`, `CortexStepMetadata`, `CortexErrorDetails` (`2, 3`), `CascadeConfig` (`2`), `CheckpointConfig` (`5, 6`), `CortexStepUserInput` (`2, 3, 9`), `CortexStepPlannerResponse` (`1, 7`), `CortexStepGeneric` (`1, 2`), `GenericStepResult` (`1, 4`), `AgentScriptItem`, `AgentConfig`, `DeclarativeComponentConfig`, `CustomizationConfig`, and enum `CortexStepStatus` (`3 = DONE`, `7 = ERROR`).

If any tag number or field name shifts, update `protobuf.mjs` (and tests) before proceeding.

### Step 3 — Opt-In Isolated Live Canary (Spends Model Tokens)

```bash
AGY_BRIDGE_LIVE_CANARY=1 node scripts/check-agy-drift.mjs --live --large-context --context-tokens 320000 --binary /path/to/agy
```

Runs inside a private `0o700` temporary directory (`HOME`, `XDG_*`, `--gemini-dir`, `--app-data-dir antigravity-cli`, terminating and draining all children before cleanup in `finally` and on `SIGINT`/`SIGTERM`) and verifies:
1. **`agy --gemini_dir=<dir> usage --json`** succeeds and parses cleanly via `fetchUsage` (`usage.mjs` on `agy >= 1.5.22`) inside the isolated sterile account/home environment (or explicitly reports `skipped: true` if the host auth mechanism cannot be privately seeded, e.g. Keychain-only).
2. **SQLite adapter parity:** validates the active runtime (`node:sqlite` or `bun:sqlite`) and runs a `bun:sqlite` prepared-statement write/read parity check when `bun` is in `PATH`.
3. **Both `gemini-4-neon` and `claude-sonnet-5-5`** (positively confirming active model selection via `session/set_config_option` `configOptions` `currentValue`, failing closed on any RPC error, scoping permission approval strictly to `canary_echo`, and reporting skipped if absent on the account):
   - Standalone 0-step DB → `session/resume` with `_meta.antigravity.systemPrompt.append`.
   - Multi-turn DB with interleaved `text / unpredictable-color PNG / text` in `USER_INPUT.media`, parallel unsigned `PLANNER_RESPONSE.tool_calls` + `GENERIC` tool results (one `is_error: true` via `status = 7 + Step.field 31`, one returning an unpredictable solid-color PNG in `GenericStepResult.media`), plus a real live MCP tool call (`canary_echo`) on the resumed session.
   - `>192 KB` (`280 KB`) user turn chunked across 2 consecutive `USER_INPUT` steps with HEAD/MID/TAIL recall.
4. **`--large-context` (default `320000` tokens, zero fabricated `gen_metadata`):**
   - Synthesizes dense multi-turn history with `CheckpointConfig { enabled: true, max_token_limit }` and **0 rows** in `gen_metadata`.
   - Verifies Turn 1 & Turn 2 HEAD/MID/TAIL recall, **`checkpoints === 0`**, and **`gen_metadata` row count === 2** (live turns only). `cachedReadTokens` is logged as informational only and is not a pass/fail gate.
5. **`AGY_CLI_AUTO_COMPACT_OVERRIDE` native `session/new` reporting:** reported honestly as `status: "not_measured"` because an empty `session/new` DB does not reveal the effective native auto-compaction threshold without running a separate `>256K` native session; synthetic `CheckpointConfig` elevation is verified by `--large-context` above.
### Step 4 — Promote the Version

Only after **Steps 1, 2, and 3 all pass**:
1. Add the exact `major.minor.patch` string (e.g. `"1.5.26"`) to `VALIDATED_SYNTHESIS_VERSIONS` in `protobuf.mjs`.
2. Add or update unit tests in `test-session-synth.mjs` and `test-agy-drift.mjs`.
3. Run `npm test` on Node 24 (`node:sqlite`) and verify `bun:sqlite` parity.

---

## Honest Upstream Bounds & Rollback Triage

| Symptom / Error Code | Cause | Operator Action |
|---|---|---|
| `synthetic_schema_incompatible` (HTTP `400`) | Unvalidated `agy` version (e.g. after auto-update) or SQLite schema drift, and conversation exceeds `agy`'s `180 KB` single-prompt limit. | Run Steps 1–3 above, or set `AGY_BRIDGE_SYNTHETIC_SESSION=0` and compact client-side to `<= 180 KB`. |
| `synthetic_publish_unsupported` (HTTP `400`) | Filesystem does not support atomic no-clobber hardlink (`linkSync`) publication and turn exceeds `180 KB`. | Use a local POSIX/NTFS account directory or compact client-side to `<= 180 KB`. |
| `context_length_exceeded` (HTTP `400`) | Turn-1 synthetic history exceeded the enforced `0.80 × resolvedCompactThreshold × 3` text guard (`2.40 MiB` at `1,048,576` tokens, below `agy`'s `~0.85×` / `~2.55 MiB` unmeasured-step cutoff when `gen_metadata` is empty). | Compact client-side below `2.40 MiB` (Turn 2+ uses authentic server-measured `gen_metadata` up to the full threshold). |
| `synthetic_tool_result_too_large` (HTTP `400`) | A single historical `tool_result` exceeds `44,000` UTF-8 bytes (`agy` clamps individual `GENERIC` tool steps at `49,152` bytes). Tool results are never promoted to `USER_INPUT`. | Compact client-side, or opt into lossy truncation strictly inside the native tool role via `AGY_BRIDGE_TRUNCATE_HISTORICAL_TOOL_RESULTS=1`. |
| `synthetic_media_too_large` (HTTP `400`) | Image exceeds `10 MiB` decoded, aggregate media exceeds `32 MiB`, or session exceeds `64` images. | Remove or resize large historical images before retrying. |
| `unsupported_synthetic_tool_history` (HTTP `400`) | Unverified model family (e.g. `gpt-oss-120b`) with tool history, server-only tool blocks (`server_tool_use`/`mcp_tool_use`), or unpaired tool calls/results. | Start a fresh session or compact tool history in the client. |
| `invalid_auto_compact_override` (HTTP `400`) | `AGY_CLI_AUTO_COMPACT_OVERRIDE` has unrecognized syntax; bridge defers to `agy` and skips synthetic elevation rather than inventing a threshold. | Set a valid value (`700000`, `800K`, `0.5M`, `80%`) or unset `AGY_CLI_AUTO_COMPACT_OVERRIDE`. |
| Emergency kill switch | Need to disable all synthetic DB writes immediately. | Set `AGY_BRIDGE_SYNTHETIC_SESSION=0` (falls back to ordinary `session/new` for turns `<= 180 KB`). |
