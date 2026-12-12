/**
 * PowerPoint's review comments, read (not edited) from the retained package:
 *
 * - modern comments (PowerPoint 365, `ppt/comments/modernComment_*.xml`, authors in
 *   `ppt/authors.xml`): a thread per comment — text, author, time, replies, resolved — anchored
 *   to a shape (`ac:spMk`, by its id) or a spot on the slide (`p188:pos`, in EMU);
 * - legacy comments (`ppt/comments/comment*.xml`, authors in `ppt/commentAuthors.xml`): text,
 *   author, time and a spot.
 *
 * A slide finds its comments through its relationships.
 */

import type { PresentationData, SlideData } from '@diceui/pptx-core'

export interface CommentReply {
  author: string
  created?: string
  text: string
}

export interface DeckComment {
  id: string
  author: string
  initials: string
  created?: string
  text: string
  resolved: boolean
  /** The shape it's about (node id), when it names one. */
  shapeId?: string
  /** Where it sits on the slide (slide px), when it says. */
  pos?: { x: number; y: number }
  replies: CommentReply[]
}

const EMU_PER_PX = 9525

function resolvePath(fromDir: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1)
  const parts = fromDir.split('/')
  for (const seg of target.split('/')) {
    if (seg === '..') parts.pop()
    else if (seg && seg !== '.') parts.push(seg)
  }
  return parts.join('/')
}

const parse = (xml: string) => new DOMParser().parseFromString(xml, 'application/xml')
const kids = (e: Element, name: string) => [...e.children].filter((c) => c.localName === name)
const kid = (e: Element, name: string) => kids(e, name)[0]
/** The text of a comment body: its paragraphs, one per line. */
const bodyText = (body: Element | undefined) =>
  body ? [...body.getElementsByTagNameNS('*', 'p')].map((p) => [...p.getElementsByTagNameNS('*', 't')].map((t) => t.textContent ?? '').join('')).join('\n').trim() : ''
const initialsOf = (name: string) => name.split(/\s+/).filter(Boolean).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || '?'

type Author = { name: string; initials: string }

/** Authors of a deck's comments, by id (modern: GUID; legacy: number) — read once per presentation. */
const authorCache = new WeakMap<PresentationData, Promise<Map<string, Author>>>()
function authorsOf(pres: PresentationData): Promise<Map<string, Author>> {
  let p = authorCache.get(pres)
  if (!p) {
    p = (async () => {
      const out = new Map<string, Author>()
      const pkg = pres.sourcePackage
      if (!pkg) return out
      for (const [path, tag] of [['ppt/authors.xml', 'author'], ['ppt/commentAuthors.xml', 'cmAuthor']] as const) {
        const xml = pkg.has(path) ? await pkg.readText(path) : undefined
        if (!xml) continue
        for (const a of parse(xml).getElementsByTagNameNS('*', tag)) {
          const name = a.getAttribute('name') ?? ''
          out.set(a.getAttribute('id') ?? '', { name: name || 'Unknown', initials: a.getAttribute('initials') || initialsOf(name) })
        }
      }
      return out
    })()
    authorCache.set(pres, p)
  }
  return p
}

/** The comments on one slide (oldest first). */
export async function readSlideComments(pres: PresentationData, slide: SlideData): Promise<DeckComment[]> {
  const pkg = pres.sourcePackage
  if (!pkg) return []
  const dir = slide.id.slice(0, slide.id.lastIndexOf('/'))
  const parts = [...slide.rels.values()].filter((r) => /\/comments$/.test(r.type)).map((r) => resolvePath(dir, r.target))
  if (!parts.length) return []
  const authors = await authorsOf(pres)
  const who = (id: string | null) => authors.get(id ?? '') ?? { name: 'Unknown', initials: '?' }
  const out: DeckComment[] = []
  for (const part of parts) {
    const xml = pkg.has(part) ? await pkg.readText(part) : undefined
    if (!xml) continue
    const doc = parse(xml)
    // Modern threads.
    for (const cm of [...doc.getElementsByTagNameNS('*', 'cm')].filter((e) => e.parentElement?.localName === 'cmLst')) {
      if (kid(cm, 'txBody')) {
        const a = who(cm.getAttribute('authorId'))
        const sp = cm.getElementsByTagNameNS('*', 'spMk')[0]
        const pos = kid(cm, 'pos')
        const status = cm.getAttribute('status') ?? ''
        out.push({
          id: cm.getAttribute('id') ?? `${part}#${out.length}`,
          author: a.name,
          initials: a.initials,
          created: cm.getAttribute('created') ?? undefined,
          text: bodyText(kid(cm, 'txBody')),
          resolved: /resolved|closed/i.test(status),
          shapeId: sp?.getAttribute('id') ?? undefined,
          pos: pos ? { x: Number(pos.getAttribute('x')) / EMU_PER_PX, y: Number(pos.getAttribute('y')) / EMU_PER_PX } : undefined,
          replies: [...cm.getElementsByTagNameNS('*', 'reply')].map((r) => {
            const ra = who(r.getAttribute('authorId'))
            return { author: ra.name, created: r.getAttribute('created') ?? undefined, text: bodyText(kid(r, 'txBody')) }
          }),
        })
      } else {
        // Legacy: <p:cm authorId dt idx><p:pos x y/><p:text>…</p:text></p:cm> (pos in 1/8 pt).
        const a = who(cm.getAttribute('authorId'))
        const pos = kid(cm, 'pos')
        out.push({
          // (Not by part name: the same comment in another copy of the deck may sit in another part.)
          id: `legacy:${cm.getAttribute('authorId')}:${cm.getAttribute('idx')}`,
          author: a.name,
          initials: a.initials,
          created: cm.getAttribute('dt') ?? undefined,
          text: (kid(cm, 'text')?.textContent ?? '').trim(),
          resolved: false,
          pos: pos ? { x: (Number(pos.getAttribute('x')) / 8) * (96 / 72), y: (Number(pos.getAttribute('y')) / 8) * (96 / 72) } : undefined,
          replies: [],
        })
      }
    }
  }
  return out.sort((a, b) => (a.created ?? '').localeCompare(b.created ?? ''))
}

/** Every slide's comments, by slide part (slides without comments left out) — worked out once per presentation. */
const deckCache = new WeakMap<PresentationData, Promise<Map<string, DeckComment[]>>>()
export function readDeckComments(pres: PresentationData): Promise<Map<string, DeckComment[]>> {
  let p = deckCache.get(pres)
  if (!p) {
    p = (async () => {
      const out = new Map<string, DeckComment[]>()
      for (const s of pres.slides) {
        const c = await readSlideComments(pres, s).catch(() => [])
        if (c.length) out.set(s.id, c)
      }
      return out
    })()
    deckCache.set(pres, p)
  }
  return p
}

/** Forget what was read of a deck's comments (after adding one, or undoing that). */
export function forgetComments(pres: PresentationData) {
  deckCache.delete(pres)
  authorCache.delete(pres)
}

// ── adding a comment ─────────────────────────────────────────────────────

const P_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const REL_COMMENTS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments'
const REL_AUTHORS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/commentAuthors'
const CT_COMMENTS = 'application/vnd.openxmlformats-officedocument.presentationml.comments+xml'
const CT_AUTHORS = 'application/vnd.openxmlformats-officedocument.presentationml.commentAuthors+xml'
const DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
const ser = (doc: Document) => DECL + new XMLSerializer().serializeToString(doc.documentElement)
const relsPathOf = (part: string) => {
  const i = part.lastIndexOf('/')
  return `${part.slice(0, i)}/_rels/${part.slice(i + 1)}.rels`
}

/**
 * Add a comment to a slide, at a spot (slide px), by `author` — in PowerPoint's classic comment format
 * (`ppt/comments/commentN.xml`, authors in `ppt/commentAuthors.xml`), which PowerPoint, Keynote and
 * Google Slides all read. The author is reused by name (else added), the slide's comments part
 * extended (else created, with its relationship and content type). Returns the undo, which puts every
 * part it touched back exactly.
 */
export async function addComment(pres: PresentationData, slide: SlideData, c: { text: string; author: string; x: number; y: number }): Promise<() => void> {
  const pkg = pres.sourcePackage
  if (!pkg) throw new Error('deck was opened without its package')
  const restore: (() => void)[] = []
  const setText = async (path: string, next: string) => {
    const prev = await pkg.readText(path)
    pkg.setEntry(path, next)
    restore.push(() => (prev === undefined ? pkg.deleteEntry(path) : pkg.setEntry(path, prev)))
  }
  const addContentType = async (part: string, type: string) => {
    const ct = (await pkg.readText('[Content_Types].xml')) ?? ''
    if (!ct.includes(`PartName="/${part}"`)) await setText('[Content_Types].xml', ct.replace('</Types>', `<Override PartName="/${part}" ContentType="${type}"/></Types>`))
  }
  /** Add a relationship to a part's .rels (made if missing); its id. */
  const addRel = async (from: string, type: string, target: string, taken: Set<string> = new Set()) => {
    const path = relsPathOf(from)
    const doc = parse((await pkg.readText(path)) ?? `${DECL}<Relationships xmlns="${RELS_NS}"/>`)
    const ids = new Set([...doc.getElementsByTagName('Relationship')].map((r) => r.getAttribute('Id')))
    let k = 1
    while (ids.has(`rId${k}`) || taken.has(`rId${k}`)) k++
    const el = doc.createElementNS(RELS_NS, 'Relationship')
    el.setAttribute('Id', `rId${k}`)
    el.setAttribute('Type', type)
    el.setAttribute('Target', target)
    doc.documentElement.appendChild(el)
    await setText(path, ser(doc))
    return `rId${k}`
  }

  try {
    // 1. The author (by name), and the comment's number: one past their last.
    const AUTHORS = 'ppt/commentAuthors.xml'
    if (!pkg.has(AUTHORS)) {
      await setText(AUTHORS, `${DECL}<p:cmAuthorLst xmlns:p="${P_NS}"/>`)
      await addRel('ppt/presentation.xml', REL_AUTHORS, 'commentAuthors.xml')
      await addContentType(AUTHORS, CT_AUTHORS)
    }
    const adoc = parse((await pkg.readText(AUTHORS))!)
    const list = [...adoc.getElementsByTagNameNS('*', 'cmAuthor')]
    let author = list.find((a) => a.getAttribute('name') === c.author)
    if (!author) {
      const id = Math.max(-1, ...list.map((a) => Number(a.getAttribute('id')) || 0)) + 1
      author = adoc.createElementNS(P_NS, 'p:cmAuthor')
      author.setAttribute('id', String(id))
      author.setAttribute('name', c.author)
      author.setAttribute('initials', initialsOf(c.author))
      author.setAttribute('lastIdx', '0')
      author.setAttribute('clrIdx', String(id % 8))
      adoc.documentElement.appendChild(author)
    }
    const idx = (Number(author.getAttribute('lastIdx')) || 0) + 1
    author.setAttribute('lastIdx', String(idx))
    await setText(AUTHORS, ser(adoc))

    // 2. The slide's comments part (classic), made if it has none.
    const dir = slide.id.slice(0, slide.id.lastIndexOf('/'))
    const rel = [...slide.rels.values()].find((r) => r.type === REL_COMMENTS)
    let part = rel ? resolvePath(dir, rel.target) : ''
    if (!part || !pkg.has(part)) {
      let n = 1
      while (pkg.has(`ppt/comments/comment${n}.xml`)) n++
      part = `ppt/comments/comment${n}.xml`
      await setText(part, `${DECL}<p:cmLst xmlns:p="${P_NS}"/>`)
      await addContentType(part, CT_COMMENTS)
      const target = `../comments/comment${n}.xml`
      const id = await addRel(slide.id, REL_COMMENTS, target, new Set(slide.rels.keys()))
      slide.rels.set(id, { type: REL_COMMENTS, target })
      restore.push(() => slide.rels.delete(id))
    }
    const cdoc = parse((await pkg.readText(part))!)
    const cm = cdoc.createElementNS(P_NS, 'p:cm')
    cm.setAttribute('authorId', author.getAttribute('id')!)
    cm.setAttribute('dt', new Date().toISOString().replace(/Z$/, ''))
    cm.setAttribute('idx', String(idx))
    const pos = cdoc.createElementNS(P_NS, 'p:pos')
    // In 1/8 pt.
    pos.setAttribute('x', String(Math.round(c.x * 6)))
    pos.setAttribute('y', String(Math.round(c.y * 6)))
    const text = cdoc.createElementNS(P_NS, 'p:text')
    text.textContent = c.text
    cm.append(pos, text)
    cdoc.documentElement.appendChild(cm)
    await setText(part, ser(cdoc))
  } catch (e) {
    for (const r of restore.reverse()) r()
    throw e
  } finally {
    forgetComments(pres)
  }
  return () => {
    for (const r of [...restore].reverse()) r()
    forgetComments(pres)
  }
}

/**
 * Delete a comment (with its replies) from a slide — classic or modern, by the id it was read with.
 * Its comments part stays (an empty list is valid; a modern one is also referred to from the slide).
 * Returns the undo, which puts the part back exactly.
 */
export async function deleteComment(pres: PresentationData, slide: SlideData, id: string): Promise<() => void> {
  const pkg = pres.sourcePackage
  if (!pkg) throw new Error('deck was opened without its package')
  const dir = slide.id.slice(0, slide.id.lastIndexOf('/'))
  const parts = [...slide.rels.values()].filter((r) => /\/comments$/.test(r.type)).map((r) => resolvePath(dir, r.target))
  const legacy = /^legacy:([^:]*):(.*)$/.exec(id)
  for (const part of parts) {
    const prev = pkg.has(part) ? await pkg.readText(part) : undefined
    if (!prev) continue
    const doc = parse(prev)
    const cm = [...doc.getElementsByTagNameNS('*', 'cm')].find((e) => {
      if (e.parentElement?.localName !== 'cmLst') return false
      if (legacy) return !kid(e, 'txBody') && e.getAttribute('authorId') === legacy[1] && e.getAttribute('idx') === legacy[2]
      return !!kid(e, 'txBody') && e.getAttribute('id') === id
    })
    if (!cm) continue
    cm.remove()
    pkg.setEntry(part, ser(doc))
    forgetComments(pres)
    return () => {
      pkg.setEntry(part, prev)
      forgetComments(pres)
    }
  }
  throw new Error('that comment is no longer in the deck')
}

/** "Nov 24, 16:33" (with the year when it isn't this year). */
export function commentTime(iso?: string): string {
  if (!iso) return ''
  const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}Z`)
  if (Number.isNaN(d.getTime())) return ''
  const sameYear = d.getFullYear() === new Date().getFullYear()
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }), hour: '2-digit', minute: '2-digit' })
}
