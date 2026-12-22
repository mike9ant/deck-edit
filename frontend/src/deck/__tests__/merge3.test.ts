// Three-way merge on the sample deck: "mine" and "theirs" both edited copies of it (the base). Each
// difference between them is placed by the base — theirs taken, mine kept, both changed a conflict —
// and Apply with those decisions has both sides' edits; a conflict resolved by combining gets the text given.
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { readPptx, buildPresentation, applyEdit, writePptx, materializeAllSlides, type PresentationData } from '@diceui/pptx-core'
import { diffDecks, nodeText, type DeckSide } from '../deckDiff'
import { slideIdsFromXml } from '../deckModel'
import { uniqueShapeIds } from '../packageHygiene'
import { readNotes } from '../speakerNotes'
import { mergeDecks } from '../mergeDecks'
import { applyPlan, previewPlan, reviewItems, shapeKey } from '../review'
import { classify, originDecisions } from '../merge3'

const deckPath = resolve(process.cwd(), '..', 'sample-project', 'Rabbit Hole Roasters — Investor Deck.pptx')

const buf = (b: Uint8Array) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer

async function open(bytes: Uint8Array): Promise<DeckSide> {
  const files = await readPptx(buf(bytes), { keepSourcePackage: true })
  for (const [p, xml] of files.slides) files.slides.set(p, uniqueShapeIds(xml))
  const pres = buildPresentation(files)
  materializeAllSlides(pres)
  const notes = new Map<string, string>()
  for (const s of pres.slides) notes.set(s.id, await readNotes(pres, s).catch(() => ''))
  return { pres, sldIds: slideIdsFromXml(files.presentation, files.presentationRels), notes }
}

async function edited(base: Uint8Array, f: (pres: PresentationData) => Promise<void>): Promise<Uint8Array> {
  const pres = buildPresentation(await readPptx(buf(base), { keepSourcePackage: true }))
  materializeAllSlides(pres)
  await f(pres)
  return await writePptx(pres)
}

/** The first shape with text on slide `i`. */
const textShape = (pres: PresentationData, i: number) => pres.slides[i].nodes.find((n) => n.nodeType === 'shape' && nodeText(n).trim())!

async function setText(pres: PresentationData, i: number, text: string) {
  const n = textShape(pres, i)
  await applyEdit(pres, { type: 'setTextBody', slideId: pres.slides[i].id, nodeId: n.id, paragraphs: [{ sourceParagraphIndex: 0, runs: [{ text, sourceRun: [0, 0] }] }] })
}

describe.skipIf(!existsSync(deckPath))('three-way merge', () => {
  it('takes theirs, keeps mine, leaves conflicts open; combining sets the text', async () => {
    const baseBytes = new Uint8Array(readFileSync(deckPath))
    const mineBytes = await edited(baseBytes, async (p) => {
      await setText(p, 0, 'My new title') // only mine
      await setText(p, 3, 'Mine says this') // both: a conflict
      await applyEdit(p, { type: 'deleteSlide', slideId: p.slides[5].id }) // only mine
    })
    const theirsBytes = await edited(baseBytes, async (p) => {
      const pic = p.slides[2].nodes.find((n) => n.nodeType === 'picture')!
      await applyEdit(p, { type: 'setNodeTransform', slideId: p.slides[2].id, nodeId: pic.id, position: { x: pic.position.x + 40, y: pic.position.y }, size: pic.size }) // only theirs
      await setText(p, 3, 'Theirs says that') // both
      await applyEdit(p, { type: 'duplicateSlide', slideId: p.slides[7].id }) // only theirs
    })
    const [base, mine, theirs] = await Promise.all([open(baseBytes), open(mineBytes), open(theirsBytes)])
    const d = diffDecks(mine, theirs)
    const origins = classify(d, diffDecks(base, mine), diffDecks(base, theirs))
    const items = reviewItems(d)
    const of = (pred: (i: (typeof items)[number]) => boolean) => items.filter(pred).map((i) => origins[i.key])

    // Slide 1's title: mine. Slide 3's picture: theirs. Slide 4's text: both.
    const row = (mineIndex: number) => d.rows.find((r) => r.oldIndex === mineIndex)!
    expect(of((i) => i.kind === 'shape' && i.row === `o:${row(0).oldSlide}`)).toEqual(['mine'])
    expect(of((i) => i.kind === 'shape' && i.row === `o:${row(2).oldSlide}`)).toEqual(['theirs'])
    expect(of((i) => i.kind === 'shape' && i.row === `o:${row(3).oldSlide}`)).toEqual(['both'])
    // The slide only theirs has: the one mine deleted (mine) and their duplicate (theirs).
    expect(of((i) => i.kind === 'slide-added').sort()).toEqual(['mine', 'theirs'])
    expect(of((i) => i.kind === 'slide-removed')).toEqual([])

    // Apply with those decisions: both sides' edits, mine on the conflict.
    const decisions = originDecisions(origins)
    const merged = await open(await mergeDecks(mineBytes, theirsBytes, applyPlan(d, decisions, mine.pres, theirs.pres)))
    expect(merged.pres.slides.length).toBe(base.pres.slides.length) // −1 mine, +1 theirs
    expect(nodeText(textShape(merged.pres, 0))).toBe('My new title')
    expect(nodeText(textShape(merged.pres, 3))).toBe('Mine says this')
    const left = diffDecks(merged, theirs).rows.filter((r) => r.status !== 'same')
    // What still differs from theirs is mine only: the title, the conflict kept as mine, the deleted slide.
    expect(left.map((r) => r.status).sort()).toEqual(['added', 'changed', 'changed'])

    // The conflict combined: the text given, on their version of the shape.
    const conflict = items.find((i) => origins[i.key] === 'both' && i.kind === 'shape')!
    const r3 = row(3)
    expect(conflict.key).toBe(shapeKey(r3, conflict.shape!))
    const plan = applyPlan(d, { ...decisions, [conflict.key]: 'accept' }, mine.pres, theirs.pres, { [conflict.key]: 'Mine says this\nTheirs says that' })
    const combined = await open(await mergeDecks(mineBytes, theirsBytes, plan))
    expect(nodeText(textShape(combined.pres, 3))).toBe('Mine says this\nTheirs says that')
    // The review's preview (theirs, rejected changes put back) shows the combined text too.
    const preview = await open(await mergeDecks(theirsBytes, mineBytes, previewPlan(d, { ...decisions, [conflict.key]: 'accept' }, mine.pres, theirs.pres, { [conflict.key]: 'Mine says this\nTheirs says that' })))
    const shown = preview.pres.slides.find((s) => s.id === r3.newSlide)!
    expect(shown.nodes.map(nodeText)).toContain('Mine says this\nTheirs says that')
  }, 90_000)
})
