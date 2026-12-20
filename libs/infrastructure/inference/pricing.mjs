/**
 * Token usage and cost per model call, shared by the model-led loop (cost per
 * reply in the UI) and the evals (cost per sitting).
 *
 * Prices in USD per million tokens:
 * Anthropic's 5-minute ephemeral cache: cache writes cost 1.25x input, cache
 * reads 0.05x input. Sonnet: $2/MTok input ($0.10 cache read, $2.50 cache
 * write), $10/MTok output.
 * Fireworks serverless rates (docs.fireworks.ai/serverless/pricing, Dec 2026):
 *  - DeepSeek V4.1 Flash 1214 (standard)   $0.15 / $0.60
 *  - DeepSeek V4.1 Flash 1017 (Ultra-fast) $1.20 / $4.80  (router -ultrafast)
 *  - Kimi K3.1 Pro (standard)              $2.00 / $10.00
 *  - GLM 5.3 Flash (standard)              $0.15 / $0.50
 *  - GLM 5.3 (standard)                    $1.40 / $4.40
 *  - Kimi K3 (standard)                    $3.00 / $15.00
 * Fireworks responses report the actual cost in usage.cost; that is preferred
 * whenever it is present.
 */
export const PRICING = {
  'claude-sonnet-5-5': { input: 2.0, cacheWrite: 2.5, cacheRead: 0.1, output: 10.0 },
  'claude-opus-5-5': { input: 15.0, cacheWrite: 18.75, cacheRead: 0.75, output: 75.0 },
  'claude-haiku-5-5': { input: 1.0, cacheWrite: 1.25, cacheRead: 0.05, output: 5.0 },
  // Fireworks `auto` routes to whichever open-weight model serves the request and
  // reports the real cost in usage.cost; this entry is only a fallback estimate.
  auto: { input: 0.15, cacheWrite: 0.15, cacheRead: 0.15, output: 0.6 },
  'accounts/fireworks/models/deepseek-v4p1-flash-1214': { input: 0.15, cacheWrite: 0.15, cacheRead: 0.15, output: 0.6 },
  'accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast': { input: 1.2, cacheWrite: 1.2, cacheRead: 1.2, output: 4.8 },
  'accounts/fireworks/models/kimi-k3p1-pro': { input: 2.0, cacheWrite: 2.0, cacheRead: 2.0, output: 10.0 },
  'accounts/fireworks/models/glm-5p3-flash': { input: 0.15, cacheWrite: 0.15, cacheRead: 0.15, output: 0.5 },
  'accounts/fireworks/models/glm-5p3': { input: 1.4, cacheWrite: 1.4, cacheRead: 1.4, output: 4.4 },
  'accounts/fireworks/models/kimi-k3': { input: 3.0, cacheWrite: 3.0, cacheRead: 3.0, output: 15.0 },
}

export function priceFor(model) {
  const m = String(model || '')
  if (PRICING[m]) return PRICING[m]
  // Nexus `auto` responses report the actual serving model as a bare slug.
  if (PRICING_ALIAS(m)) return PRICING[PRICING_ALIAS(m)]
  return null
}

function PRICING_ALIAS(m) {
  if (PRICING[`accounts/fireworks/models/${m}`]) return `accounts/fireworks/models/${m}`
  if (PRICING[`accounts/fireworks/routers/${m}`]) return `accounts/fireworks/routers/${m}`
  return null
}

const zeroUsage = () => ({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0, costUsd: 0 })

/**
 * One response's four token numbers and cost. With caching on, input_tokens is
 * only the uncached part. Returns costUsd: null when no cost is reported and no
 * price is known (unless strict, which throws).
 */
export function usageCost(usage, model, { fallback = null, strict = false } = {}) {
  let input = 0
  let cacheWrite = 0
  let cacheRead = 0
  let output = 0
  if (usage && typeof usage === 'object') {
    input = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0) || 0
    cacheWrite = Number(usage.cache_creation_input_tokens || 0) || 0
    cacheRead = Number(usage.cache_read_input_tokens || 0) || 0
    output = Number(usage.output_tokens ?? usage.completion_tokens ?? 0) || 0
  } else if (fallback) {
    input = fallback.input
    output = fallback.output
  }
  // Fireworks reports the actual cost of the request (routers like `auto` pick
  // the serving model per request); prefer it when present.
  if (usage && typeof usage === 'object' && usage.cost !== undefined && usage.cost !== null && Number.isFinite(Number(usage.cost))) {
    return { input, cacheWrite, cacheRead, output, costUsd: Number(usage.cost) }
  }
  const p = priceFor(model) || (!model || model === 'claude-sonnet-5-5' ? PRICING['claude-sonnet-5-5'] : null)
  if (!p) {
    if (strict) throw new Error(`No pricing entry for eval model "${model}" — add it to PRICING in libs/infrastructure/inference/pricing.mjs`)
    return { input, cacheWrite, cacheRead, output, costUsd: null }
  }
  const costUsd = (input * p.input + cacheWrite * p.cacheWrite + cacheRead * p.cacheRead + output * p.output) / 1e6
  return { input, cacheWrite, cacheRead, output, costUsd }
}

/** Add two usage records (null cost stays null only when both are null). */
export function addUsage(a, b) {
  const x = a || zeroUsage()
  const y = b || zeroUsage()
  const costUsd = x.costUsd == null && y.costUsd == null ? null : (x.costUsd || 0) + (y.costUsd || 0)
  return {
    input: (x.input || 0) + (y.input || 0),
    cacheWrite: (x.cacheWrite || 0) + (y.cacheWrite || 0),
    cacheRead: (x.cacheRead || 0) + (y.cacheRead || 0),
    output: (x.output || 0) + (y.output || 0),
    costUsd,
  }
}

export { zeroUsage }
