/** Telling someone else's change to the notes from our own, and keeping the caret through it. */
import { describe, expect, it } from 'vitest'
import { buildParagraphs, movedPoint, notesFingerprint, parseParagraphs, renderNotes } from '../notesRich'
import { readParagraphs } from '../textEdit'

const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const body = (inner: string, a = 'a', r = 'r') =>
  [...new DOMParser().parseFromString(`<${a}:txBody xmlns:${a}="${A}" xmlns:${r}="${R}">${inner}</${a}:txBody>`, 'application/xml').documentElement.children]

describe('notesFingerprint', () => {
  it('ignores how the XML is written: declarations, prefixes, attribute order', () => {
    const one = body('<a:p><a:r><a:rPr lang="en-US" b="1"><a:hlinkClick r:id="rId3"/></a:rPr><a:t>x &amp; y</a:t></a:r></a:p>')
    const two = body('<d:p><d:r><d:rPr b="1" lang="en-US"><d:hlinkClick q:id="rId3"/></d:rPr><d:t>x &amp; y</d:t></d:r></d:p>', 'd', 'q')
    expect(notesFingerprint(one)).toBe(notesFingerprint(two))
  })

  it('is the same for an edit as built and as read back from the notes page', () => {
    const base = body('<a:p><a:pPr lvl="1"><a:buChar char="•"/></a:pPr><a:r><a:rPr lang="en-US" b="1"><a:hlinkClick r:id="rId3"/></a:rPr><a:t>Hello </a:t></a:r><a:br/><a:r><a:t>world</a:t></a:r><a:endParaRPr lang="en-US"/></a:p><a:p/>')
    const el = document.createElement('div')
    renderNotes(el, base)
    const built = buildParagraphs(base, readParagraphs(el))
    // As writeNotes puts them into the notes page, and readNotesParagraphs reads them.
    const page = new DOMParser().parseFromString(`<a:txBody xmlns:a="${A}" xmlns:r="${R}"/>`, 'application/xml')
    for (const p of parseParagraphs(built)) page.documentElement.appendChild(page.importNode(p, true))
    const read = new DOMParser().parseFromString(new XMLSerializer().serializeToString(page), 'application/xml')
    expect(notesFingerprint([...read.documentElement.children])).toBe(notesFingerprint(parseParagraphs(built)))
  })

  it('differs when the text, the formatting or the paragraphs differ', () => {
    const p = (rPr: string, t: string) => `<a:p><a:r><a:rPr${rPr}/><a:t>${t}</a:t></a:r></a:p>`
    const prints = [p('', 'one'), p('', 'two'), p(' b="1"', 'one'), p('', 'one') + '<a:p/>'].map((x) => notesFingerprint(body(x)))
    expect(new Set(prints).size).toBe(4)
  })
})

describe('movedPoint', () => {
  it('stays put when the change comes after it', () => {
    expect(movedPoint(['Hello world', 'the end'], ['Hello world', 'the very end'], { p: 0, o: 5 })).toEqual({ p: 0, o: 5 })
    expect(movedPoint(['abc'], ['abc, and more'], { p: 0, o: 3 })).toEqual({ p: 0, o: 3 })
  })

  it('moves with its text when the change comes before it', () => {
    expect(movedPoint(['Hello world'], ['Hello big world'], { p: 0, o: 11 })).toEqual({ p: 0, o: 15 })
    expect(movedPoint(['one', 'two'], ['zero', 'one', 'two'], { p: 1, o: 2 })).toEqual({ p: 2, o: 2 })
    expect(movedPoint(['one', 'two', 'three'], ['two', 'three'], { p: 2, o: 4 })).toEqual({ p: 1, o: 4 })
  })

  it('counts a line break inside a paragraph as text, not as a new paragraph', () => {
    expect(movedPoint(['a\nb', 'cd'], ['a\nb', 'X cd'], { p: 1, o: 2 })).toEqual({ p: 1, o: 4 })
    expect(movedPoint(['a\nbc'], ['a\nbc', 'new'], { p: 0, o: 4 })).toEqual({ p: 0, o: 4 })
  })

  it('always gives a point in the new text', () => {
    expect(movedPoint(['gone'], [''], { p: 0, o: 4 })).toEqual({ p: 0, o: 0 })
    expect(movedPoint(['gone'], [], { p: 0, o: 2 })).toEqual({ p: 0, o: 0 })
    for (let o = 0; o <= 9; o++) {
      const b = ['xy', 'entirely new']
      const at = movedPoint(['old words'], b, { p: 0, o })
      expect(at.p).toBeLessThan(b.length)
      expect(at.o).toBeLessThanOrEqual(b[at.p].length)
    }
  })
})
