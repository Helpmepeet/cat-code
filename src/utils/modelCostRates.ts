import {
  CLAUDE_3_5_HAIKU_CONFIG,
  CLAUDE_3_5_V2_SONNET_CONFIG,
  CLAUDE_3_7_SONNET_CONFIG,
  CLAUDE_FABLE_5_CONFIG,
  CLAUDE_FABLE_5_2_CONFIG,
  CLAUDE_HAIKU_4_5_CONFIG,
  CLAUDE_HAIKU_5_5_CONFIG,
  CLAUDE_OPUS_4_1_CONFIG,
  CLAUDE_OPUS_4_5_CONFIG,
  CLAUDE_OPUS_4_6_CONFIG,
  CLAUDE_OPUS_4_CONFIG,
  CLAUDE_OPUS_5_CONFIG,
  CLAUDE_OPUS_5_5_CONFIG,
  CLAUDE_OPUS_5_6_CONFIG,
  CLAUDE_SONNET_4_5_CONFIG,
  CLAUDE_SONNET_4_6_CONFIG,
  CLAUDE_SONNET_4_CONFIG,
  CLAUDE_SONNET_5_CONFIG,
  CLAUDE_SONNET_5_5_CONFIG,
  CLAUDE_SONNET_5_6_CONFIG,
  getCodexRelease,
  getExactClaudeRelease,
  GPT_6_1_TERRA_CONFIG,
  type ModelConfig,
} from './model/configs.js'

// @see https://platform.claude.com/docs/en/about-claude/pricing
export type ModelCosts = {
  inputTokens: number
  outputTokens: number
  promptCacheWriteTokens: number
  promptCacheReadTokens: number
  webSearchRequests: number
  /**
   * Rates that replace these for a request whose PROMPT (fresh input + cache
   * reads + cache writes) exceeds `promptTokens`. Output and cache rates tier
   * with the prompt, not separately.
   */
  longPrompt?: { promptTokens: number; rates: Omit<ModelCosts, 'longPrompt'> }
}

export const COST_TIER_3_15 = { inputTokens: 3, outputTokens: 15, promptCacheWriteTokens: 3.75, promptCacheReadTokens: 0.3, webSearchRequests: 0.01 } as const satisfies ModelCosts
export const COST_TIER_15_75 = { inputTokens: 15, outputTokens: 75, promptCacheWriteTokens: 18.75, promptCacheReadTokens: 1.5, webSearchRequests: 0.01 } as const satisfies ModelCosts
export const COST_TIER_5_25 = { inputTokens: 5, outputTokens: 25, promptCacheWriteTokens: 6.25, promptCacheReadTokens: 0.5, webSearchRequests: 0.01 } as const satisfies ModelCosts
export const COST_TIER_30_150 = { inputTokens: 30, outputTokens: 150, promptCacheWriteTokens: 37.5, promptCacheReadTokens: 3, webSearchRequests: 0.01 } as const satisfies ModelCosts
export const COST_HAIKU_35 = { inputTokens: 0.8, outputTokens: 4, promptCacheWriteTokens: 1, promptCacheReadTokens: 0.08, webSearchRequests: 0.01 } as const satisfies ModelCosts
export const COST_HAIKU_45 = { inputTokens: 1, outputTokens: 5, promptCacheWriteTokens: 1.25, promptCacheReadTokens: 0.1, webSearchRequests: 0.01 } as const satisfies ModelCosts
export const COST_HAIKU_55 = {
  inputTokens: 0.1,
  outputTokens: 0.5,
  promptCacheWriteTokens: 0.125,
  promptCacheReadTokens: 0.01,
  webSearchRequests: 0.01,
  longPrompt: {
    promptTokens: 100_000,
    rates: { inputTokens: 0.5, outputTokens: 2.5, promptCacheWriteTokens: 0.625, promptCacheReadTokens: 0.05, webSearchRequests: 0.01 },
  },
} as const satisfies ModelCosts
export const COST_FABLE_10_50 = { inputTokens: 10, outputTokens: 50, promptCacheWriteTokens: 12.5, promptCacheReadTokens: 1, webSearchRequests: 0.01 } as const satisfies ModelCosts
const COST_FABLE_52 = { inputTokens: 8, outputTokens: 40, promptCacheWriteTokens: 10, promptCacheReadTokens: 0.2, webSearchRequests: 0.01 } as const satisfies ModelCosts

export const COST_SONNET_55 = { inputTokens: 2, outputTokens: 10, promptCacheWriteTokens: 2.5, promptCacheReadTokens: 0.2, webSearchRequests: 0.01 } as const satisfies ModelCosts
export const COST_OPUS_55 = { inputTokens: 4, outputTokens: 20, promptCacheWriteTokens: 5, promptCacheReadTokens: 0.4, webSearchRequests: 0.01 } as const satisfies ModelCosts
const COST_SONNET_56 = { inputTokens: 2, outputTokens: 10, promptCacheWriteTokens: 2.5, promptCacheReadTokens: 0.1, webSearchRequests: 0.01 } as const satisfies ModelCosts
const COST_OPUS_56 = { inputTokens: 4, outputTokens: 20, promptCacheWriteTokens: 5, promptCacheReadTokens: 0.2, webSearchRequests: 0.01 } as const satisfies ModelCosts

// https://developers.openai.com/api/docs/models/gpt-6.1-terra
export const COST_GPT_61_TERRA = {
  inputTokens: 1,
  outputTokens: 5,
  promptCacheWriteTokens: 1.25,
  promptCacheReadTokens: 0.05,
  webSearchRequests: 0.01,
  longPrompt: {
    promptTokens: 272_000,
    rates: { inputTokens: 2, outputTokens: 7.5, promptCacheWriteTokens: 2.5, promptCacheReadTokens: 0.1, webSearchRequests: 0.01 },
  },
} as const satisfies ModelCosts

// @[MODEL LAUNCH]: Update this table for new priced models. Any rate or matching
// change used by retained history also requires a USAGE_PRICING_VERSION bump.
const STANDARD_CONFIG_COSTS = [
  [CLAUDE_3_5_HAIKU_CONFIG, COST_HAIKU_35],
  [CLAUDE_HAIKU_4_5_CONFIG, COST_HAIKU_45],
  [CLAUDE_HAIKU_5_5_CONFIG, COST_HAIKU_55],
  [CLAUDE_3_5_V2_SONNET_CONFIG, COST_TIER_3_15],
  [CLAUDE_3_7_SONNET_CONFIG, COST_TIER_3_15],
  [CLAUDE_SONNET_4_CONFIG, COST_TIER_3_15],
  [CLAUDE_SONNET_4_5_CONFIG, COST_TIER_3_15],
  [CLAUDE_SONNET_4_6_CONFIG, COST_TIER_3_15],
  [CLAUDE_OPUS_4_CONFIG, COST_TIER_15_75],
  [CLAUDE_OPUS_4_1_CONFIG, COST_TIER_15_75],
  [CLAUDE_OPUS_4_5_CONFIG, COST_TIER_5_25],
  [CLAUDE_OPUS_4_6_CONFIG, COST_TIER_5_25],
  [CLAUDE_SONNET_5_CONFIG, COST_TIER_3_15],
  [CLAUDE_OPUS_5_CONFIG, COST_TIER_5_25],
  [CLAUDE_SONNET_5_5_CONFIG, COST_SONNET_55],
  [CLAUDE_OPUS_5_5_CONFIG, COST_OPUS_55],
  [CLAUDE_SONNET_5_6_CONFIG, COST_SONNET_56],
  [CLAUDE_OPUS_5_6_CONFIG, COST_OPUS_56],
  [CLAUDE_FABLE_5_CONFIG, COST_FABLE_10_50],
  [CLAUDE_FABLE_5_2_CONFIG, COST_FABLE_52],
  [GPT_6_1_TERRA_CONFIG, COST_GPT_61_TERRA],
] as const satisfies readonly (readonly [ModelConfig, ModelCosts])[]

/** Canonical pricing table retained for existing live-query cost callers. */
export const MODEL_COSTS: Record<string, ModelCosts> = Object.fromEntries(
  STANDARD_CONFIG_COSTS.map(([config, costs]) => [standardCanonicalId(config.firstParty), costs]),
)

const CONFIGURED_STANDARD_MODEL_COSTS = new Map<string, ModelCosts>(
  STANDARD_CONFIG_COSTS.flatMap(([config, costs]) =>
    [...new Set(Object.values(config))].map(id => [id.toLowerCase(), costs] as const),
  ),
)

function standardCanonicalId(model: string): string {
  const normalized = model.toLowerCase()
  for (const [config] of STANDARD_CONFIG_COSTS) {
    const canonical = config.foundry.toLowerCase()
    if (Object.values(config).some(id => id.toLowerCase() === normalized)) return canonical
  }
  return normalized
}

/**
 * Exact configured-ID lookup for retained history. Unknown aliases and future
 * model versions remain unpriced instead of inheriting a substring match.
 */
export function getConfiguredStandardModelCosts(model: string): ModelCosts | undefined {
  const id = model.trim().replace(/\[1m\]$/i, '')
  const normalized = id.toLowerCase()
  const codex = getCodexRelease(id) ?? getCodexRelease(normalized)
  const priceAs = codex?.priceAs ?? getExactClaudeRelease(normalized)?.priceAs
  return CONFIGURED_STANDARD_MODEL_COSTS.get((codex?.id ?? normalized).toLowerCase()) ??
    (priceAs ? CONFIGURED_STANDARD_MODEL_COSTS.get(priceAs.toLowerCase()) : undefined)
}

/** The rates that apply to one request, given its prompt size in tokens. */
export function ratesForPrompt(costs: ModelCosts, promptTokens: number): Omit<ModelCosts, 'longPrompt'> {
  const tier = costs.longPrompt
  return tier && promptTokens > tier.promptTokens ? tier.rates : costs
}
