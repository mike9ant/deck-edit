/**
 * Build steps in the slide view (see buildSteps.ts): a slide with animations gets a step control under
 * it — "All" (everything, for editing; the default), "Start" (as the slide appears), "Click 1 of 4"…
 * — and, at a step, what isn't shown yet (or any more) is faded, or hidden altogether (a setting).
 * Small badges give each animated shape (or paragraph, for text that builds bullet by bullet) the
 * clicks it's animated on. The settings are remembered.
 */

import { useEffect, useState } from 'react'
import { create } from 'zustand'
import { ChevronLeft, ChevronRight, Eye, EyeOff, Hash, Play, Square } from 'lucide-react'
import clsx from 'clsx'
import type { PresentationData, SlideData } from '@diceui/pptx-core'
import { onlyShapes, readBuild, type BuildState, type SlideBuild } from './buildSteps'

// ── reading a slide's build, by version ──────────────────────────────────

/** Per deck and slide: the build read at a version of the slide. */
const builds = new Map<string, { version: number; build: SlideBuild | null }>()

export async function readSlideBuild(deckKey: string, pres: PresentationData, slide: SlideData, version: number): Promise<SlideBuild | null> {
  const key = `${deckKey}|${slide.id}`
  const hit = builds.get(key)
  if (hit && hit.version === version) return hit.build
  const xml = await pres.sourcePackage?.readText(slide.id)
  const read = xml ? readBuild(xml) : null
  // Only the shapes on the slide now (a deleted shape's effects stay in the XML until it's saved).
  const build = read && onlyShapes(read, shapeIds(slide.nodes))
  builds.set(key, { version, build })
  return build
}

/** The ids of a slide's shapes, those in groups too. */
function shapeIds(nodes: SlideData['nodes'], out = new Set<string>()): Set<string> {
  for (const n of nodes) {
    out.add(n.id)
    const children = (n as { children?: SlideData['nodes'] }).children
    if (children) shapeIds(children, out)
  }
  return out
}

/** The slide's build steps (null: no animations; undefined: not read yet), kept up to date as the slide changes. */
export function useSlideBuild(deckKey: string, pres: PresentationData, slide: SlideData, version: number): SlideBuild | null | undefined {
  const cached = builds.get(`${deckKey}|${slide.id}`)
  const [build, setBuild] = useState<{ for: string; build: SlideBuild | null } | null>(null)
  const id = `${deckKey}|${slide.id}|${version}`
  useEffect(() => {
    let live = true
    void readSlideBuild(deckKey, pres, slide, version).then((b) => live && setBuild({ for: id, build: b }))
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])
  if (build?.for === id) return build.build
  // Until read: what was read at this version (or the slide's last one, to avoid a flicker).
  return cached ? cached.build : undefined
}

// ── stepping through the deck ────────────────────────────────────────────

/**
 * Stepping through a deck, as when presenting: forward goes to the slide's next click, and after its
 * last click to the next slide (at Start); back to the previous click, and from Start to the previous
 * slide at its last click. Per deck: the step and the slide it's on ('last': that slide's last click,
 * once its build is read). None: not stepping — slides show everything ("All").
 */
interface StepThrough {
  decks: Record<string, { step: number | 'last'; slide: number } | undefined>
  set(deckKey: string, at: { step: number | 'last'; slide: number } | undefined): void
}
export const useStepThrough = create<StepThrough>((set) => ({
  decks: {},
  set: (deckKey, at) => set((s) => ({ decks: { ...s.decks, [deckKey]: at } })),
}))

/** The toolbar's Step through button: start stepping on the slide in view (at Start), or stop. */
export function StepThroughButton({ deckKey, slideIndex }: { deckKey: string; slideIndex: number }) {
  const on = useStepThrough((s) => !!s.decks[deckKey])
  return (
    <button
      className={clsx('tool-btn', on && 'bg-accent-soft text-accent')}
      aria-pressed={on}
      data-step-through=""
      title={on ? 'Stop stepping: show every slide whole again (Esc)' : 'Step through the slides click by click, as when presenting (→ / Space: next, ←: back, Esc: stop)'}
      onClick={() => useStepThrough.getState().set(deckKey, on ? undefined : { step: 0, slide: slideIndex })}
    >
      {on ? <Square size={12} /> : <Play size={13} />} <span className="tb-label">{on ? 'Stop stepping' : 'Step through'}</span>
    </button>
  )
}

// ── settings ─────────────────────────────────────────────────────────────

const LS = 'deckedit-build-view'
interface BuildViewSettings {
  /** At a step, what isn't shown: faded (still editable) or hidden. */
  hide: boolean
  /** The click-number badges. */
  badges: boolean
  set(s: Partial<Pick<BuildViewSettings, 'hide' | 'badges'>>): void
}
const saved = (() => {
  try { return JSON.parse(globalThis.localStorage?.getItem(LS) ?? '{}') as Partial<BuildViewSettings> } catch { return {} }
})()
export const useBuildView = create<BuildViewSettings>((set, get) => ({
  hide: saved.hide ?? false,
  badges: saved.badges ?? true,
  set(s) {
    set(s)
    const { hide, badges } = get()
    globalThis.localStorage?.setItem(LS, JSON.stringify({ hide, badges }))
  },
}))

// ── on the rendered slide ────────────────────────────────────────────────

const ATTR = 'data-build-hidden'

/** Mark what isn't shown at the step (`state`; null: everything shown). */
export function applyBuildState(root: HTMLElement, state: BuildState | null) {
  for (const el of root.querySelectorAll(`[${ATTR}]`)) el.removeAttribute(ATTR)
  if (!state) return
  const shape = (spid: string) => root.querySelector<HTMLElement>(`[data-pptx-node-id="${CSS.escape(spid)}"]`)
  for (const spid of state.hidden) shape(spid)?.setAttribute(ATTR, '')
  for (const [spid, paras] of state.hiddenParas) {
    const el = shape(spid)
    if (!el) continue
    for (const p of paras) el.querySelector(`[data-pptx-p="${p}"]`)?.setAttribute(ATTR, '')
  }
}

export interface BadgeSpot {
  key: string
  left: number
  top: number
  label: string
  clicks: number[]
}

/** Where each badge goes, relative to the stage: a shape's at its top-left corner, a paragraph's left of it. */
export function badgeSpots(root: HTMLElement, stage: HTMLElement, badges: { spid: string; para?: number; label: string; clicks: number[] }[]): BadgeSpot[] {
  const s = stage.getBoundingClientRect()
  const out: BadgeSpot[] = []
  for (const b of badges) {
    const shape = root.querySelector<HTMLElement>(`[data-pptx-node-id="${CSS.escape(b.spid)}"]`)
    const el = b.para != null ? shape?.querySelector<HTMLElement>(`[data-pptx-p="${b.para}"]`) : shape
    if (!el) continue
    const r = el.getBoundingClientRect()
    if (!r.width && !r.height) continue
    out.push(b.para != null
      ? { key: `${b.spid}#${b.para}`, left: r.left - s.left - 20, top: r.top - s.top + Math.min(r.height, 22) / 2 - 8, label: b.label, clicks: b.clicks }
      : { key: b.spid, left: r.left - s.left - 8, top: r.top - s.top - 8, label: b.label, clicks: b.clicks })
  }
  return out
}

/** The badges, over the slide (those animated on the click in view stand out). */
export function BuildBadges({ spots, step }: { spots: BadgeSpot[]; step: number | null }) {
  return (
    <div className="pointer-events-none absolute inset-0" data-build-badges="">
      {spots.map((b) => (
        <span
          key={b.key}
          className={clsx(
            'absolute flex h-4 min-w-4 items-center justify-center whitespace-nowrap rounded-full px-1 text-[10px] font-semibold leading-none shadow-sm ring-1',
            step != null && b.clicks.includes(step) ? 'bg-accent text-white ring-accent' : 'bg-amber-100 text-amber-950 ring-amber-400/80',
          )}
          style={{ left: b.left, top: b.top }}
          title={`Animated on click ${b.label}`}
        >
          {b.label}
        </span>
      ))}
    </div>
  )
}

/**
 * The step control under the slide: ‹ Click 2 of 4 › · All, and the two settings. Stepping, it's on
 * every slide (one without animations: just "Slide 6"); ‹ › go on to the previous / next slide at
 * either end of a slide's clicks.
 */
export function BuildControl({ build, step, slideNo, slides, onPrev, onNext, onAll }: {
  build: SlideBuild | null
  /** The step in view; null: not stepping (everything shown). */
  step: number | null
  slideNo: number
  slides: number
  onPrev(): void
  onNext(): void
  onAll(): void
}) {
  const { hide, badges, set } = useBuildView()
  const n = build?.clicks ?? 0
  const clicks = `${n} click${n === 1 ? '' : 's'}`
  const label = !n ? `Slide ${slideNo}` : step == null ? `All · ${clicks}` : step === 0 ? `Start · ${clicks}` : `Click ${step} of ${n}`
  const prevSlide = step != null && step === 0
  const nextSlide = step != null && step >= n
  return (
    <div
      data-build-control=""
      className="absolute bottom-0.5 left-1/2 z-10 flex h-[22px] -translate-x-1/2 items-center gap-0.5 rounded-full border border-hair bg-white/95 px-1 text-[11px] text-ink-2 shadow-sm"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <button
        className="icon-btn h-[18px] w-[18px]"
        title={step == null ? 'The last click (steps through the slides from here)' : prevSlide ? `The previous slide${slideNo > 1 ? ` (${slideNo - 1}), at its last click` : ''} (←)` : 'Back a click (←)'}
        disabled={prevSlide && slideNo <= 1}
        onClick={onPrev}
      >
        <ChevronLeft size={13} />
      </button>
      <span className="min-w-[78px] px-0.5 text-center tabular-nums" title="What the audience sees after this many clicks (animations' timing isn't played)">{label}</span>
      <button
        className="icon-btn h-[18px] w-[18px]"
        title={step == null ? 'As the slide appears, then click by click — and on through the slides (→)' : nextSlide ? `The next slide${slideNo < slides ? ` (${slideNo + 1})` : ''} (→)` : 'The next click (→)'}
        disabled={nextSlide && slideNo >= slides}
        onClick={onNext}
      >
        <ChevronRight size={13} />
      </button>
      <button
        className={clsx('rounded-full px-1.5 leading-[16px]', step == null ? 'bg-ink text-white' : 'hover:bg-black/5')}
        title={step == null ? 'Everything, as for editing' : 'Stop stepping: everything, as for editing (Esc)'}
        onClick={onAll}
      >
        All
      </button>
      <span className="mx-0.5 h-3 w-px bg-hair" />
      <button
        className={clsx('icon-btn h-[18px] w-[18px]', hide && 'text-accent')}
        title={hide ? 'At a step, what isn\'t shown is hidden — click to fade it instead (still editable)' : 'At a step, what isn\'t shown is faded (still editable) — click to hide it'}
        aria-pressed={hide}
        onClick={() => set({ hide: !hide })}
      >
        {hide ? <EyeOff size={12} /> : <Eye size={12} />}
      </button>
      <button
        className={clsx('icon-btn h-[18px] w-[18px]', badges && 'text-accent')}
        title={badges ? 'Hide the click numbers on animated shapes' : 'Show the click numbers on animated shapes'}
        aria-pressed={badges}
        onClick={() => set({ badges: !badges })}
      >
        <Hash size={12} />
      </button>
    </div>
  )
}
