/**
 * Comparing two versions of a Markdown file block by block, for the Formatted view's Changes
 * (MarkdownDiff.tsx). The blocks are what the renderer makes of the file (paragraphs, headings, code
 * blocks, tables, quotes…) with each item of a top-level list a block of its own, so one edited item
 * doesn't mark a whole list. They're lined up like speaker-notes paragraphs (paragraphOpsOf): kept,
 * removed, added, or edited. An edited paragraph, heading or list item shows its changed words in
 * place, an edited code block its changed lines, an edited table its changed rows (words marked in
 * a row edited in part); anything else edited (a table whose columns changed, one kind of block
 * becoming another) shows as the old version removed and the new one added — simple, and right
 * whatever changed inside.
 */

import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import { lcsKeep, paragraphOpsOf, textOps, type Op } from '../deck/deckDiff'

/** The parts of an mdast node used here. */
interface MdNode {
  type: string
  children?: MdNode[]
  value?: string
  depth?: number
  ordered?: boolean | null
  lang?: string | null
  position?: { start: { offset?: number }; end: { offset?: number } }
}

/** A block: its kind (`heading2`, `listItem`, `code`…), its Markdown source, and its text as rendered. */
export interface Block {
  kind: string
  src: string
  text: string
  /** Where it starts in its file's source (an offset). */
  at: number
  /** A code block's language (from its fence), if any. */
  lang?: string | null
  /** A table's rows (the header first): each one's source, where it starts, and its cells' text. */
  rows?: TableRow[]
}

export interface TableRow {
  src: string
  at: number
  cells: string[]
}

/**
 * A row of an edited table, by its index among the old table's rows (`old`) and the new one's
 * (`row`), header included: kept, removed, added, or edited in place (each cell's word diff).
 */
export type TableRowOp =
  | { k: 'same'; old: number; row: number }
  | { k: 'del'; old: number }
  | { k: 'add'; row: number }
  | { k: 'edit'; old: number; row: number; cells: Op[][] }

/** A line of an edited code block: kept, removed or added. */
export interface LineOp {
  k: 'same' | 'add' | 'del'
  t: string
}

/**
 * One row of the comparison. `edit` with `ops`: shown in place, its changed words marked. `code`: an
 * edited code block, line by line.
 */
export type BlockRow =
  | { k: 'same'; block: Block }
  | { k: 'add'; block: Block }
  | { k: 'del'; block: Block }
  | { k: 'edit'; old: Block; block: Block; ops: Op[] }
  | { k: 'code'; old: Block; block: Block; lines: LineOp[] }
  | { k: 'table'; old: Block; block: Block; rows: TableRowOp[] }

const parser = unified().use(remarkParse).use(remarkGfm)

const BLOCKY = new Set(['paragraph', 'heading', 'list', 'listItem', 'code', 'blockquote', 'table', 'tableRow', 'tableCell', 'thematicBreak', 'html'])

/** A node's text as the renderer shows it (pictures have none; blocks are separate words). */
function textOf(n: MdNode): string {
  if (n.type === 'image' || n.type === 'imageReference' || n.type === 'definition') return ''
  if (n.type === 'break') return ' '
  if (n.value != null && !n.children) return n.value
  return (n.children ?? []).map((c) => (BLOCKY.has(c.type) ? ` ${textOf(c)} ` : textOf(c))).join('')
}

/** A file's blocks, and its link reference definitions (each block is rendered with them, so links resolve). */
export function blocksOf(src: string): { blocks: Block[]; defs: string } {
  const root = parser.parse(src) as unknown as MdNode
  const at = (n: MdNode) => n.position?.start.offset ?? 0
  const slice = (n: MdNode) => src.slice(at(n), n.position?.end.offset ?? 0)
  const blocks: Block[] = []
  const defs: string[] = []
  for (const n of root.children ?? []) {
    if (n.type === 'definition') defs.push(slice(n))
    else if (n.type === 'list') for (const item of n.children ?? []) blocks.push({ kind: 'listItem', src: slice(item), text: textOf(item), at: at(item) })
    else if (n.type === 'code') blocks.push({ kind: 'code', src: slice(n), text: n.value ?? '', at: at(n), lang: n.lang ?? null })
    else if (n.type === 'table') {
      const rows = (n.children ?? []).map((r) => ({ src: slice(r), at: at(r), cells: (r.children ?? []).map((c) => squeeze(textOf(c))) }))
      blocks.push({ kind: 'table', src: slice(n), text: textOf(n), at: at(n), rows })
    }
    else blocks.push({ kind: n.type === 'heading' ? `heading${n.depth}` : n.type, src: slice(n), text: textOf(n), at: at(n) })
  }
  return { blocks, defs: defs.join('\n') }
}

/** Kinds whose edits show word by word in place. */
const INLINE = /^(paragraph|heading\d|listItem)$/
const squeeze = (s: string) => s.replace(/\s+/g, ' ').trim()

/** The rows comparing `before` with `after` (blocks lined up by their source: a formatting change counts). */
export function compareBlocks(before: string, after: string): { rows: BlockRow[]; defs: string } {
  const a = blocksOf(before)
  const b = blocksOf(after)
  const rows: BlockRow[] = []
  let i = 0
  let j = 0
  for (const p of paragraphOpsOf(a.blocks.map((x) => squeeze(x.src)), b.blocks.map((x) => squeeze(x.src)))) {
    if (p.k === 'same') rows.push({ k: 'same', block: b.blocks[j++] }), i++
    else if (p.k === 'del') rows.push({ k: 'del', block: a.blocks[i++] })
    else if (p.k === 'add') rows.push({ k: 'add', block: b.blocks[j++] })
    else {
      const old = a.blocks[i++]
      const block = b.blocks[j++]
      const lines = old.kind === 'code' && block.kind === 'code' ? lineOps(old.text, block.text) : null
      const tableRows = old.rows && block.rows ? tableRowOps(old.rows, block.rows) : null
      if (old.kind === block.kind && INLINE.test(block.kind)) rows.push({ k: 'edit', old, block, ops: textOps(old.text, block.text) })
      else if (lines) rows.push({ k: 'code', old, block, lines })
      else if (tableRows) rows.push({ k: 'table', old, block, rows: tableRows })
      else rows.push({ k: 'del', block: old }, { k: 'add', block })
    }
  }
  return { rows, defs: [a.defs, b.defs].filter(Boolean).join('\n') }
}

/**
 * An edited table row by row, lined up like the blocks: a row edited in part shows its changed
 * words in its cells; one rewritten (or with a different number of cells) as the old row removed and
 * the new one added. Null when the columns changed (then the whole table shows as removed + added).
 */
export function tableRowOps(a: TableRow[], b: TableRow[]): TableRowOp[] | null {
  if (!a.length || !b.length || a[0].cells.length !== b[0].cells.length) return null
  const out: TableRowOp[] = []
  let i = 0
  let j = 0
  for (const p of paragraphOpsOf(a.map((r) => squeeze(r.src)), b.map((r) => squeeze(r.src)))) {
    if (p.k === 'same') out.push({ k: 'same', old: i++, row: j++ })
    else if (p.k === 'del') out.push({ k: 'del', old: i++ })
    else if (p.k === 'add') out.push({ k: 'add', row: j++ })
    else {
      const o = a[i]
      const n = b[j]
      if (o.cells.length === n.cells.length) out.push({ k: 'edit', old: i, row: j, cells: n.cells.map((c, k) => textOps(o.cells[k], c)) })
      else out.push({ k: 'del', old: i }, { k: 'add', row: j })
      i++
      j++
    }
  }
  return out
}

/**
 * Line diff of two texts (code): every line of both in order, kept, removed or added — at each
 * change the removed lines first, then the added ones. Null when too big to work out.
 */
export function lineOps(a: string, b: string): LineOp[] | null {
  const x = a.split('\n')
  const y = b.split('\n')
  const kx = lcsKeep(x, y)
  const ky = lcsKeep(y, x)
  if (!kx || !ky) return null
  const out: LineOp[] = []
  let i = 0
  let j = 0
  while (i < x.length || j < y.length) {
    while (i < x.length && !kx[i]) out.push({ k: 'del', t: x[i++] })
    while (j < y.length && !ky[j]) out.push({ k: 'add', t: y[j++] })
    if (i < x.length && j < y.length) {
      out.push({ k: 'same', t: y[j] })
      i++
      j++
    }
  }
  return out
}

// ── marking changed words in a rendered block ─────────────────────────────

/** Attribute of removed words shown in place (not part of the text). */
export const GONE_ATTR = 'data-md-gone'
const BLOCK_TAGS = new Set(['P', 'LI', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'TD', 'TH', 'TR', 'UL', 'OL', 'BLOCKQUOTE', 'TABLE'])

interface Word { node: Text; at: number; endNode: Text; end: number }

/** The words of rendered content, where each starts and ends; a block boundary always ends a word. */
function wordsOf(root: HTMLElement): Word[] {
  const pieces: { node: Text; at: number }[] = []
  let text = ''
  let lastBlock: Element | null = null
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let n = w.nextNode() as Text | null; n; n = w.nextNode() as Text | null) {
    if (n.parentElement?.closest(`[${GONE_ATTR}]`)) continue
    let block: Element | null = n.parentElement
    while (block && block !== root && !BLOCK_TAGS.has(block.tagName)) block = block.parentElement
    if (block !== lastBlock) text += ' '
    lastBlock = block
    pieces.push({ node: n, at: text.length })
    text += n.data
  }
  const pointAt = (pos: number, end: boolean): [Text, number] => {
    let k = pieces.length - 1
    while (k > 0 && (end ? pieces[k].at >= pos : pieces[k].at > pos)) k--
    return [pieces[k].node, Math.max(0, Math.min(pos - pieces[k].at, pieces[k].node.data.length))]
  }
  if (!pieces.length) return []
  return [...text.matchAll(/\S+/g)].map((m) => {
    const [node, at] = pointAt(m.index!, false)
    const [endNode, end] = pointAt(m.index! + m[0].length, true)
    return { node, at, endNode, end }
  })
}

function insertAt(node: Text, offset: number, el: Node) {
  if (offset <= 0) node.parentNode?.insertBefore(el, node)
  else if (offset >= node.data.length) node.parentNode?.insertBefore(el, node.nextSibling)
  else {
    const rest = node.splitText(offset)
    rest.parentNode?.insertBefore(el, rest)
  }
}

/**
 * Mark a word diff (`ops`, from the block's old text to its new) in the block as rendered: removed
 * words inserted, struck through (`GONE_ATTR` spans), and the ranges of added words returned (for a
 * highlight — no DOM change). Null, with nothing changed, if the rendered words aren't the ones the
 * diff was worked out on (then the block is shown as removed + added instead).
 */
export function markWordChanges(el: HTMLElement, ops: Op[]): Range[] | null {
  const words = wordsOf(el)
  const count = (o: Op) => o.t.split(' ').filter(Boolean).length
  if (ops.filter((o) => o.k !== 'del').reduce((n, o) => n + count(o), 0) !== words.length) return null
  // 1. The removed words, in place (last first: an insertion splits a text node, which mustn't move
  // the places still to insert at).
  const inserts: (() => void)[] = []
  let j = 0
  for (const o of ops) {
    if (o.k !== 'del') {
      j += count(o)
      continue
    }
    const next = words[j]
    const last = words[words.length - 1]
    const gone = document.createElement('span')
    gone.setAttribute(GONE_ATTR, '')
    gone.textContent = next ? `${o.t} ` : ` ${o.t}`
    if (next) inserts.push(() => insertAt(next.node, next.at, gone))
    else if (last) inserts.push(() => insertAt(last.endNode, last.end, gone))
  }
  for (const f of inserts.reverse()) f()
  // 2. The added words, found afresh (the removed ones aren't words of the text): their ranges.
  const now = wordsOf(el)
  const ranges: Range[] = []
  j = 0
  for (const o of ops) {
    if (o.k === 'del') continue
    const n = count(o)
    if (o.k === 'add' && n && now[j + n - 1]) {
      const r = document.createRange()
      r.setStart(now[j].node, now[j].at)
      r.setEnd(now[j + n - 1].endNode, now[j + n - 1].end)
      ranges.push(r)
    }
    j += n
  }
  return ranges
}
