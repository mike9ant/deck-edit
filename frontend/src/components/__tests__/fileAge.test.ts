/** The file tree's "changed … ago". */
import { describe, expect, it } from 'vitest'
import { ageLabel, changedTitle } from '../fileAge'

describe('ageLabel', () => {
  const now = Date.UTC(2026, 11, 7, 12, 0, 0)
  const ago = (ms: number) => ageLabel(now - ms, now)
  const MIN = 60_000, H = 60 * MIN, D = 24 * H
  it('compact, one decimal while small', () => {
    expect(ago(20_000)).toBe('now')
    expect(ago(-5_000)).toBe('now') // a clock a little ahead
    expect(ago(30 * MIN)).toBe('30 min')
    expect(ago(3.5 * H)).toBe('3.5 h')
    expect(ago(14.7 * H)).toBe('14 h')
    expect(ago(2.34 * D)).toBe('2.3 d')
    expect(ago(12 * D)).toBe('12 d')
    expect(ago(95 * D)).toBe('3 mo')
    expect(ago(800 * D)).toBe('2.1 y')
  })
  it('the full date for the tooltip', () => {
    expect(changedTitle(now)).toMatch(/^Changed .*2026/)
  })
})
