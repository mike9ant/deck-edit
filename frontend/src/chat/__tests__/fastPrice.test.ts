import { describe, expect, it } from 'vitest'
import { fastResendCost } from '../fastPrice'
import { FALLBACK_MODELS } from '../posture'
import type { ModelOption } from '../../api/types'

const M5 = { contextTokens: 300_000, ttlSecs: 300 }
const H1 = { contextTokens: 300_000, ttlSecs: 3600 }
const opts = (id: string, model?: string): ModelOption[] => [{ id, label: id, fast: true, model }]

describe('fastResendCost', () => {
  it('is the cache write at fast-mode prices, by cache lifetime', () => {
    expect(fastResendCost('opus', opts('opus', 'claude-opus-5-5'), M5)).toBe('$3.00+')
    expect(fastResendCost('opus', opts('opus', 'claude-opus-5-5'), H1)).toBe('$4.80+')
    expect(fastResendCost('opus', opts('opus', 'claude-opus-5'), M5)).toBe('$3.75+')
    expect(fastResendCost('opus', opts('opus', 'claude-opus-5'), H1)).toBe('$6.00+')
    expect(fastResendCost('fable', opts('fable', 'claude-fable-5-2'), M5)).toBe('$6.00+')
    expect(fastResendCost('fable', opts('fable', 'claude-fable-5-2'), H1)).toBe('$9.60+')
  })

  it("uses the model the CLI's default resolves to", () => {
    expect(fastResendCost('', opts('', 'claude-opus-5-5'), M5)).toBe('$3.00+')
    expect(fastResendCost('default', opts('', 'claude-opus-5-5'), M5)).toBe('$3.00+')
  })

  it("gives nothing when the price, the exact model or the size isn't known", () => {
    expect(fastResendCost('opus', opts('opus', 'claude-opus-6'), M5)).toBeNull() // a newer model
    expect(fastResendCost('sonnet', opts('sonnet', 'claude-sonnet-5-5'), M5)).toBeNull()
    expect(fastResendCost('opus', opts('opus'), M5)).toBeNull() // the CLI didn't say
    expect(fastResendCost('opus', FALLBACK_MODELS, M5)).toBeNull() // the CLI hasn't been asked yet
    expect(fastResendCost('opus', [], M5)).toBeNull()
    expect(fastResendCost('opus', opts('opus', 'claude-opus-5-5'), { ...M5, contextTokens: 0 })).toBeNull()
  })
})
