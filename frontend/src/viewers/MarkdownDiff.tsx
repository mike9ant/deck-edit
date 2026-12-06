/**
 * The Formatted view's Changes: a Markdown file compared with another version of it, formatted and
 * read-only (see mdBlockDiff.ts for how blocks are lined up). Kept blocks as they are; added ones
 * on green, removed ones struck through on red; an edited paragraph, heading or list item with its
 * removed words struck through in place and its new words highlighted. Typing switches to editing
 * (the changes can be edited with marks in the Markdown tab).
 */

import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { compareBlocks, GONE_ATTR, markWordChanges, type Block, type BlockRow, type LineOp } from './mdBlockDiff'
import { lineAt, lineStarts, TOP_PAD } from './MarkdownEditable'
import { clickedLink, useLinkTip } from './LinkTip'

const HIGHLIGHT = 'md-diff-added'
type HighlightRegistry = Map<string, unknown>
const registry = () => (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS?.highlights
const Highlight = () => (globalThis as { Highlight?: new (...r: Range[]) => unknown }).Highlight

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

/** A block as HTML (with the file's link definitions, so reference links still resolve). */
function html(block: Block, defs: string): string {
  return renderToStaticMarkup(<ReactMarkdown remarkPlugins={[remarkGfm]}>{defs ? `${block.src}\n\n${defs}` : block.src}</ReactMarkdown>)
}

/**
 * A top-level code block, line by line: kept lines as they are, removed ones struck through on red,
 * added ones on green. Each line of the file shown carries its line number (`first`: the line of its
 * first; none for a removed block).
 */
function codeHtml(block: Block, lines: LineOp[], first: number | null): string {
  const lang = block.lang ? ` class="language-${esc(block.lang)}"` : ''
  let n = first
  const out = lines.map((l) => {
    const line = l.k !== 'del' && n != null ? ` data-line="${n++}"` : ''
    const title = l.k === 'del' ? ' title="Removed line"' : l.k === 'add' ? ' title="Added line"' : ''
    return `<span class="mdd-line${l.k === 'same' ? '' : ` mdd-line-${l.k}`}"${line}${title}>${esc(l.t) || ' '}</span>`
  })
  return `<pre class="mdd-code"><code${lang}>${out.join('')}</code></pre>`
}

/** The line of a code block's first line of code (after its opening fence, if fenced). */
const firstCodeLine = (block: Block, line: number) => line + (/^\s*(```|~~~)/.test(block.src) ? 1 : 0)

/**
 * A row as HTML. Blocks of the file shown (not removed ones) carry `data-line`, the line they start
 * on, and so does each line of a code block: where the view is, as a line of the file (`starts`:
 * lineStarts of it), kept when switching to editing and back.
 */
function rowHtml(row: BlockRow, i: number, defs: string, starts: number[]): string {
  const li = row.block.kind === 'listItem' ? ' mdd-li' : ''
  const line = row.k === 'del' ? null : lineAt(starts, row.block.at)
  const at = line == null ? '' : ` data-line="${line}"`
  const body = (block: Block) => (block.kind === 'code' ? codeHtml(block, block.text.split('\n').map((t) => ({ k: 'same', t })), line == null ? null : firstCodeLine(block, line)) : html(block, defs))
  const box = (cls: string, block: Block, extra = '') => `<div class="mdd-block${li} ${cls}" data-row="${i}"${at}${extra}>${body(block)}</div>`
  if (row.k === 'same') return box('', row.block)
  if (row.k === 'add') return box('mdd-add', row.block, ' title="Added"')
  if (row.k === 'del') return box('mdd-del', row.block, ' title="Removed"')
  if (row.k === 'code') return `<div class="mdd-block mdd-edit" data-row="${i}"${at} title="Edited">${codeHtml(row.block, row.lines, firstCodeLine(row.block, line!))}</div>`
  // An edited table: the new one, its rows marked after it's on the page (markTable; each changed
  // row has its own bar).
  if (row.k === 'table') return box('mdd-table', row.block, ` data-table="${i}"`)
  // Edited: shown in place (marks applied after it's on the page); formatting-only edits get a bar.
  const words = row.ops.some((o) => o.k !== 'same')
  return box(words ? 'mdd-edit' : 'mdd-fmt', row.block, ` title="${words ? 'Edited' : 'Formatting changed'}" data-edit="${i}"`)
}

/**
 * Mark an edited table (`host`: the new table, rendered) row by row: removed rows (from the old table,
 * rendered alike) put back in place, struck through on red; added rows on green; a row edited in
 * part with its changed words marked in its cells (or as removed + added, if they can't be). Each new
 * row gets its line. Returns the ranges of added words, or null (nothing changed) if the rows on the
 * page aren't the ones compared.
 */
function markTable(host: HTMLElement, row: Extract<BlockRow, { k: 'table' }>, defs: string, starts: number[]): Range[] | null {
  const trs = [...host.querySelectorAll('tr')]
  const scratch = document.createElement('div')
  scratch.innerHTML = html(row.old, defs)
  const oldTrs = [...scratch.querySelectorAll('tr')]
  if (trs.length !== row.block.rows!.length || oldTrs.length !== row.old.rows!.length) return null
  const ranges: Range[] = []
  // Removed rows go before the next row of the new table (or after its last one).
  let next = 0
  const putBack = (old: number) => {
    const tr = oldTrs[old].cloneNode(true) as HTMLTableRowElement
    tr.classList.add('mdd-row-del')
    tr.title = 'Removed row'
    const before = trs[next]
    if (before) before.before(tr)
    else trs[trs.length - 1].after(tr)
  }
  for (const op of row.rows) {
    if (op.k === 'del') {
      putBack(op.old)
      continue
    }
    const tr = trs[op.row]
    next = op.row + 1
    tr.dataset.line = String(lineAt(starts, row.block.rows![op.row].at))
    if (op.k === 'add') {
      tr.classList.add('mdd-row-add')
      tr.title = 'Added row'
    } else if (op.k === 'edit') {
      const words = op.cells.some((c) => c.some((o) => o.k !== 'same'))
      const marked: Range[] = []
      const ok = op.cells.every((ops, k) => {
        if (ops.every((o) => o.k === 'same')) return true
        const r = tr.cells[k] && markWordChanges(tr.cells[k], ops)
        if (r) marked.push(...r)
        return !!r
      })
      if (ok) {
        ranges.push(...marked)
        tr.classList.add(words ? 'mdd-row-edit' : 'mdd-row-fmt')
        tr.title = words ? 'Edited row' : 'Formatting changed'
      } else {
        // Its words couldn't be marked (unusual markup): the old row, then the new one, whole.
        for (const g of tr.querySelectorAll(`[${GONE_ATTR}]`)) g.remove()
        tr.normalize()
        next = op.row
        putBack(op.old)
        next = op.row + 1
        tr.classList.add('mdd-row-add')
        tr.title = 'Added row'
      }
    }
  }
  return ranges
}

/** Where a line is put when going to it: the top of the view (switching views), or a third down (a link). */
export interface DiffPlace {
  line: number
  align: 'start' | 'center'
  /** Changes on every request (going to the same line again still goes). */
  seq: number
}

export function MarkdownDiff({ before, after, beforeLabel, onType, place, topLineRef, onFollowLink }: {
  before: string
  after: string
  /** What the other version is, for the removed blocks' tooltip. */
  beforeLabel: string
  /** A key typed here: switch to editing. */
  onType?(): void
  /** A line of `after` to go to (on opening, or when it changes). */
  place?: DiffPlace | null
  /** Set to a function giving the line of `after` at the top of the view (for opening the next view there). */
  topLineRef?: React.MutableRefObject<(() => number | null) | null>
  /** Follow a link (its href as written). */
  onFollowLink?(href: string): void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const linkTip = useLinkTip(onFollowLink)
  const { rows, defs } = useMemo(() => compareBlocks(before, after), [before, after])
  const markup = useMemo(() => {
    const starts = lineStarts(after)
    return rows.map((r, i) => rowHtml(r, i, defs, starts)).join('')
  }, [rows, defs, after])

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.innerHTML = markup
    const ranges: Range[] = []
    for (const host of el.querySelectorAll<HTMLElement>('[data-edit]')) {
      const row = rows[Number(host.dataset.edit)]
      if (row.k !== 'edit') continue
      const marked = markWordChanges(host, row.ops)
      if (marked) {
        ranges.push(...marked)
        continue
      }
      // The words on the page aren't the ones compared (unusual markup): the old block, then the new.
      host.outerHTML = `<div class="mdd-block mdd-del" title="Removed">${html(row.old, defs)}</div><div class="mdd-block mdd-add" title="Added" data-line="${host.dataset.line}">${html(row.block, defs)}</div>`
    }
    const starts = lineStarts(after)
    for (const host of el.querySelectorAll<HTMLElement>('[data-table]')) {
      const row = rows[Number(host.dataset.table)]
      if (row.k !== 'table') continue
      const marked = markTable(host, row, defs, starts)
      if (marked) ranges.push(...marked)
      else host.outerHTML = `<div class="mdd-block mdd-del" title="Removed">${html(row.old, defs)}</div><div class="mdd-block mdd-add" title="Added" data-line="${host.dataset.line}">${html(row.block, defs)}</div>`
    }
    for (const d of el.querySelectorAll<HTMLElement>('.mdd-del, .mdd-row-del')) d.title = `Removed${d.matches('tr') ? ' row' : ''} (it was in ${esc(beforeLabel)})`
    const reg = registry()
    const H = Highlight()
    if (reg && H) reg.set(HIGHLIGHT, new H(...ranges))
    return () => { reg?.delete(HIGHLIGHT) }
  }, [markup, rows, defs, beforeLabel, after])

  // Where the view is, as a line of the file: the last block or code line starting at or above its
  // top (in page order, so in line order; removed ones have no line).
  useEffect(() => {
    if (!topLineRef) return
    const fn = () => {
      const sc = scroller.current
      if (!sc || !ref.current) return null
      if (sc.scrollTop < 4) return 1
      const top = sc.getBoundingClientRect().top + TOP_PAD + 6
      let line = 1
      for (const el of ref.current.querySelectorAll<HTMLElement>('[data-line]')) {
        if (el.getBoundingClientRect().top > top) break
        line = Number(el.dataset.line) || line
      }
      return line
    }
    topLineRef.current = fn
    return () => { if (topLineRef.current === fn) topLineRef.current = null }
  }, [topLineRef])

  // Going to a line: the last block or code line starting at or before it.
  useLayoutEffect(() => {
    const sc = scroller.current
    if (!place || !sc || !ref.current) return
    if (place.line <= 1) return void (sc.scrollTop = 0)
    let target: HTMLElement | null = null
    for (const el of ref.current.querySelectorAll<HTMLElement>('[data-line]')) {
      if (Number(el.dataset.line) > place.line) break
      target = el
    }
    if (!target) return
    const box = sc.getBoundingClientRect()
    sc.scrollTop += target.getBoundingClientRect().top - box.top - (place.align === 'start' ? TOP_PAD : box.height / 3)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [place?.seq])

  const changes = rows.filter((r) => r.k !== 'same').length
  return (
    <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
      {linkTip.tip}
      {!changes &&<div className="mx-auto max-w-3xl px-8 pt-6 text-sm text-ink-3">No differences: this file is the same as {beforeLabel}.</div>}
      <div
        ref={ref}
        data-md-diff=""
        tabIndex={onType ? 0 : undefined}
        className="md-diff prose prose-slate mx-auto max-w-3xl px-8 py-8 outline-none prose-headings:font-semibold prose-a:text-accent prose-table:text-sm"
        // Links (read-only here): a click follows them, never navigating the app away; hovering shows
        // where they lead (LinkTip.tsx).
        {...linkTip.handlers}
        onClick={(e) => {
          const href = clickedLink(e)
          if (href == null) return
          e.preventDefault()
          linkTip.go(href)
        }}
        // Read-only: typing switches to editing.
        onKeyDown={onType ? (e) => {
          if (e.metaKey || e.ctrlKey || e.altKey) return
          if (e.key.length !== 1 && !['Enter', 'Backspace', 'Delete'].includes(e.key)) return
          e.preventDefault()
          onType()
        } : undefined}
      />
    </div>
  )
}
