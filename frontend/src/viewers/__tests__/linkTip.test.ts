/** Where a link in a Markdown file leads (the Formatted view's hover button). */
import { describe, expect, it } from 'vitest'
import { linkKind, resolveLink } from '../LinkTip'

describe('links in a Markdown file', () => {
  it('kinds: a section of this file, a project file, the web', () => {
    expect(linkKind('#pricing')).toBe('section')
    expect(linkKind('other.md#line=4')).toBe('file')
    expect(linkKind('file:///Users/me/a.md')).toBe('file')
    expect(linkKind('https://example.com')).toBe('web')
    expect(linkKind('mailto:a@b.c')).toBe('web')
  })

  it('relative to the file’s folder; `/…` to the project’s; `#…` alone in the file', () => {
    expect(resolveLink('docs/plan.md', '#pricing')).toBe('docs/plan.md#pricing')
    expect(resolveLink('docs/plan.md', 'spec.md')).toBe('docs/spec.md')
    expect(resolveLink('docs/plan.md', './spec.md#line=4')).toBe('docs/spec.md#line=4')
    expect(resolveLink('docs/sub/plan.md', '../../README.md#setup')).toBe('README.md#setup')
    expect(resolveLink('docs/plan.md', '/notes/a.md')).toBe('notes/a.md')
    expect(resolveLink('plan.md', 'Investor%20Deck.pptx#slide=2')).toBe('Investor%20Deck.pptx#slide=2')
  })
})
