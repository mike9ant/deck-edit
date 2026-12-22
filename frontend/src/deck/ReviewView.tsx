/**
 * Reviewing a comparison (see review.ts): the tally and bulk choices above the thumbnails, the
 * Apply dialog (From with the accepted changes, over the From file after a backup, or as a new
 * deck), and what Apply did (with Undo apply / Compare with before).
 */

import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronRight, Loader2, RotateCcw, Sparkles, X } from 'lucide-react'
import clsx from 'clsx'
import { BULK, rowKey, reviewCounts, type Decision, type ReviewItem } from './review'
import { reviewUnsaved, theirsName, useCompare, type Compare, type MergeState } from './compareStore'
import { useApp } from '../store/appStore'
import { useDecks } from './deckStore'
import { api } from '../api/client'
import { agentBusy, sendToAgent } from '../chat/sendToAgent'
import { useChat } from '../store/chatStore'

/** Above the thumbnails while reviewing: how far along, and choices for many items at once. */
export function ReviewHeader({ compare, items, onDecide }: { compare: Compare; items: ReviewItem[]; onDecide(keys: string[], d: Decision | null): void }) {
  const decisions = compare.review!.decisions
  const c = reviewCounts(items, decisions)
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [open])
  const choose = (pick: (i: ReviewItem) => boolean, d: Decision | null) => {
    onDecide(items.filter(pick).map((i) => i.key), d)
    setOpen(false)
  }
  const m = compare.merge
  const theirs = theirsName(compare)
  // A merge: the picks by whose change it is come first.
  const bulk = m
    ? [
        { id: 'conflicts', label: 'Conflicts', pick: (i: ReviewItem) => m.origins[i.key] === 'both' },
        { id: 'theirs', label: `${theirs}’s changes`, pick: (i: ReviewItem) => m.origins[i.key] === 'theirs' },
        { id: 'mine', label: 'Your changes', pick: (i: ReviewItem) => m.origins[i.key] === 'mine' },
        ...BULK,
      ]
    : BULK
  return (
    <div ref={ref} className="relative mb-1.5 rounded border border-violet-200 bg-violet-50 px-2 py-1 text-[11px] text-violet-950" data-review-header>
      {m && <MergeStrip compare={compare} merge={m} items={items} />}
      <div className="flex items-center gap-2">
        <span className="font-semibold">{m ? 'All' : 'Review'}</span>
        <span className="flex items-center gap-0.5 text-emerald-700" title="Accepted"><Check size={11} /> {c.accepted}</span>
        <span className="flex items-center gap-0.5 text-ink-3" title="Not accepted (From's version kept)"><RotateCcw size={10} /> {c.rejected}</span>
        <span className="text-ink-3" title="Not decided yet (counts as not accepted)">· {c.total - c.accepted - c.rejected} open</span>
        <button className="ml-auto flex items-center gap-0.5 rounded border border-violet-200 bg-white px-1.5 py-px hover:bg-violet-100" onClick={() => setOpen(!open)}>
          Select <ChevronDown size={11} />
        </button>
      </div>
      {open && (
        <div className="absolute right-0 top-full z-30 mt-1 w-64 rounded-lg border border-hair bg-white p-1 text-xs text-ink shadow-xl">
          {bulk.map((b) => {
            const n = items.filter(b.pick).length
            return (
              <div key={b.id} className={clsx('flex items-center gap-1 rounded px-1.5 py-1', n ? 'hover:bg-paper' : 'opacity-40')}>
                <span className="min-w-0 flex-1 truncate">{b.label} <span className="text-ink-3">({n})</span></span>
                <button disabled={!n} className="rounded px-1.5 py-px text-emerald-700 hover:bg-emerald-50 disabled:pointer-events-none" title={`Accept: ${b.label.toLowerCase()}`} onClick={() => choose(b.pick, 'accept')}>✓ Accept</button>
                <button disabled={!n} className="rounded px-1.5 py-px text-ink-3 hover:bg-paper disabled:pointer-events-none" title={`Don't accept: ${b.label.toLowerCase()}`} onClick={() => choose(b.pick, 'reject')}>✗</button>
              </div>
            )
          })}
          <div className="my-1 border-t border-hair" />
          <button className="w-full rounded px-1.5 py-1 text-left text-ink-2 hover:bg-paper" onClick={() => choose(() => true, null)}>Clear all decisions</button>
        </div>
      )}
    </div>
  )
}

/**
 * A merge's state above the thumbnails: theirs taken, yours kept, conflicts still open (→ the next
 * one), the ones the AI resolved (→ the next one, to check), and asking the AI to resolve the rest.
 */
function MergeStrip({ compare, merge, items }: { compare: Compare; merge: MergeState; items: ReviewItem[] }) {
  const key = `${compare.pid}:${compare.path}`
  const decisions = compare.review!.decisions
  const theirs = theirsName(compare)
  const count = (o: 'theirs' | 'mine') => items.filter((i) => merge.origins[i.key] === o).length
  const conflicts = items.filter((i) => merge.origins[i.key] === 'both')
  const open = conflicts.filter((i) => !decisions[i.key])
  const byAi = items.filter((i) => merge.ai[i.key])
  const [asking, setAsking] = useState(false)
  /** Go to the next slide (after the one in view) holding one of `of`; a removed slide is shown as such. */
  const next = (of: ReviewItem[]) => {
    const rows = compare.diff?.rows ?? []
    const wanted = new Set(of.map((i) => i.row))
    // The row in view (a removed slide shown, or the current slide), then the next wanted one after it.
    const at = useDecks.getState().sessions[key]?.slideIndex ?? -1
    const here = rows.findIndex((r) => (compare.removed ? r.oldSlide === compare.removed && r.newIndex == null : r.newIndex === at))
    const r = rows.find((x, i) => i > here && wanted.has(rowKey(x))) ?? rows.find((x) => wanted.has(rowKey(x)))
    if (!r) return
    if (r.newIndex == null) return useCompare.getState().showRemoved(key, r.oldSlide!)
    useDecks.getState().setSlide(key, r.newIndex)
    useCompare.getState().update(key, { removed: null, view: 'after' })
  }
  const ask = async () => {
    setAsking(true)
    const n = open.length
    const ok = await sendToAgent(
      `Please resolve the ${n} open merge conflict${n === 1 ? '' : 's'} in the review that's open on ${compare.path} — a three-way merge of my copy (${compare.base.path}, "yours") with ${theirs}'s version ("theirs"), placed by the version we both started from. ` +
        `Use review_changes on deck "${compare.path}": \`list\` shows each conflict with its base / yours / theirs text. For each open conflict, keep what both sides meant where you can: \`combine\` a text box or speaker notes edited on both sides (the whole combined text), else \`decide\` accept (take theirs) or reject (keep mine). ` +
        'Give every resolution a short `note` saying why. Only resolve the open conflicts, and don\'t apply — I\'ll check your resolutions in the review first.',
    ).finally(() => setAsking(false))
    if (ok) useApp.getState().toast('The AI is resolving the conflicts — its resolutions show here marked AI, with its notes. Check them, then Apply.')
  }
  return (
    <div className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-violet-200 pb-1" data-merge-strip="">
      <span className="font-semibold">Merge</span>
      <span className="text-sky-800" title={`Changed only in ${theirs}’s version: taken`}>{theirs}: {count('theirs')}</span>
      <span className="text-amber-800" title="Changed only in your copy: kept">yours: {count('mine')}</span>
      <span className={clsx(open.length ? 'font-semibold text-red-700' : 'text-ink-3')} title="Changed on both sides: pick a side (✓ theirs, ✗ yours)" data-merge-open={open.length}>
        {open.length ? `${open.length} conflict${open.length === 1 ? '' : 's'} open` : conflicts.length ? 'conflicts decided' : 'no conflicts'}
      </span>
      {open.length > 0 && <button className="flex items-center rounded px-1 text-red-700 hover:bg-red-50" title="Go to the next open conflict" onClick={() => next(open)}>next<ChevronRight size={11} /></button>}
      {byAi.length > 0 && (
        <button className="flex items-center rounded px-1 text-violet-800 hover:bg-violet-100" title="Go to the next change the AI resolved, to check it" data-merge-ai-next="" onClick={() => next(byAi)}>
          AI resolved {byAi.length}<ChevronRight size={11} />
        </button>
      )}
      {open.length > 0 && (
        <button
          className="ml-auto flex items-center gap-1 rounded border border-violet-300 bg-white px-1.5 py-px font-medium text-violet-800 hover:bg-violet-100 disabled:opacity-50"
          disabled={asking || agentBusy()}
          title={agentBusy() ? 'The agent in this chat is working — wait for its turn to end' : 'Ask the AI (in the chat) to resolve the open conflicts — you check its resolutions before applying'}
          data-merge-ask-ai=""
          onClick={() => void ask()}
        >
          {asking ? <Loader2 size={11} className="animate-spin" /> : <Sparkles size={11} />} Ask AI to resolve
        </button>
      )}
    </div>
  )
}

/** On the slide in view: what the AI resolved here, and why — each can be undone (open again). */
export function AiNotes({ merge, keys, onUndo }: { merge: MergeState; keys: string[]; onUndo(key: string): void }) {
  const mine = keys.filter((k) => merge.ai[k])
  if (!mine.length) return null
  return (
    <span className="mt-1 block space-y-0.5" data-merge-ai-notes="">
      {mine.map((k) => (
        <span key={k} className="flex items-start gap-1 rounded bg-violet-100 px-1.5 py-0.5 text-violet-950">
          <Sparkles size={11} className="mt-[2px] shrink-0 text-violet-700" />
          <span className="min-w-0 flex-1"><b>AI</b>{merge.ai[k].text !== undefined ? ' (combined both)' : ''}: {merge.ai[k].note}</span>
          <button className="shrink-0 underline decoration-violet-400 hover:text-violet-700" title="Undo the AI's resolution — the conflict is open again" onClick={() => onUndo(k)}>undo</button>
        </span>
      ))}
    </span>
  )
}

const stem = (p: string) => p.replace(/\.pptx$/i, '')

/** The From deck's name, marked as such (red, as its chip in the compare bar). */
function FromDeck({ path }: { path: string }) {
  return (
    <>
      <span className="mr-1 inline-block rounded border border-red-300 bg-red-50 px-1 align-[1px] text-[10px] font-semibold uppercase leading-[14px] tracking-wide text-red-700">From</span>
      <b className="break-words">{path.split('/').pop()}</b>
    </>
  )
}

/** What Apply will do, and where it writes. */
export function ApplyDialog({ compare, items, onClose }: { compare: Compare; items: ReviewItem[]; onClose(): void }) {
  const { applyReview } = useCompare()
  const decisions = compare.review!.decisions
  const accepted = items.filter((i) => decisions[i.key] === 'accept')
  const others = items.length - accepted.length
  const slides = new Set(accepted.map((i) => i.row)).size
  const kinds = (k: ReviewItem['kind']) => accepted.filter((i) => i.kind === k).length
  const canOverwrite = compare.base.kind === 'file'
  const fromPath = compare.base.path
  const [mode, setMode] = useState<'overwrite' | 'new'>(canOverwrite ? 'overwrite' : 'new')
  const [name, setName] = useState(`${stem(fromPath)} (reviewed).pptx`)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // While an agent works in the project, files are its to write (your deck edits wait too): Apply
  // then would count as part of its turn — and reverting the turn would undo it.
  const agentWorking = useChat((s) => !!s.busyProjects[compare.pid])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !busy && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, onClose])
  const go = async () => {
    setBusy(true)
    setError(null)
    try {
      const path = mode === 'overwrite' ? await applyReview(`${compare.pid}:${compare.path}`, { overwrite: true }) : await applyReview(`${compare.pid}:${compare.path}`, { newPath: name.endsWith('.pptx') ? name : `${name}.pptx` })
      useApp.getState().toast(`Applied ${accepted.length} change${accepted.length === 1 ? '' : 's'} to ${path.split('/').pop()}.`)
      onClose()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const parts = [
    kinds('slide-added') && `${kinds('slide-added')} new slide${kinds('slide-added') > 1 ? 's' : ''}`,
    kinds('slide-removed') && `${kinds('slide-removed')} slide${kinds('slide-removed') > 1 ? 's' : ''} removed`,
    kinds('slide-moved') && `${kinds('slide-moved')} moved`,
    (kinds('shape') + kinds('props')) && `${kinds('shape') + kinds('props')} shape or slide edit${kinds('shape') + kinds('props') > 1 ? 's' : ''}`,
    kinds('notes') && `${kinds('notes')} speaker notes`,
    kinds('comment') && `${kinds('comment')} comment${kinds('comment') > 1 ? 's' : ''}`,
  ].filter(Boolean)
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30" onMouseDown={() => !busy && onClose()}>
      <div className="w-[440px] rounded-xl bg-white p-4 text-sm shadow-2xl" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label="Apply the review">
        <div className="mb-2 text-base font-semibold">Apply the accepted changes</div>
        <p className="text-ink-2">
          <b>{accepted.length}</b> {compare.merge ? `of ${theirsName(compare)}’s ` : ''}change{accepted.length === 1 ? '' : 's'} on {slides} slide{slides === 1 ? '' : 's'}
          {parts.length ? <> — {parts.join(', ')}</> : null} — go into <FromDeck path={fromPath} />.
        </p>
        {compare.merge ? (
          <MergeApplyNote compare={compare} items={items} />
        ) : others > 0 && <p className="mt-1.5 text-ink-2">{others} other{others === 1 ? '' : 's'} not accepted: the From deck keeps its version.</p>}
        {compare.diff?.deck.length ? <p className="mt-1 text-xs text-ink-3">Deck-wide differences ({compare.diff.deck.join(', ')}) aren't applied.</p> : null}
        <div className="mt-3 space-y-2">
          <label className={clsx('flex items-start gap-2', !canOverwrite && 'opacity-50')}>
            <input type="radio" className="mt-1" disabled={!canOverwrite} checked={mode === 'overwrite'} onChange={() => setMode('overwrite')} />
            <span>
              Update <FromDeck path={fromPath} />
              <span className="block text-xs text-ink-3">
                {canOverwrite ? 'A backup of the project is taken first — Undo apply puts the file back.' : 'The From side is a backup, not a file in the folder.'}
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input type="radio" className="mt-1" checked={mode === 'new'} onChange={() => setMode('new')} />
            <span className="min-w-0 flex-1">
              Save as a new deck
              <input
                className="mt-1 block w-full rounded border border-hair px-2 py-1 text-xs outline-none focus:border-accent"
                value={name}
                onFocus={() => setMode('new')}
                onChange={(e) => setName(e.target.value)}
              />
            </span>
          </label>
        </div>
        {error && <p className="mt-2 text-xs text-red-700">{error}</p>}
        {agentWorking && <p className="mt-2 text-xs text-amber-800" data-apply-waits="">The agent is working in this project — Apply once its turn is over.</p>}
        <div className="mt-4 flex justify-end gap-2">
          <button className="btn-ghost" disabled={busy} onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || agentWorking || (!accepted.length && !Object.values(compare.merge?.ai ?? {}).some((r) => r.text !== undefined))} onClick={() => void go()}>
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />} Apply
          </button>
        </div>
      </div>
    </div>
  )
}

/** In the Apply dialog of a merge: what stays yours, what's still open, what the AI wrote. */
function MergeApplyNote({ compare, items }: { compare: Compare; items: ReviewItem[] }) {
  const m = compare.merge!
  const d = compare.review!.decisions
  const kept = items.filter((i) => d[i.key] === 'reject').length
  const open = items.filter((i) => m.origins[i.key] === 'both' && !d[i.key]).length
  const combined = Object.values(m.ai).filter((r) => r.text !== undefined).length
  return (
    <div className="mt-1.5 space-y-1 text-ink-2">
      {kept > 0 && <p>{kept} of your change{kept === 1 ? '' : 's'} stay{kept === 1 ? 's' : ''} as {kept === 1 ? 'it is' : 'they are'}.</p>}
      {combined > 0 && <p className="text-violet-800">{combined} conflict{combined === 1 ? '' : 's'} get{combined === 1 ? 's' : ''} the text the AI combined from both.</p>}
      {open > 0 && <p className="font-medium text-red-700">{open} conflict{open === 1 ? ' is' : 's are'} still open: your version is kept for {open === 1 ? 'it' : 'them'}.</p>}
    </div>
  )
}

const BACKUP_GONE = "The backup taken before Apply is no longer kept — only the project's 40 most recent backups are (one is taken before every agent turn)"

/** Whether a backup is still kept (asked now, every 30 s and when the window comes back into focus). */
function useBackupKept(pid: string, snapshotId: string | undefined): boolean {
  const [kept, setKept] = useState(true)
  useEffect(() => {
    if (!snapshotId) return
    let live = true
    const check = () => void api.snapshotExists(pid, snapshotId).then((r) => live && setKept(r.exists)).catch(() => {})
    check()
    const t = setInterval(check, 30_000)
    window.addEventListener('focus', check)
    return () => {
      live = false
      clearInterval(t)
      window.removeEventListener('focus', check)
    }
  }, [pid, snapshotId])
  return kept
}

/** After Apply: where it went, and the way back. */
export function AppliedNote({ compare }: { compare: Compare }) {
  const a = compare.review?.applied
  const { undoApply, open } = useCompare()
  const [hidden, setHidden] = useState<number | null>(null)
  const kept = useBackupKept(compare.pid, a?.snapshotId)
  if (!a || hidden === a.at) return null
  const name = a.path.split('/').pop()
  const stale = reviewUnsaved(compare) > 0
  return (
    <div className="flex items-center gap-2 border-b border-emerald-200 bg-emerald-50 px-3 py-1 text-xs text-emerald-900" data-review-applied>
      <Check size={13} /> Applied to <b>{name}</b>{stale ? ' — decisions changed since' : ''}.
      <button className="underline decoration-emerald-400 hover:text-emerald-700" onClick={() => useApp.getState().openFile(a.path)}>Open</button>
      {a.snapshotId && (
        <>
          <button className="underline decoration-emerald-400 enabled:hover:text-emerald-700 disabled:cursor-default disabled:no-underline disabled:opacity-50" disabled={!kept} title={kept ? undefined : BACKUP_GONE} onClick={() => void open(compare.pid, a.path, { kind: 'snapshot', snapshotId: a.snapshotId!, path: a.path, label: 'before the review was applied' })}>Compare with before</button>
          <button className="flex items-center gap-0.5 underline decoration-emerald-400 enabled:hover:text-emerald-700 disabled:cursor-default disabled:no-underline disabled:opacity-50" disabled={!kept} title={kept ? undefined : BACKUP_GONE} onClick={() => void undoApply(`${compare.pid}:${compare.path}`)}><RotateCcw size={11} /> Undo apply</button>
        </>
      )}
      <button className="icon-btn ml-auto h-5 w-5" title="Dismiss" onClick={() => setHidden(a.at)}><X size={12} /></button>
    </div>
  )
}
