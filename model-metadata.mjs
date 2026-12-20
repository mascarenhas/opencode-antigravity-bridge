const EFFORT_SUFFIX_RE = /-(?:minimal|low|medium|high|xhigh|max)$/i

// Pure local reference specs for Antigravity CLI models.
// Zero direct Google API calls, zero OAuth token reads, and zero Keychain access
// outside agy itself.
export const KNOWN_MODEL_LIMITS = Object.freeze({
  "gemini-4-neon": { context: 1_048_576, output: 262_144, supportsImages: true },
  "gemini-pro-orchestrator-neon": { context: 1_048_576, output: 262_144, supportsImages: true },
  "gemini-4-carbon": { context: 1_048_576, output: 262_144, supportsImages: true },
  "gemini-4-argon": { context: 1_048_576, output: 65_536, supportsImages: true },
  "gemini-helium": { context: 1_048_576, output: 262_144, supportsImages: true },
  "gemini-4-helium": { context: 1_048_576, output: 262_144, supportsImages: true },
  "gemini-4-hydrogen": { context: 1_048_576, output: 262_144, supportsImages: true },
  "gemini-pro-orchestrator": { context: 1_048_576, output: 262_144, supportsImages: true },
  "gemini-pro-orchestrator-argon": { context: 1_048_576, output: 65_536, supportsImages: true },
  "gemini-flash-worker-agy": { context: 1_048_576, output: 262_144, supportsImages: true },
  "gemini-3.8-flash": { context: 1_048_576, output: 65_536, supportsImages: true },
  "gemini-3.8-flash-tiered": { context: 1_048_576, output: 65_536, supportsImages: true },
  "gemini-3-flash": { context: 1_048_576, output: 65_536, supportsImages: true },
  "gemini-3.1-flash-image": { context: 65_536, output: 65_536, supportsImages: true },
  "gemini-3.5-flash-lite": { context: 1_048_576, output: 65_535, supportsImages: true },
  "gemini-3.1-flash-lite": { context: 1_048_576, output: 65_535, supportsImages: true },
  "gemini-2.5-flash": { context: 1_048_576, output: 65_535, supportsImages: true },
  "gemini-2.5-flash-thinking": { context: 1_048_576, output: 65_535, supportsImages: true },
  "gemini-2.5-flash-lite": { context: 1_048_576, output: 65_535, supportsImages: true },
  "gemini-2.5-pro": { context: 1_048_576, output: 65_535, supportsImages: true },
  "claude-opus-5-5": { context: 1_000_000, output: 128_000, supportsImages: true },
  "claude-sonnet-5-5": { context: 1_000_000, output: 128_000, supportsImages: true },
  "claude-opus-4-6-thinking": { context: 250_000, output: 64_000, supportsImages: true },
  "claude-sonnet-4-6": { context: 250_000, output: 64_000, supportsImages: true },
  "gpt-oss-120b-medium": { context: 131_072, output: 32_768, supportsImages: false },
})

function stripEffortSuffix(id) {
  return String(id || "").replace(EFFORT_SUFFIX_RE, "")
}

function candidateLookupIds(id, variantIds = []) {
  const candidates = new Set()
  const add = value => {
    if (typeof value === "string" && value.trim()) candidates.add(value.trim())
  }
  add(id)
  const base = stripEffortSuffix(id)
  add(base)
  for (const variantId of variantIds) {
    add(variantId)
    add(stripEffortSuffix(variantId))
  }
  if (base === "gemini-3.8-flash") add("gemini-3.8-flash-tiered")
  if (base === "gemini-3.8-flash-tiered") add("gemini-3.8-flash")
  return [...candidates]
}

export function resolveModelMetadata(id, variantIds = []) {
  const candidates = candidateLookupIds(id, variantIds)
  const matched = []
  for (const candidate of candidates) {
    const known = KNOWN_MODEL_LIMITS[candidate]
    if (known) matched.push(known)
  }
  if (!matched.length) return null
  const contexts = matched.map(item => item.context).filter(value => Number.isSafeInteger(value) && value > 0)
  const outputs = matched.map(item => item.output).filter(value => Number.isSafeInteger(value) && value > 0)
  const imageFlags = matched.map(item => item.supportsImages).filter(value => typeof value === "boolean")
  const context = contexts.length ? Math.min(...contexts) : undefined
  const output = outputs.length ? Math.min(...outputs) : undefined
  const supportsImages = imageFlags.length ? imageFlags.every(Boolean) : undefined
  if (!context && !output && typeof supportsImages !== "boolean") return null
  return {
    ...(context ? { context } : {}),
    ...(output ? { output } : {}),
    ...(typeof supportsImages === "boolean" ? { supportsImages } : {}),
  }
}

export function isReasoningModel(id, variants) {
  return Boolean(variants?.length || /thinking|gemini|pro-agent/i.test(String(id || "")))
}
