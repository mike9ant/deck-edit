/**
 * A slide's build steps, from its animations (`p:timing`): what appears or goes away on each click.
 *
 * PowerPoint keeps a slide's main animation sequence as nested `p:par` groups; each effect is a
 * `p:cTn` with a `presetClass` (entr / exit / emph / path) and a `nodeType` saying when it starts —
 * on a click (`clickEffect`), with the effect before it (`withEffect`), or after it (`afterEffect`,
 * maybe with a delay). Its behaviours target a shape (`p:spTgt spid`, the shape's `cNvPr` id) or some
 * of its paragraphs (`p:txEl/p:pRg`). Timed effects belong to the click they follow; effects before
 * the first click run when the slide appears (click 0). Emphasis and motion paths take a click but
 * don't change what's shown. Triggered sequences (on clicking a shape) are left out.
 */

export type EffectKind = 'entr' | 'exit' | 'emph' | 'path' | 'other'

export interface BuildEffect {
  /** The shape (its `cNvPr` id, as `data-pptx-node-id` in the render). */
  spid: string
  /** Paragraphs of its text it's about (first and last index), or the whole shape. */
  paras?: [number, number]
  kind: EffectKind
  /** The click it happens on (0: as the slide appears). */
  click: number
  trigger: 'click' | 'with' | 'after'
}

export interface SlideBuild {
  /** How many clicks the slide takes (steps: 0 … clicks). */
  clicks: number
  effects: BuildEffect[]
}

const KINDS = new Set(['entr', 'exit', 'emph', 'path'])
const kids = (el: Element, name: string) => [...el.children].filter((c) => c.localName === name)
const kid = (el: Element | undefined, name: string) => (el ? kids(el, name)[0] : undefined)

/** The slide's build steps, or null when it has no animations (or they can't be read). */
export function readBuild(slideXml: string): SlideBuild | null {
  if (!slideXml.includes('timing')) return null
  const doc = new DOMParser().parseFromString(slideXml, 'application/xml')
  if (doc.getElementsByTagName('parsererror').length) return null
  const timing = [...doc.documentElement.children].find((c) => c.localName === 'timing')
  if (!timing) return null
  // The main sequence: the `p:seq` whose `p:cTn` is nodeType="mainSeq".
  const main = [...timing.getElementsByTagNameNS('*', 'seq')].find((s) => kid(s, 'cTn')?.getAttribute('nodeType') === 'mainSeq')
  if (!main) return null
  const effects: BuildEffect[] = []
  let clicks = 0
  // Its groups: one per click (waiting for it: delay="indefinite"), or effects that run on their own
  // (before the first click: as the slide appears). The group decides, not its first effect's
  // nodeType — a group whose click effect was removed is still a click.
  const groups = kids(kid(kid(main, 'cTn'), 'childTnLst') ?? main, 'par')
  for (const group of groups) {
    const waits = kid(kid(kid(group, 'cTn'), 'stCondLst'), 'cond')?.getAttribute('delay') === 'indefinite'
    if (waits) clicks++
    for (const ctn of group.getElementsByTagNameNS('*', 'cTn')) {
      const preset = ctn.getAttribute('presetClass')
      if (preset) addEffect(ctn, preset, clicks)
    }
  }
  return effects.length ? { clicks, effects } : null

  function addEffect(ctn: Element, preset: string, click: number) {
    const nodeType = ctn.getAttribute('nodeType')
    const trigger = nodeType === 'withEffect' ? 'with' : nodeType === 'afterEffect' ? 'after' : 'click'
    const kind = (KINDS.has(preset) ? preset : 'other') as EffectKind
    // Its targets (each behaviour names one; usually all the same).
    const seen = new Set<string>()
    for (const tgt of ctn.getElementsByTagNameNS('*', 'spTgt')) {
      const spid = tgt.getAttribute('spid')
      if (!spid) continue
      const rg = kid(kid(tgt, 'txEl'), 'pRg')
      const st = rg ? Number(rg.getAttribute('st')) : NaN
      const end = rg ? Number(rg.getAttribute('end')) : NaN
      const paras: [number, number] | undefined = Number.isFinite(st) && Number.isFinite(end) ? [st, end] : undefined
      const key = `${spid}:${paras?.join('-') ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      effects.push({ spid, paras, kind, click, trigger })
    }
  }
}

/**
 * The build without effects on shapes that aren't on the slide (`ids`: its shapes' ids) — a shape
 * deleted since; its animations go when the deck is saved (packageHygiene pruneAnimations). A click
 * left with no effect goes, and the clicks after it move up. Null if nothing's left.
 */
export function onlyShapes(build: SlideBuild, ids: Set<string>): SlideBuild | null {
  const effects = build.effects.filter((e) => ids.has(e.spid))
  if (effects.length === build.effects.length) return build
  const kept = [...new Set(effects.map((e) => e.click).filter((c) => c > 0))].sort((a, b) => a - b)
  const renumber = new Map(kept.map((c, i) => [c, i + 1]))
  const out = effects.map((e) => ({ ...e, click: e.click && renumber.get(e.click)! }))
  return out.length ? { clicks: kept.length, effects: out } : null
}

/** What isn't shown after `step` clicks: whole shapes, and paragraphs of shapes (by index). */
export interface BuildState {
  hidden: Set<string>
  hiddenParas: Map<string, Set<number>>
}

/**
 * What's hidden after `step` clicks. Something whose first entrance / exit is an entrance starts
 * hidden; then, up to that click, each entrance shows it and each exit hides it.
 */
export function buildState(build: SlideBuild, step: number): BuildState {
  // Per thing (a shape, or one paragraph of a shape): its entrances and exits, in order.
  const changes = new Map<string, { spid: string; para?: number; list: BuildEffect[] }>()
  for (const e of build.effects) {
    if (e.kind !== 'entr' && e.kind !== 'exit') continue
    const keys = e.paras ? range(e.paras[0], e.paras[1]).map((p) => ({ key: `${e.spid}#${p}`, para: p })) : [{ key: e.spid, para: undefined }]
    for (const { key, para } of keys) {
      let c = changes.get(key)
      if (!c) changes.set(key, (c = { spid: e.spid, para, list: [] }))
      c.list.push(e)
    }
  }
  const hidden = new Set<string>()
  const hiddenParas = new Map<string, Set<number>>()
  for (const { spid, para, list } of changes.values()) {
    let shown = list[0].kind !== 'entr'
    for (const e of list) if (e.click <= step) shown = e.kind === 'entr'
    if (shown) continue
    if (para == null) hidden.add(spid)
    else {
      let s = hiddenParas.get(spid)
      if (!s) hiddenParas.set(spid, (s = new Set()))
      s.add(para)
    }
  }
  return { hidden, hiddenParas }
}

const range = (a: number, b: number) => Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => a + i)

/** The clicks something is animated on, for its badge: "1", "2, 4", "1–3". */
export function clickLabel(clicks: number[]): string {
  const u = [...new Set(clicks)].sort((a, b) => a - b)
  if (u.length > 2 && u.every((c, i) => i === 0 || c === u[i - 1] + 1)) return `${u[0]}–${u[u.length - 1]}`
  return u.join(', ')
}

/**
 * The badges for a slide: for each shape, the clicks it's animated on — per paragraph where its text
 * builds paragraph by paragraph (`para`), else for the whole shape.
 */
export function buildBadges(build: SlideBuild): { spid: string; para?: number; label: string; clicks: number[] }[] {
  const by = new Map<string, { spid: string; para?: number; clicks: number[] }>()
  for (const e of build.effects) {
    const paras = e.paras ? range(e.paras[0], e.paras[1]) : [undefined]
    for (const para of paras) {
      const key = `${e.spid}#${para ?? ''}`
      let b = by.get(key)
      if (!b) by.set(key, (b = { spid: e.spid, para, clicks: [] }))
      b.clicks.push(e.click)
    }
  }
  return [...by.values()].map((b) => ({ spid: b.spid, para: b.para, label: clickLabel(b.clicks), clicks: [...new Set(b.clicks)] }))
}
