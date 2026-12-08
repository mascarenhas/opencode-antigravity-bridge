import assert from "node:assert/strict"
import test from "node:test"
import { CONTEXT_LIMITS, declaredContextWindow, resolveAutoCompactThreshold } from "./context-policy.mjs"

test("declaredContextWindow removes the 512K bridge ceiling while honoring upper bounds", () => {
  assert.equal(CONTEXT_LIMITS.default, 1_048_576)
  assert.equal(CONTEXT_LIMITS.max, 1_048_576)
  assert.equal(CONTEXT_LIMITS.gptOss, 131_072)

  // Default full managed/physical ceiling when no smaller bound applies
  assert.equal(declaredContextWindow({ model: "gemini-4-neon" }), 1_048_576)
  assert.equal(declaredContextWindow({ model: "gemini-4-neon", physical: 1_048_576 }), 1_048_576)

  // Physical upstream window is an upper bound (never exceeded)
  assert.equal(declaredContextWindow({ model: "claude-sonnet-5-5", physical: 1_000_000 }), 1_000_000)
  assert.equal(declaredContextWindow({ model: "claude-opus-4-6-thinking", physical: 250_000 }), 250_000)
  assert.equal(declaredContextWindow({ model: "gemini-3.1-flash-image", physical: 65_536 }), 65_536)

  // Requested AGY_BRIDGE_CONTEXT_WINDOW is an upper bound; invalid overrides are ignored
  assert.equal(declaredContextWindow({ model: "gemini-4-neon", requested: "900000" }), 900_000)
  assert.equal(declaredContextWindow({ model: "claude-opus-4-6-thinking", physical: 250_000, requested: "900000" }), 250_000)
  assert.equal(declaredContextWindow({ model: "claude-opus-4-6-thinking", physical: 250_000, requested: "200000" }), 200_000)
  for (const invalid of ["0", "-1", "bad", "512000.5", "1048577", "Infinity", ""]) {
    assert.equal(declaredContextWindow({ model: "gemini-4-neon", requested: invalid }), 1_048_576, `invalid=${invalid}`)
  }

  // gpt-oss-120b retains its 131,072 cap regardless of overrides or larger physical hints
  assert.equal(declaredContextWindow({ model: "gpt-oss-120b-medium" }), 131_072)
  assert.equal(declaredContextWindow({ model: "gpt-oss-120b-medium", physical: 1_048_576, requested: "900000" }), 131_072)
  assert.equal(declaredContextWindow({ model: "gpt-oss-120b-medium", requested: "64000" }), 64_000)
})

test("resolveAutoCompactThreshold parses documented agy 1.5.15+ syntax faithfully and defers on invalid input", () => {
  // Unset or empty defaults cleanly to modelWindow
  assert.deepEqual(resolveAutoCompactThreshold({ envValue: undefined, modelWindow: 1_000_000 }), {
    resolvedThreshold: 1_000_000,
    overrideSource: "model_window",
    deferToAgy: false,
    rawValue: null,
  })
  assert.deepEqual(resolveAutoCompactThreshold({ envValue: "   ", modelWindow: 250_000 }), {
    resolvedThreshold: 250_000,
    overrideSource: "model_window",
    deferToAgy: false,
    rawValue: null,
  })

  // Plain integers, K/M shorthand (floored, never rounded up), and percentages
  assert.deepEqual(resolveAutoCompactThreshold({ envValue: "700000", modelWindow: 1_048_576 }), {
    resolvedThreshold: 700_000,
    overrideSource: "env",
    deferToAgy: false,
    rawValue: "700000",
  })
  assert.deepEqual(resolveAutoCompactThreshold({ envValue: "800K", modelWindow: 1_048_576 }), {
    resolvedThreshold: 800_000,
    overrideSource: "env",
    deferToAgy: false,
    rawValue: "800K",
  })
  assert.deepEqual(resolveAutoCompactThreshold({ envValue: "0.5m", modelWindow: 1_048_576 }), {
    resolvedThreshold: 500_000,
    overrideSource: "env",
    deferToAgy: false,
    rawValue: "0.5m",
  })
  assert.deepEqual(resolveAutoCompactThreshold({ envValue: "700.9999K", modelWindow: 1_048_576 }), {
    resolvedThreshold: 700_999,
    overrideSource: "env",
    deferToAgy: false,
    rawValue: "700.9999K",
  })
  assert.deepEqual(resolveAutoCompactThreshold({ envValue: "80%", modelWindow: 1_000_000 }), {
    resolvedThreshold: 800_000,
    overrideSource: "env",
    deferToAgy: false,
    rawValue: "80%",
  })
  assert.deepEqual(resolveAutoCompactThreshold({ envValue: "33.3%", modelWindow: 1_000 }), {
    resolvedThreshold: 333,
    overrideSource: "env",
    deferToAgy: false,
    rawValue: "33.3%",
  })

  // Clamped above modelWindow (never exceeds modelWindow)
  assert.deepEqual(resolveAutoCompactThreshold({ envValue: "900K", modelWindow: 250_000 }), {
    resolvedThreshold: 250_000,
    overrideSource: "env",
    deferToAgy: false,
    rawValue: "900K",
  })
  assert.deepEqual(resolveAutoCompactThreshold({ envValue: "2M", modelWindow: 1_048_576 }), {
    resolvedThreshold: 1_048_576,
    overrideSource: "env",
    deferToAgy: false,
    rawValue: "2M",
  })

  // Unrecognized / invalid values defer to agy without inventing a 100% threshold
  for (const invalid of ["0", "-500", "0K", "0%", "101%", "800KB", "abc", "NaN", "Infinity", "1e6", "0.00001%"]) {
    const res = resolveAutoCompactThreshold({ envValue: invalid, modelWindow: 1_048_576 })
    assert.equal(res.resolvedThreshold, null, `expected null for ${invalid}`)
    assert.equal(res.deferToAgy, true, `expected deferToAgy for ${invalid}`)
    assert.equal(res.overrideSource, "invalid", `expected invalid source for ${invalid}`)
    assert.equal(res.rawValue, invalid)
  }
})
