/** A note on text that occurs more than once in a Markdown file: its line, and where it's shown. */
import { describe, expect, it } from 'vitest'
import { findQuote } from '../TextEditor'
import { domRangeOf, domRangesOf } from '../textRanges'
import { quoteRange, sourceLineOf } from '../MarkdownEditable'

const lineOf = (doc: string, at: { from: number } | null) => (at ? doc.slice(0, at.from).split('\n').length : null)

describe('findQuote with a line', () => {
  const doc = ['# Plan', 'The **ROI model** matters.', ...Array(40).fill('filler'), 'Later the **ROI model** again.', 'end'].join('\n')

  it('takes the occurrence nearest the line, also when the quote spans formatting', () => {
    // Exact text: "matters"-free quote that is in the source as is.
    expect(lineOf(doc, findQuote(doc, 'again', 43))).toBe(43)
    // Selected in the formatted view (no ** in it): found ignoring the markup, nearest line 43.
    expect(lineOf(doc, findQuote(doc, 'the ROI model again', 43))).toBe(43)
    expect(lineOf(doc, findQuote(doc, 'ROI model', 43))).toBe(43)
    expect(lineOf(doc, findQuote(doc, 'ROI model', 2))).toBe(2)
  })

  it('without a line: the first, as before', () => {
    expect(lineOf(doc, findQuote(doc, 'ROI model'))).toBe(2)
  })
})

describe('domRangesOf / quoteRange', () => {
  // As rehypeSourceText tags it: each text run with its source offsets.
  const src = 'Intro line\n\nThe ROI model here.\n\nfiller\n\nfiller\n\nAnd the ROI model there.\n'
  const run = (text: string) => `<p><span data-s="${src.indexOf(text)}" data-e="${src.indexOf(text) + text.length}">${text}</span></p>`
  const mount = () => {
    const el = document.createElement('article')
    el.innerHTML = [run('Intro line'), run('The ROI model here.'), run('filler'), run('And the ROI model there.')].join('')
    document.body.appendChild(el)
    return el
  }

  it('finds every occurrence, first to last; domRangeOf keeps first / last', () => {
    const el = mount()
    expect(domRangesOf(el, 'ROI model').map((r) => r.startContainer.textContent)).toEqual(['The ROI model here.', 'And the ROI model there.'])
    expect(domRangeOf(el, 'ROI model')!.startContainer.textContent).toBe('The ROI model here.')
    expect(domRangeOf(el, 'ROI model', true)!.startContainer.textContent).toBe('And the ROI model there.')
  })

  it('knows the source line of rendered text', () => {
    const el = mount()
    const there = domRangesOf(el, 'ROI model')[1]
    expect(sourceLineOf(src, there.startContainer)).toBe(9)
  })

  it('a fenced code block: the exact line inside it, not the block start', () => {
    const code = 'Intro\n\n```xlang\nstruct C {\n    this:lref Data item;\n}\nlref Data d = c.get();\n```\n'
    const el = document.createElement('article')
    el.innerHTML = `<pre data-hs="${code.indexOf('```')}" data-he="${code.lastIndexOf('```') + 3}"><code>struct C {\n    this:lref Data item;\n}\nlref Data d = c.get();</code></pre>`
    document.body.appendChild(el)
    const [first, second] = domRangesOf(el, 'lref')
    expect(sourceLineOf(code, first.startContainer, first.startOffset)).toBe(5)
    expect(sourceLineOf(code, second.startContainer, second.startOffset)).toBe(7)
    expect(quoteRange(el, code, 'lref', 7)!.startOffset).toBe(second.startOffset)
  })

  it('a point between blocks (the article at a child index): the block there', () => {
    const code = 'Intro\n\n```xlang\nstruct C {\n    lref Data d;\n}\n```\n'
    const el = document.createElement('article')
    el.innerHTML = `<p><span data-s="0" data-e="5">Intro</span></p><pre data-bs="${code.indexOf('```')}" data-hs="${code.indexOf('```')}" data-he="${code.lastIndexOf('```') + 3}"><code>struct C {\n    lref Data d;\n}</code></pre>`
    document.body.appendChild(el)
    expect(sourceLineOf(code, el, 1)).toBe(3) // before the code block: its fence line
    expect(sourceLineOf(code, el, 0)).toBe(1)
    expect(sourceLineOf(code, document.createElement('div'), 0)).toBeUndefined() // nothing tagged: unknown
  })

  it('hundreds of occurrences: still the one nearest the line', () => {
    const many = Array.from({ length: 400 }, (_, i) => `Line ${i + 1} has lref here.`).join('\n\n')
    const el = document.createElement('article')
    let off = 0
    el.innerHTML = many.split('\n\n').map((t) => { const s = many.indexOf(t, off); off = s + t.length; return `<p><span data-s="${s}" data-e="${s + t.length}">${t}</span></p>` }).join('')
    document.body.appendChild(el)
    expect(quoteRange(el, many, 'lref', 763)!.startContainer.textContent).toBe('Line 382 has lref here.')
    const doc = many
    expect(lineOf(doc, findQuote(doc, 'lref', 763))).toBe(763)
    expect(lineOf(doc, findQuote(doc, 'lref', 799))).toBe(799)
  })

  it("shows a note's quote at the occurrence nearest its line", () => {
    const el = mount()
    expect(quoteRange(el, src, 'ROI model', 9)!.startContainer.textContent).toBe('And the ROI model there.')
    expect(quoteRange(el, src, 'ROI model', 3)!.startContainer.textContent).toBe('The ROI model here.')
    expect(quoteRange(el, src, 'ROI model')!.startContainer.textContent).toBe('The ROI model here.')
    expect(quoteRange(el, src, 'not there', 9)).toBeNull()
  })
})
