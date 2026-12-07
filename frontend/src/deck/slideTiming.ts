/**
 * A slide's animations (`p:timing`) carried along when the slide is pasted into another deck. There
 * the slide is rebuilt — a new slide, the shapes pasted onto it with new ids — so its timing is
 * taken with the copy, its shape references (`spid`) renumbered to the pasted shapes, and set on the
 * new slide. (Pasting within a deck duplicates the slide whole, timing included.)
 */

import type { PresentationData } from '@diceui/pptx-core'

const P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const kids = (el: Element) => [...el.children]

/** A slide's `p:timing`, as XML (null: no animations). */
export function timingOf(slideXml: string | undefined): string | null {
  if (!slideXml || !slideXml.includes('timing')) return null
  const doc = new DOMParser().parseFromString(slideXml, 'application/xml')
  const t = kids(doc.documentElement).find((c) => c.localName === 'timing')
  return t ? new XMLSerializer().serializeToString(t) : null
}

/** The `cNvPr` id of a copied shape's XML (copyNodes keeps the source's). */
export function shapeIdOf(nodeXml: string): string | null {
  return /<(?:\w+:)?cNvPr\b[^>]*\bid="(\d+)"/.exec(nodeXml)?.[1] ?? null
}

/** The timing with its shape references renumbered (`ids`: old id → new id; others are left — dropped on save). */
export function remapTiming(timing: string, ids: Map<string, string>): string {
  return timing.replace(/(\bspid=")(\d+)(")/g, (all, a: string, id: string, b: string) => (ids.has(id) ? `${a}${ids.get(id)}${b}` : all))
}

/**
 * Set a slide's timing (replacing any it has) in its live XML, where the schema puts it — after
 * `p:cSld`, `p:clrMapOvr`, `p:transition`, before `p:extLst`. Returns the undo.
 */
export function setTiming(pres: PresentationData, slideId: string, timing: string): () => void {
  const pkg = pres.sourcePackage
  const root = pkg?.getXmlRoot(slideId)?.element as Element | null | undefined
  if (!pkg || !root) throw new Error(`slide part "${slideId}" isn't loaded`)
  const parsed = new DOMParser().parseFromString(timing, 'application/xml').documentElement
  if (parsed.localName !== 'timing' || parsed.getElementsByTagName('parsererror').length) throw new Error('not a slide timing')
  const node = root.ownerDocument.importNode(parsed, true) as Element
  const old = kids(root).find((c) => c.localName === 'timing' && c.namespaceURI === P) ?? null
  if (old) root.replaceChild(node, old)
  else root.insertBefore(node, kids(root).find((c) => c.localName === 'extLst') ?? null)
  pkg.markDirty(slideId)
  return () => {
    if (old) root.replaceChild(old, node)
    else node.remove()
    pkg.markDirty(slideId)
  }
}
