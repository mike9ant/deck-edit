/** Finding quoted text in rendered DOM (to highlight the text a note is about). */

/** The rendered text nodes under `root`, and their text joined. */
function textOf(root: HTMLElement): { nodes: Text[]; all: string } {
  const nodes: Text[] = []
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let n = w.nextNode() as Text | null; n; n = w.nextNode() as Text | null) nodes.push(n)
  return { nodes, all: nodes.map((n) => n.data).join('') }
}

/** Every start of `q` in `s` (at most `max`), first to last. */
function occurrences(s: string, q: string, max: number): number[] {
  const out: number[] = []
  for (let i = q ? s.indexOf(q) : -1; i >= 0 && out.length < max; i = s.indexOf(q, i + 1)) out.push(i)
  return out
}

/**
 * Where `text` occurs in `all` (at most `max` places): exactly; else without the Markdown markup a
 * quote from the source may carry; else ignoring whitespace (a quote selected in one view may have a
 * space where the rendered text has a line break — a paragraph written over several source lines —
 * or nothing at all, between blocks).
 */
function spansOf(all: string, text: string, max: number): [number, number][] {
  const plain = text.replace(/[*_`~]/g, '').replace(/^#+\s*|^>\s*|^[-+]\s+/gm, '')
  for (const q of [text, plain]) {
    const found = occurrences(all, q, max)
    if (found.length) return found.map((i) => [i, i + q.length])
  }
  // Whitespace-blind: match with all whitespace removed, mapped back to positions in `all`.
  const map: number[] = []
  let squeezed = ''
  for (let k = 0; k < all.length; k++) {
    if (!/\s/.test(all[k])) {
      squeezed += all[k]
      map.push(k)
    }
  }
  for (const q of [text, plain].map((s) => s.replace(/\s+/g, ''))) {
    const found = occurrences(squeezed, q, max)
    if (found.length) return found.map((i) => [map[i], map[i + q.length - 1] + 1])
  }
  return []
}

function rangeAt(nodes: Text[], span: [number, number]): Range {
  const at = (pos: number): [Text, number] => {
    let acc = 0
    for (const n of nodes) {
      if (pos <= acc + n.length) return [n, pos - acc]
      acc += n.length
    }
    const last = nodes[nodes.length - 1]
    return [last, last.length]
  }
  const r = document.createRange()
  r.setStart(...at(span[0]))
  r.setEnd(...at(span[1]))
  return r
}

/**
 * A DOM range for `text` in rendered content (matching across text nodes): the first occurrence, or
 * with `fromEnd` the last (in a chat, the text noted is most likely in a later message).
 */
export function domRangeOf(root: HTMLElement, text: string, fromEnd = false): Range | null {
  if (!text) return null
  const { nodes, all } = textOf(root)
  if (!nodes.length) return null
  const spans = spansOf(all, text, fromEnd ? Infinity : 1)
  const span = fromEnd ? spans[spans.length - 1] : spans[0]
  return span ? rangeAt(nodes, span) : null
}

/** DOM ranges for every occurrence of `text` (at most `max`), first to last — to pick the right one of several. */
export function domRangesOf(root: HTMLElement, text: string, max = 20000): Range[] {
  if (!text) return []
  const { nodes, all } = textOf(root)
  return nodes.length ? spansOf(all, text, max).map((s) => rangeAt(nodes, s)) : []
}
