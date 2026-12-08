// Context window declaration and official AGY_CLI_AUTO_COMPACT_OVERRIDE parsing.
// Removing the bridge-local 512K ceiling leaves real upstream model windows and
// explicit overrides as upper bounds; gpt-oss-120b keeps its 131,072-token cap.
export const CONTEXT_LIMITS = Object.freeze({ default: 1_048_576, max: 1_048_576, gptOss: 131_072 })

export function declaredContextWindow({ model = "", requested, physical } = {}) {
  const ceiling = CONTEXT_LIMITS.default
  const override = Number(requested)
  const configured = Number.isSafeInteger(override) && override > 0 && override <= CONTEXT_LIMITS.max
    ? override : ceiling
  const modelLimit = Number.isSafeInteger(physical) && physical > 0 ? physical : ceiling
  const window = Math.min(configured, modelLimit, ceiling)
  return /^gpt-oss-120b(?:-|$)/i.test(model) ? Math.min(window, CONTEXT_LIMITS.gptOss) : window
}

// Parse documented agy 1.5.15+ AGY_CLI_AUTO_COMPACT_OVERRIDE syntax:
//   - positive integer token count: "700000"
//   - K / M shorthand (case-insensitive): "800K", "0.5M" (floored, never rounded up)
//   - percentage of modelWindow: "80%" (0 < pct <= 100, floored)
// Always clamped to [1, modelWindow]. Unrecognized values defer to agy rather than
// inventing a conflicting 100% override or synthetic Turn-1 admission guarantee.
export function resolveAutoCompactThreshold({ envValue, modelWindow } = {}) {
  const limit = Number.isSafeInteger(modelWindow) && modelWindow > 0 ? modelWindow : CONTEXT_LIMITS.default
  if (envValue === undefined || envValue === null) {
    return { resolvedThreshold: limit, overrideSource: "model_window", deferToAgy: false, rawValue: null }
  }
  const raw = String(envValue).trim()
  if (!raw) {
    return { resolvedThreshold: limit, overrideSource: "model_window", deferToAgy: false, rawValue: null }
  }

  let parsed = null
  const pctMatch = /^([0-9]+(?:\.[0-9]+)?)%$/.exec(raw)
  if (pctMatch) {
    const pct = Number(pctMatch[1])
    if (Number.isFinite(pct) && pct > 0 && pct <= 100) {
      const tokens = Math.floor((limit * pct) / 100)
      if (tokens >= 1) parsed = tokens
    }
  } else {
    const unitMatch = /^([0-9]+(?:\.[0-9]+)?)([kKmM])$/.exec(raw)
    if (unitMatch) {
      const num = Number(unitMatch[1])
      const mult = unitMatch[2].toLowerCase() === "k" ? 1_000 : 1_000_000
      if (Number.isFinite(num) && num > 0) {
        const tokens = Math.floor(num * mult)
        if (Number.isSafeInteger(tokens) && tokens >= 1) parsed = tokens
      }
    } else if (/^[0-9]+$/.test(raw)) {
      const tokens = Number(raw)
      if (Number.isSafeInteger(tokens) && tokens >= 1) parsed = tokens
    }
  }

  if (parsed === null) {
    return { resolvedThreshold: null, overrideSource: "invalid", deferToAgy: true, rawValue: raw }
  }
  return {
    resolvedThreshold: Math.min(limit, parsed),
    overrideSource: "env",
    deferToAgy: false,
    rawValue: raw,
  }
}
