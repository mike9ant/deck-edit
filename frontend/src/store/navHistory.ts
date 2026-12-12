/**
 * Back / forward through where you've been, as in a browser: the files you looked at, and in a deck
 * the slide (‹ › beside the tabs, the mouse's back / forward buttons, ⌃- / ⌃⇧- on a Mac, Alt+← / →
 * elsewhere). A place is recorded once you've stayed on it a moment — stepping through slides with
 * the arrow keys records where you stop, not every slide on the way. Going back opens the file at
 * that slide (useReveal.goTo, as a chat link does); the places in between aren't recorded meanwhile.
 * Per project: switching projects starts afresh.
 */

import { create } from 'zustand'
import { useApp, docKind } from './appStore'
import { useReveal } from './revealStore'
import { deckKey, useDecks } from '../deck/deckStore'
import { isMac } from '../shortcutLabels'

export interface Place {
  path: string
  /** A deck's slide (1-based). */
  slide?: number
}

const SETTLE_MS = 600
const MAX = 100
/** How long going to a place may take (a deck loading) before what's shown counts as a visit again. */
const ARRIVE_MS = 4000

interface NavState {
  places: Place[]
  /** The place shown, in `places`. */
  at: number
  canBack: boolean
  canForward: boolean
  back(): void
  forward(): void
}

const same = (a: Place | undefined, b: Place | undefined) => !!a && !!b && a.path === b.path && a.slide === b.slide

let going: { to: Place; until: number } | null = null

function go(to: Place) {
  going = { to, until: Date.now() + ARRIVE_MS }
  useReveal.getState().goTo({ path: to.path, slide: to.slide })
}

export const useNav = create<NavState>((set, get) => ({
  places: [],
  at: -1,
  canBack: false,
  canForward: false,
  back() {
    const { places, at } = get()
    if (at <= 0) return
    set({ at: at - 1, canBack: at - 1 > 0, canForward: true })
    go(places[at - 1])
  },
  forward() {
    const { places, at } = get()
    if (at >= places.length - 1) return
    set({ at: at + 1, canBack: true, canForward: at + 1 < places.length - 1 })
    go(places[at + 1])
  },
}))

/** Where you are now: the active file, and its slide if it's a deck. */
function here(): Place | null {
  const { activePath, projectId } = useApp.getState()
  if (!activePath || !projectId) return null
  if (docKind(activePath) !== 'pptx') return { path: activePath }
  const s = useDecks.getState().sessions[deckKey(projectId, activePath)]
  return s?.pres ? { path: activePath, slide: s.slideIndex + 1 } : null // (a deck still loading: once it shows)
}

function record() {
  const place = here()
  if (!place) return
  if (going) {
    // On the way to a place from back / forward: arriving there isn't a new visit, nor is what shows meanwhile.
    if (same(place, going.to)) return void (going = null)
    if (Date.now() < going.until) return
    going = null
  }
  const { places, at } = useNav.getState()
  if (same(places[at], place)) return
  const next = [...places.slice(0, at + 1), place].slice(-MAX)
  useNav.setState({ places: next, at: next.length - 1, canBack: next.length > 1, canForward: false })
}

let timer: ReturnType<typeof setTimeout> | undefined
const settle = () => {
  clearTimeout(timer)
  timer = setTimeout(record, SETTLE_MS)
}

/** Start recording (once, at startup). */
export function startNavHistory() {
  let pid = useApp.getState().projectId
  let path = useApp.getState().activePath
  useApp.subscribe((s) => {
    if (s.projectId !== pid) {
      pid = s.projectId
      useNav.setState({ places: [], at: -1, canBack: false, canForward: false })
      going = null
    }
    if (s.activePath !== path) {
      path = s.activePath
      settle()
    }
  })
  let slide: number | undefined
  useDecks.subscribe((s) => {
    const { projectId, activePath } = useApp.getState()
    const cur = projectId && activePath ? s.sessions[deckKey(projectId, activePath)] : undefined
    const n = cur?.pres ? cur.slideIndex : undefined
    if (n !== slide) {
      slide = n
      settle()
    }
  })
  settle()
  // The mouse's back / forward buttons, and the keys.
  window.addEventListener('mouseup', (e) => {
    if (e.button === 3) { e.preventDefault(); useNav.getState().back() }
    else if (e.button === 4) { e.preventDefault(); useNav.getState().forward() }
  })
  window.addEventListener('keydown', (e) => {
    const back = isMac ? e.ctrlKey && !e.metaKey && !e.altKey && e.key === '-' && !e.shiftKey : e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowLeft'
    const fwd = isMac ? e.ctrlKey && !e.metaKey && !e.altKey && (e.key === '_' || (e.key === '-' && e.shiftKey)) : e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowRight'
    if (!back && !fwd) return
    e.preventDefault()
    if (back) useNav.getState().back()
    else useNav.getState().forward()
  })
}

/** The shortcuts, for the buttons' tooltips. */
export const NAV_KEYS = isMac ? { back: '⌃-', forward: '⌃⇧-' } : { back: 'Alt+←', forward: 'Alt+→' }
