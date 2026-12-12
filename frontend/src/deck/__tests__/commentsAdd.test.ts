/** Adding review comments to a deck (classic PowerPoint comments), read back and undone. */
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readPptx, buildPresentation, materializeAllSlides, type PresentationData } from '@diceui/pptx-core'
import { addComment, deleteComment, readSlideComments } from '../comments'

const deckPath = resolve(process.cwd(), '..', 'sample-project', 'Rabbit Hole Roasters — Investor Deck.pptx')

async function load(): Promise<PresentationData> {
  const b = readFileSync(deckPath)
  const pres = buildPresentation(await readPptx(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer, { keepSourcePackage: true }))
  materializeAllSlides(pres)
  return pres
}

describe.skipIf(!existsSync(deckPath))('adding comments', () => {
  it('writes classic comments a deck without any can show, and undoes them exactly', async () => {
    const pres = await load()
    const pkg = pres.sourcePackage!
    const slide = pres.slides[1]
    const before = { ct: await pkg.readText('[Content_Types].xml'), rels: await pkg.readText('ppt/slides/_rels/slide2.xml.rels'), pres: await pkg.readText('ppt/_rels/presentation.xml.rels'), relCount: slide.rels.size }
    expect(pkg.has('ppt/commentAuthors.xml')).toBe(false)

    const undo1 = await addComment(pres, slide, { text: 'Is this number current?', author: 'Ada Lovelace', x: 120, y: 80 })
    const undo2 = await addComment(pres, slide, { text: 'And\nthis one', author: 'Ada Lovelace', x: 300, y: 200 })
    const got = await readSlideComments(pres, slide)
    expect(got.map((c) => [c.author, c.initials, c.text, Math.round(c.pos!.x), Math.round(c.pos!.y)])).toEqual([
      ['Ada Lovelace', 'AL', 'Is this number current?', 120, 80],
      ['Ada Lovelace', 'AL', 'And\nthis one', 300, 200],
    ])
    const authors = (await pkg.readText('ppt/commentAuthors.xml'))!
    expect((authors.match(/<p:cmAuthor /g) ?? []).length).toBe(1) // the same author, once
    expect(authors).toContain('lastIdx="2"')
    expect(await pkg.readText('[Content_Types].xml')).toContain('presentationml.comments+xml')
    expect(await pkg.readText('ppt/_rels/presentation.xml.rels')).toContain('relationships/commentAuthors')
    // Another slide, another author: their own part; the first author kept.
    const undo3 = await addComment(pres, pres.slides[2], { text: 'Nice', author: 'Grace Hopper', x: 10, y: 10 })
    expect((await readSlideComments(pres, pres.slides[2])).map((c) => c.author)).toEqual(['Grace Hopper'])
    expect(((await pkg.readText('ppt/commentAuthors.xml'))!.match(/<p:cmAuthor /g) ?? []).length).toBe(2)

    undo3()
    undo2()
    undo1()
    expect(await readSlideComments(pres, slide)).toEqual([])
    expect(pkg.has('ppt/commentAuthors.xml')).toBe(false)
    expect(await pkg.readText('[Content_Types].xml')).toBe(before.ct)
    expect(await pkg.readText('ppt/slides/_rels/slide2.xml.rels')).toBe(before.rels)
    expect(await pkg.readText('ppt/_rels/presentation.xml.rels')).toBe(before.pres)
    expect(slide.rels.size).toBe(before.relCount)
  })
})

describe.skipIf(!existsSync(deckPath))('deleting comments', () => {
  it('a classic one: gone, the others stay; undo brings it back', async () => {
    const pres = await load()
    const slide = pres.slides[1]
    await addComment(pres, slide, { text: 'First', author: 'Ada Lovelace', x: 10, y: 10 })
    await addComment(pres, slide, { text: 'Second', author: 'Ada Lovelace', x: 20, y: 20 })
    const [first] = await readSlideComments(pres, slide)
    const undo = await deleteComment(pres, slide, first.id)
    expect((await readSlideComments(pres, slide)).map((c) => c.text)).toEqual(['Second'])
    undo()
    expect((await readSlideComments(pres, slide)).map((c) => c.text)).toEqual(['First', 'Second'])
    await expect(deleteComment(pres, slide, 'legacy:9:99')).rejects.toThrow(/no longer/)
  })

  it('a modern (threaded) one, with its replies', async () => {
    const pres = await load()
    const pkg = pres.sourcePackage!
    const slide = pres.slides[2]
    const P188 = 'http://schemas.microsoft.com/office/powerpoint/2018/8/main'
    const body = (t: string) => `<p188:txBody><a:bodyPr/><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p188:txBody>`
    pkg.setEntry('ppt/authors.xml', `<p188:authorLst xmlns:p188="${P188}"><p188:author id="{A1}" name="Grace Hopper" initials="GH" userId="g" providerId=""/></p188:authorLst>`)
    pkg.setEntry('ppt/comments/modernComment_x.xml', `<p188:cmLst xmlns:p188="${P188}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
      `<p188:cm id="{C1}" authorId="{A1}" created="2026-12-01T10:00:00.000">${body('Keep this?')}<p188:replyLst><p188:reply id="{R1}" authorId="{A1}" created="2026-12-01T11:00:00.000">${body('Yes')}</p188:reply></p188:replyLst></p188:cm>` +
      `<p188:cm id="{C2}" authorId="{A1}" created="2026-12-02T10:00:00.000">${body('Other')}</p188:cm></p188:cmLst>`)
    slide.rels.set('rIdModern', { type: 'http://schemas.microsoft.com/office/2018/10/relationships/comments', target: '../comments/modernComment_x.xml' })
    const read = await readSlideComments(pres, slide)
    expect(read.map((c) => [c.text, c.replies.length])).toEqual([['Keep this?', 1], ['Other', 0]])
    const undo = await deleteComment(pres, slide, '{C1}')
    expect((await readSlideComments(pres, slide)).map((c) => c.text)).toEqual(['Other'])
    undo()
    expect((await readSlideComments(pres, slide)).map((c) => c.text)).toEqual(['Keep this?', 'Other'])
  })
})
