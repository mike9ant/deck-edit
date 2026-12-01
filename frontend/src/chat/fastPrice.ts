/**
 * What re-sending a conversation on a cold prompt cache costs in fast mode: all of it is written
 * to the cache again. Only for models whose fast-mode price is known (by exact id, never by an
 * alias like "opus", which moves to newer models) — null otherwise, and nothing is shown.
 */

import type { CacheCheck, ModelOption } from '../api/types'

/**
 * Fast-mode input prices, $ per million tokens: Anthropic's list prices on 2026-11-29
 * (https://platform.claude.com/docs/en/about-claude/pricing). No API gives them: update them here.
 */
const FAST_INPUT = new Map([
  ['claude-fable-5-2', 16],
  ['claude-opus-5-5', 8],
  ['claude-opus-5', 10],
])

/** Cache writes cost this many times the input price: to a 1-hour cache, or a 5-minute one. */
const cacheWriteRate = (ttlSecs: number) => (ttlSecs >= 3600 ? 2 : 1.25)

/**
 * "$3.00+" for a chat's model ('' = the CLI's default), or null if its price isn't known. The
 * "+": the new message, the reply and the turn's further model calls come on top.
 */
export function fastResendCost(model: string, options: ModelOption[], cache: Pick<CacheCheck, 'contextTokens' | 'ttlSecs'>): string | null {
  const id = model === 'default' ? '' : model
  const price = FAST_INPUT.get(options.find((o) => o.id === id)?.model ?? '')
  if (price === undefined || !cache.contextTokens) return null
  return `$${((cache.contextTokens / 1e6) * price * cacheWriteRate(cache.ttlSecs)).toFixed(2)}+`
}
