import assert from "node:assert/strict"
import test from "node:test"
import { KNOWN_MODEL_LIMITS, isReasoningModel, resolveModelMetadata } from "./model-metadata.mjs"

test("KNOWN_MODEL_LIMITS includes verified Gemini 4 Neon and orchestrator entries", () => {
  assert.deepEqual(KNOWN_MODEL_LIMITS["gemini-4-neon"], {
    context: 1_048_576,
    output: 262_144,
    supportsImages: true,
  })
  assert.deepEqual(KNOWN_MODEL_LIMITS["gemini-pro-orchestrator-neon"], {
    context: 1_048_576,
    output: 262_144,
    supportsImages: true,
  })
  assert.deepEqual(KNOWN_MODEL_LIMITS["gemini-helium"], {
    context: 1_048_576,
    output: 262_144,
    supportsImages: true,
  })
  assert.deepEqual(KNOWN_MODEL_LIMITS["gemini-4-helium"], {
    context: 1_048_576,
    output: 262_144,
    supportsImages: true,
  })
})

test("resolveModelMetadata resolves models purely locally with zero network or OAuth reads", () => {
  const realFetch = globalThis.fetch
  let fetchCalled = false
  globalThis.fetch = async () => {
    fetchCalled = true
    throw new Error("model-metadata must never call fetch()")
  }
  try {
    assert.deepEqual(resolveModelMetadata("gemini-4-neon-high"), {
      context: 1_048_576,
      output: 262_144,
      supportsImages: true,
    })
    assert.deepEqual(resolveModelMetadata("gemini-helium-xhigh"), {
      context: 1_048_576,
      output: 262_144,
      supportsImages: true,
    })
    assert.deepEqual(resolveModelMetadata("gemini-4-helium-high"), {
      context: 1_048_576,
      output: 262_144,
      supportsImages: true,
    })
    assert.deepEqual(resolveModelMetadata("gemini-pro-orchestrator-neon"), {
      context: 1_048_576,
      output: 262_144,
      supportsImages: true,
    })
    assert.deepEqual(resolveModelMetadata("claude-sonnet-5-5-xhigh"), {
      context: 1_000_000,
      output: 128_000,
      supportsImages: true,
    })
    assert.deepEqual(resolveModelMetadata("claude-opus-4-6-thinking"), {
      context: 250_000,
      output: 64_000,
      supportsImages: true,
    })
    assert.deepEqual(resolveModelMetadata("gpt-oss-120b-medium"), {
      context: 131_072,
      output: 32_768,
      supportsImages: false,
    })
    assert.deepEqual(resolveModelMetadata("gemini-3.8-flash", ["gemini-3.8-flash-low", "gemini-3.8-flash-high"]), {
      context: 1_048_576,
      output: 65_536,
      supportsImages: true,
    })
    assert.equal(resolveModelMetadata("unknown-model-id"), null)
    assert.equal(fetchCalled, false)
  } finally {
    globalThis.fetch = realFetch
  }
})

test("isReasoningModel identifies reasoning models and multi-variant groups", () => {
  assert.equal(isReasoningModel("gemini-4-neon", undefined), true)
  assert.equal(isReasoningModel("gemini-helium", undefined), true)
  assert.equal(isReasoningModel("gemini-pro-orchestrator-neon", undefined), true)
  assert.equal(isReasoningModel("claude-opus-4-6-thinking", undefined), true)
  assert.equal(isReasoningModel("claude-sonnet-5-5", ["low", "high"]), true)
  assert.equal(isReasoningModel("gpt-oss-120b-medium", undefined), false)
})
