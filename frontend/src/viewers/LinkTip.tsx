/**
 * Following a link in a formatted Markdown view: hovering a link shows a small button under it
 * ("Go to section", "Open file", "Open in browser") with where it leads. A plain click on a link
 * still edits its text; the button (or ⌘-click) follows it — see `followLink` for where to.
 */

import { useEffect, useRef, useState } from 'react'
import { ArrowDownToLine, ExternalLink, FileText } from 'lucide-react'

/** What a link points at: a heading of this file, a project file, or the web (or mail…). */
export function linkKind(href: string): 'section' | 'file' | 'web' {
  if (href.startsWith('#')) return 'section'
  return /^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('file:') ? 'web' : 'file'
}

/**
 * A link written in the file at `from` as a project path (with its `#…`): relative to that file's
 * folder (`/…`: to the project's), `#…` alone being in the file itself.
 */
export function resolveLink(from: string, href: string): string {
  if (href.startsWith('#')) return from + href
  const hash = href.indexOf('#')
  const path = hash >= 0 ? href.slice(0, hash) : href
  const frag = hash >= 0 ? href.slice(hash) : ''
  const parts = path.startsWith('/') ? [] : from.split('/').slice(0, -1)
  for (const seg of path.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return parts.join('/') + frag
}

/**
 * The hover button for links inside an element: spread `handlers` on it, render `tip`. `follow` is
 * given the link's href as written (without it, only web links are followed — in the browser).
 */
export function useLinkTip(follow?: (href: string) => void) {
  const [tip, setTip] = useState<{ href: string; left: number; top: number } | null>(null)
  const timer = useRef<number | undefined>(undefined)
  const cancel = () => window.clearTimeout(timer.current)
  const hideSoon = () => {
    cancel()
    timer.current = window.setTimeout(() => setTip(null), 300)
  }
  useEffect(() => cancel, [])
  // Scrolling moves the link from under the button: it goes.
  useEffect(() => {
    if (!tip) return
    const off = () => setTip(null)
    window.addEventListener('scroll', off, true)
    return () => window.removeEventListener('scroll', off, true)
  }, [tip])

  const go = (href: string) => {
    setTip(null)
    if (follow) follow(href)
    else if (linkKind(href) === 'web') window.open(href, '_blank', 'noopener')
  }
  const anchor = (t: EventTarget | null) => (t instanceof Element ? t.closest<HTMLAnchorElement>('a[href]') : null)

  const handlers = {
    onMouseOver(e: React.MouseEvent<HTMLElement>) {
      const a = anchor(e.target)
      if (!a || !e.currentTarget.contains(a) || e.buttons) return
      cancel()
      // Under the line of the link the pointer is on (a link can wrap).
      const rects = [...a.getClientRects()]
      const r = rects.find((x) => e.clientY >= x.top && e.clientY <= x.bottom) ?? rects[0] ?? a.getBoundingClientRect()
      const href = a.getAttribute('href')!
      setTip((t) => (t?.href === href && Math.abs(t.top - r.bottom - 6) < 1 ? t : { href, left: r.left, top: r.bottom + 6 }))
    },
    onMouseOut(e: React.MouseEvent<HTMLElement>) {
      const a = anchor(e.target)
      if (a && !(e.relatedTarget instanceof Node && a.contains(e.relatedTarget))) hideSoon()
    },
  }

  const kind = tip && linkKind(tip.href)
  const el = tip && (
    <div
      data-link-tip=""
      className="fixed z-40 flex max-w-sm items-center gap-1 rounded-md border border-hair bg-white p-0.5 pr-1.5 text-[11px] shadow-lg"
      style={{ left: Math.max(4, Math.min(tip.left, window.innerWidth - 260)), top: tip.top }}
      onMouseEnter={cancel}
      onMouseLeave={hideSoon}
      onMouseDown={(e) => e.preventDefault() /* keep the focus and selection */}
    >
      <button className="tool-btn h-5 gap-1 px-1.5 text-[11px] font-medium text-accent" title={`Follow the link (⌘-click it): ${tip.href}`} onClick={() => go(tip.href)}>
        {kind === 'section' ? <><ArrowDownToLine size={12} /> Go to section</> : kind === 'file' ? <><FileText size={12} /> Open file</> : <><ExternalLink size={12} /> Open in browser</>}
      </button>
      <span className="min-w-0 truncate text-ink-3">{tip.href}</span>
    </div>
  )
  /** Follow a link (as written). */
  return { handlers, tip: el, go }
}

/** The link a click landed on (its href as written), or null. */
export const clickedLink = (e: React.MouseEvent) => (e.target instanceof Element ? e.target.closest('a[href]')?.getAttribute('href') ?? null : null)
