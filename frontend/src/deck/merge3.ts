/**
 * Three-way merge of two versions of a deck that grew from one base: yours ("mine", the From deck
 * of the review, the one Apply writes) and theirs (the To deck — Drive's version, say).
 *
 * The review lists the differences between mine and theirs (review.ts). Alone, a difference doesn't
 * say whose it is: a slide only in theirs may be one they added, or one you deleted. With the base —
 * the version both started from — each difference is placed: base → mine and base → theirs are
 * compared too, and each review item is
 * - `theirs`: only they changed it — taken (accepted);
 * - `mine`: only you changed it — kept (not accepted);
 * - `both`: you both changed it, differently (or it can't be told) — a conflict, left to decide.
 *
 * Differences both made the same way aren't differences between mine and theirs, so they never come up.
 */

import type { DeckDiff, SlideDiff } from './deckDiff'
import { rowItems, rowKey, type Decision, type Decisions, type ReviewItem } from './review'

export type Origin = 'theirs' | 'mine' | 'both'

/** One side's changes from the base, indexed for looking up by the side's or the base's ids. */
interface SideIndex {
  /** side slide part → base slide part */
  toBase: Map<string, string>
  /** base slide part → its row in base → side */
  row: Map<string, SlideDiff>
  /** `${side slide}|${side shape}` → base shape id */
  shapeToBase: Map<string, string>
  /** `${base slide}|${base shape}` for shapes changed / removed on this side */
  changed: Set<string>
  removed: Set<string>
  /** `${side slide}|${side shape}` for shapes added on this side */
  added: Set<string>
}

function index(d: DeckDiff): SideIndex {
  const ix: SideIndex = { toBase: new Map(), row: new Map(), shapeToBase: new Map(), changed: new Set(), removed: new Set(), added: new Set() }
  for (const r of d.rows) {
    if (r.oldSlide) ix.row.set(r.oldSlide, r)
    if (!r.oldSlide || !r.newSlide) continue
    ix.toBase.set(r.newSlide, r.oldSlide)
    for (const [o, n] of r.pairs ?? []) ix.shapeToBase.set(`${r.newSlide}|${n}`, o)
    for (const s of r.shapes) {
      if (s.kind === 'changed') ix.changed.add(`${r.oldSlide}|${s.oldId}`)
      else if (s.kind === 'removed') ix.removed.add(`${r.oldSlide}|${s.id}`)
      else ix.added.add(`${r.newSlide}|${s.id}`)
    }
  }
  return ix
}

const whose = (mine: boolean, theirs: boolean): Origin => (mine && theirs ? 'both' : mine ? 'mine' : theirs ? 'theirs' : 'both')

/** A base slide's row changed on a side (anything on it, or its place). */
const slideChanged = (r: SlideDiff | undefined) => !!r && r.status === 'changed'

/**
 * Whose change each review item is. `diff`: mine → theirs (the review's); `mine`: base → mine;
 * `theirs`: base → theirs. Keys as review.ts makes them.
 */
export function classify(diff: DeckDiff, mine: DeckDiff, theirs: DeckDiff): Record<string, Origin> {
  const M = index(mine), T = index(theirs)
  const out: Record<string, Origin> = {}
  for (const r of diff.rows) {
    const items = rowItems(r)
    if (!items.length) continue
    // The row's slide in the base, as each side has it.
    const bm = r.oldSlide ? M.toBase.get(r.oldSlide) : undefined
    const bt = r.newSlide ? T.toBase.get(r.newSlide) : undefined
    for (const i of items) out[i.key] = itemOrigin(i, r, bm, bt, M, T)
  }
  return out
}

function itemOrigin(i: ReviewItem, r: SlideDiff, bm: string | undefined, bt: string | undefined, M: SideIndex, T: SideIndex): Origin {
  switch (i.kind) {
    case 'slide-added': {
      // Only in theirs: new there, or a base slide gone from mine.
      if (!bt) return 'theirs'
      if (M.row.get(bt)?.status !== 'removed') return 'both' // (mine has it, paired differently)
      return slideChanged(T.row.get(bt)) ? 'both' : 'mine' // you deleted it — and they edited it?
    }
    case 'slide-removed': {
      if (!bm) return 'mine'
      if (T.row.get(bm)?.status !== 'removed') return 'both'
      return slideChanged(M.row.get(bm)) ? 'both' : 'theirs'
    }
    case 'slide-moved': {
      if (!bm || bm !== bt) return 'both'
      const a = M.row.get(bm)?.movedFrom != null, b = T.row.get(bm)?.movedFrom != null
      // Neither moved it in its own right: the order around it changed — yours stays.
      return a || b ? whose(a, b) : 'mine'
    }
    case 'props':
    case 'notes': {
      if (!bm || bm !== bt) return 'both'
      const f = i.kind === 'props' ? (x?: SlideDiff) => !!x?.props : (x?: SlideDiff) => !!x?.notes
      return whose(f(M.row.get(bm)), f(T.row.get(bt)))
    }
    case 'comment': {
      if (!bm || bm !== bt) return 'both'
      const has = (x?: SlideDiff) => !!x?.comments?.some((c) => c.id === i.comment!.id)
      return whose(has(M.row.get(bm)), has(T.row.get(bt)))
    }
    case 'shape': {
      const s = i.shape!
      if (s.kind === 'added') {
        // Only in theirs: added there, or a base shape you deleted.
        const b = T.shapeToBase.get(`${r.newSlide}|${s.id}`)
        if (!b || !bt) return 'theirs'
        if (!M.removed.has(`${bt}|${b}`)) return 'both'
        return T.changed.has(`${bt}|${b}`) ? 'both' : 'mine'
      }
      if (s.kind === 'removed') {
        const b = M.shapeToBase.get(`${r.oldSlide}|${s.id}`)
        if (!b || !bm) return 'mine'
        if (!T.removed.has(`${bm}|${b}`)) return 'both'
        return M.changed.has(`${bm}|${b}`) ? 'both' : 'theirs'
      }
      const b1 = M.shapeToBase.get(`${r.oldSlide}|${s.oldId}`)
      const b2 = T.shapeToBase.get(`${r.newSlide}|${s.id}`)
      if (!b1 || !b2 || b1 !== b2 || !bm || bm !== bt) return 'both'
      return whose(M.changed.has(`${bm}|${b1}`), T.changed.has(`${bt}|${b2}`))
    }
  }
}

/** The decisions the origins call for: theirs taken, yours kept, conflicts left open. */
export function originDecisions(origins: Record<string, Origin>): Decisions {
  const out: Decisions = {}
  for (const [k, o] of Object.entries(origins)) {
    const d: Decision | undefined = o === 'theirs' ? 'accept' : o === 'mine' ? 'reject' : undefined
    if (d) out[k] = d
  }
  return out
}

/** How many items of each origin. */
export function originCounts(origins: Record<string, Origin>, keys: string[]) {
  const c = { theirs: 0, mine: 0, both: 0 }
  for (const k of keys) {
    const o = origins[k]
    if (o) c[o]++
  }
  return c
}

/** The origin a group of items shows (a summary line, a slide): one, or 'both' if any conflict, else mixed. */
export function groupOrigin(origins: Record<string, Origin>, keys: string[]): Origin | 'mixed' | undefined {
  const os = new Set(keys.map((k) => origins[k]).filter(Boolean))
  if (!os.size) return undefined
  if (os.has('both')) return 'both'
  return os.size === 1 ? [...os][0] : 'mixed'
}

/** The rows (by key) that hold a conflict, in the review's order. */
export function conflictRows(diff: DeckDiff, origins: Record<string, Origin>): string[] {
  return diff.rows.filter((r) => rowItems(r).some((i) => origins[i.key] === 'both')).map(rowKey)
}
