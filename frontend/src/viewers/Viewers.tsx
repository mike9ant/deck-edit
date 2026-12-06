/**
 * Viewers for non-deck files. Markdown opens formatted (its text editable in
 * place, see MarkdownEditable) or as Markdown source in the editor — the last
 * choice is remembered for the next Markdown file;
 * plain text and code/config files open in the editor. Edits autosave (see
 * TextEditor.tsx). Images are view-only. Everything reloads when the file
 * changes on disk (e.g. the agent edits a script or a speaker-notes .md).
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Eye, EyeOff, ExternalLink, GitCompareArrows, Loader2, Pencil, X } from 'lucide-react'
import clsx from 'clsx'
import { api } from '../api/client'
import { useFileVersion } from '../store/fileVersions'
import { useChat } from '../store/chatStore'
import { useApp } from '../store/appStore'
import { CodeEditor, useTextDoc, type SaveStatus, type TextSelection } from './TextEditor'
import { TextNoteTools } from '../notes/TextNotes'
import { notesForSlide, useNotes, noteNumber } from '../store/notesStore'
import { NotePins, actNowPrompt, type NoteDraft } from '../notes/NotePins'
import { DrawLayer, NoteToolButton, SelectToolButton, pinFor, useEscapeEndsNoteMode } from '../notes/NoteDrawing'
import { sendToAgent } from '../chat/sendToAgent'
import { MarkdownEditable, quoteRange } from './MarkdownEditable'
import { docHistory } from './docHistory'
import { headingLine, parseLocation, useReveal } from '../store/revealStore'
import { linkKind, resolveLink } from './LinkTip'
import { requestEdit, useEditIntercept, useEditMode } from '../store/editGuard'
import { EditDisabledChip } from '../components/EditNotice'
import { MarkdownDiff, type DiffPlace } from './MarkdownDiff'
import { mdCompareKey, openMdCompare, useMdCompare, type MdCompare } from './mdCompareStore'
import { WordCounts } from '../deck/CompareView'
import { wordDiff } from '../deck/deckDiff'

type MdMode = 'preview' | 'edit'
const MD_MODE_KEY = 'deckedit-md-mode'

export function MarkdownView({ pid, path }: { pid: string; path: string }) {
  const [mode, setModeState] = useState<MdMode>(() => (localStorage.getItem(MD_MODE_KEY) === 'edit' ? 'edit' : 'preview'))
  const setMode = (m: MdMode) => {
    localStorage.setItem(MD_MODE_KEY, m)
    setModeState(m)
  }
  return (
    <TextDoc
      pid={pid}
      path={path}
      mode={mode}
      tools={
        <div className="flex rounded-md bg-black/5 p-0.5">
          {([['preview', 'Formatted', Eye, 'Formatted view — click any text to edit it'], ['edit', 'Markdown', Pencil, 'Markdown source']] as const).map(([m, label, Icon, title]) => (
            <button
              key={m}
              title={title}
              className={clsx('flex h-6 items-center gap-1 rounded px-2 text-xs', mode === m ? 'bg-white font-medium text-ink shadow-sm' : 'text-ink-3 hover:text-ink')}
              onClick={() => setMode(m)}
            >
              <Icon size={13} /> {label}
            </button>
          ))}
        </div>
      }
    />
  )
}

export function TextView({ pid, path }: { pid: string; path: string }) {
  return <TextDoc pid={pid} path={path} mode="edit" />
}

function TextDoc({ pid, path, mode, tools }: { pid: string; path: string; mode: MdMode; tools?: React.ReactNode }) {
  const { doc, status, error, change, flush, current } = useTextDoc(pid, path)
  /** Editing turned off for the project: read-only (notes on the text still work). Not asked yet:
   *  the first attempt to change the text asks first (and doesn't land). */
  const editMode = useEditMode()
  const editOff = editMode === 'off'
  const editorArea = useRef<HTMLDivElement>(null)
  const busy = useChat((s) => !!s.busyProjects[pid])
  const changed = useApp((s) => s.changed.includes(path))
  const [selection, setSelection] = useState<TextSelection | null>(null)
  const allNotes = useNotes((s) => s.notes)
  const marks = allNotes
    .filter((n) => n.deck === path && n.quote && n.status === 'open')
    .map((n) => ({ id: n.id, quote: n.quote!, line: n.slideIndex, label: String(noteNumber(n, allNotes)), title: n.text }))
  const revealRef = useRef<((quote: string, line?: number) => void) | null>(null)
  // One undo history and cursor for the file, shared by its views and kept while the app runs.
  const loaded = !!doc
  // (The editor area exists once the file is loaded.)
  useEditIntercept(editorArea, editMode !== 'on' && loaded)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const history = useMemo(() => (loaded ? docHistory(`${pid}:${path}`, current()) : undefined), [pid, path, loaded])
  // A chat link to a line of this file: select the line(s) in the shared cursor and re-open the
  // view there (both views open at that cursor).
  const pendingReveal = useReveal((s) => s.pending)
  const [viewSeq, setViewSeq] = useState(0)
  // A line for the Formatted view to go to: the one at the top of the view just left (switching
  // between its Changes and editing), or a linked one (the Changes view goes there; editing opens at
  // the cursor). Used by the view that mounts with it (or the Changes view, already open), then cleared.
  const [place, setPlace] = useState<DiffPlace | null>(null)
  useEffect(() => { if (place) setPlace(null) }, [place])
  const topLineRef = useRef<(() => number | null) | null>(null)
  const keepPlace = () => {
    const line = topLineRef.current?.()
    if (line != null) setPlace({ line, align: 'start', seq: Date.now() })
  }
  useEffect(() => {
    if (!history || pendingReveal?.path !== path) return
    const loc = useReveal.getState().take(path)
    if (!loc) return
    // A heading (`plan.md#pricing`): the line it's on.
    const line = loc.line ?? (loc.heading ? headingLine(history.state.doc.toString(), loc.heading) : undefined)
    if (!line) {
      if (loc.heading) useApp.getState().toast(`No heading “${loc.heading}” in ${path}.`, 'error')
      return
    }
    const d = history.state.doc
    const from = d.line(Math.min(line, d.lines)).from
    const to = d.line(Math.min(Math.max(loc.endLine ?? line, line), d.lines)).to
    history.setCursor(from, to)
    // The Formatted view is re-opened there (given the range: on leaving, the view it replaces saves
    // its own caret in the shared cursor — the link just clicked, say).
    setRevealAt({ anchor: from, head: to })
    setViewSeq((n) => n + 1)
    setPlace({ line, align: 'center', seq: Date.now() })
  }, [pendingReveal, history, path])
  const [revealAt, setRevealAt] = useState<{ anchor: number; head: number } | null>(null)
  useEffect(() => { if (revealAt) setRevealAt(null) }, [revealAt])
  // Following a link in the file (the Formatted view's hover button, ⌘-click): a web link in the
  // browser; else a project file there (relative to this file), `#…` alone a heading in this one.
  const followLink = (href: string) => {
    if (linkKind(href) === 'web') return void window.open(href, '_blank', 'noopener')
    const loc = parseLocation(resolveLink(path, href))
    if (loc) useReveal.getState().goTo(loc)
  }
  // "Note for AI" on the bar over a selection (Formatted view): the note box there.
  const [noteAsk, setNoteAsk] = useState<{ seq: number; at: { left: number; top: number } } | null>(null)
  // A change that got past the intercept (a formatting button, say) while editing isn't on: not
  // saved — ask, and show the file as it is again.
  const guardedChange = (text: string) => {
    if (requestEdit()) return change(text)
    setViewSeq((n) => n + 1)
  }
  // Compared with another version (the backup before an agent turn, another file): see mdCompareStore.
  const cmpKey = mdCompareKey(pid, path)
  const cmp = useMdCompare((s) => s.compares[cmpKey])
  const isMd = /\.(md|markdown)$/i.test(path)
  // The latest agent turn that changed this file (its backup still kept): offered as "Show changes".
  const [agentChange, setAgentChange] = useState<AgentChange | null>(null)
  useEffect(() => {
    if (!isMd) return
    let live = true
    api.lastAgentChange(pid, path).then((r) => live && setAgentChange(r)).catch(() => {})
    return () => { live = false }
  }, [pid, path, isMd, doc?.rev])
  const formatted = mode === 'preview'
  const reveal = (quote: string, line?: number) => {
    if (mode === 'edit') return revealRef.current?.(quote, line)
    // The Changes view: go to the note's line.
    if (cmp?.changes) return line != null && setPlace({ line, align: 'center', seq: Date.now() })
    // Formatted view: scroll the highlighted text into view (where the note is, if the text repeats).
    const art = document.querySelector<HTMLElement>('.md-editable')
    if (!art) return
    const src = current()
    const r = quoteRange(art, src, quote, line) ?? quoteRange(art, src, quote.split('\n').map((l) => l.trim()).find(Boolean) ?? '', line)
    r?.startContainer.parentElement?.scrollIntoView({ block: 'center' })
  }
  if (error && !doc) return <div className="p-6 text-sm text-red-700">{error}</div>
  if (!doc) return <Loading />
  return (
    <div className="flex min-h-0 flex-1 flex-col bg-white">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-hair bg-panel px-3">
        {tools}
        {editOff && <EditDisabledChip />}
        <span className="truncate text-xs text-ink-3">{path}</span>
        <div className="ml-auto flex items-center gap-2 text-xs text-ink-3">
          {isMd && !cmp && agentChange && (
            <button
              className="flex shrink-0 items-center gap-1 rounded border border-amber-300 bg-amber-50 px-1.5 py-px text-[11px] text-amber-900 hover:bg-amber-100"
              title={`Compare with how it was before turn ${agentChange.turn} of “${agentChange.chatTitle}” (${new Date(agentChange.at).toLocaleString()})`}
              onClick={() => {
                const line = formatted ? topLineRef.current?.() : null
                void openMdCompare(pid, path, { kind: 'snapshot', snapshotId: agentChange.snapshotId, path: agentChange.from, label: `before turn ${agentChange.turn} of “${agentChange.chatTitle}”` })
                  .then(() => line != null && setPlace({ line, align: 'start', seq: Date.now() }))
              }}
            >
              <GitCompareArrows size={12} /> Changed by agent · Show changes
            </button>
          )}
          <TextNoteTools path={path} selection={selection} onReveal={reveal} ask={noteAsk} />
          <StatusLabel status={status} changed={changed} />
          <button className="tool-btn" title="Open with the default app" onClick={() => void api.openExternal(pid, path)}><ExternalLink size={14} /> Open</button>
        </div>
      </div>
      {busy && (
        <div className="border-b border-violet-200 bg-violet-50 px-3 py-1.5 text-xs text-violet-900">
          The agent is working — its changes appear here as it saves. You can keep editing: your typing is merged with its changes.
        </div>
      )}
      {cmp && (
        <MdCompareBar
          compare={cmp}
          formatted={formatted}
          text={current()}
          onView={(v) => {
            if (formatted && v.changes !== cmp.changes) keepPlace()
            useMdCompare.getState().setView(cmpKey, v)
          }}
          onClose={() => {
            if (formatted && cmp.changes) keepPlace()
            useMdCompare.getState().close(cmpKey)
          }}
        />
      )}
      <div ref={editorArea} className="flex min-h-0 flex-1 flex-col">
        {mode === 'edit' ? (
          <CodeEditor
            key={`${viewSeq}:${editOff}`}
            path={path}
            doc={doc}
            initialText={current()}
            readOnly={editOff || (!!cmp && !cmp.edit)}
            original={cmp?.changes ? cmp.base : undefined}
            controls={!!cmp?.edit && !editOff}
            onSelection={setSelection}
            marks={marks}
            revealRef={revealRef}
            onChange={guardedChange}
            onSave={() => void flush()}
            history={history}
          />
        ) : cmp?.changes ? (
          <MarkdownDiff
            before={cmp.base}
            after={current()}
            beforeLabel={cmp.label}
            place={place}
            topLineRef={topLineRef}
            onFollowLink={followLink}
            onType={editOff ? undefined : () => {
              keepPlace()
              useMdCompare.getState().setView(cmpKey, { changes: false, edit: true })
            }}
          />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <MarkdownEditable
              key={`${viewSeq}:${editOff}`}
              text={current()}
              editable={!editOff}
              onChange={guardedChange}
              onSelection={setSelection}
              marks={marks}
              history={history}
              startLine={place?.align === 'start' ? place.line : undefined}
              startAt={revealAt ?? undefined}
              topLineRef={topLineRef}
              onFollowLink={followLink}
              onNote={(at) => setNoteAsk({ seq: Date.now(), at })}
            />
          </div>
        )}
      </div>
    </div>
  )
}

/** Save state — "Saved" only once the file was actually changed (by the user or the agent). */
/** What the latest agent turn that changed a file was, with its backup (GET /projects/{id}/agent-change). */
export interface AgentChange {
  snapshotId: string
  /** The file's path in that backup (it may have been moved since). */
  from: string
  at: string
  chatTitle: string
  turn: number
}

/**
 * Comparing with another version: what with, the words removed / added, and two toggles — Changes
 * (the marks) and Edit, never both off. In the Markdown tab they can be on together (editing with
 * the changes marked); in the Formatted view one or the other (its Changes view is read-only).
 */
function MdCompareBar({ compare, formatted, text, onView, onClose }: {
  compare: MdCompare
  formatted: boolean
  text: string
  onView(v: { changes: boolean; edit: boolean }): void
  onClose(): void
}) {
  const counts = useMemo(() => wordDiff(compare.base, text), [compare.base, text])
  const on = { changes: compare.changes, edit: formatted ? !compare.changes : compare.edit }
  const flip = (t: 'changes' | 'edit') => {
    if (formatted) return onView(t === 'changes' ? { changes: !on.changes, edit: on.changes } : { changes: on.edit, edit: !on.edit })
    const next = { ...on, [t]: !on[t] }
    if (!next.changes && !next.edit) next[t === 'changes' ? 'edit' : 'changes'] = true
    onView(next)
  }
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-amber-200 bg-amber-50 px-3 py-1 text-xs text-amber-950" data-md-compare-bar="">
      <GitCompareArrows size={13} className="shrink-0 text-amber-700" />
      <span className="min-w-0 truncate">Comparing with <b>{compare.label}</b></span>
      <span className="shrink-0 text-[11px]"><WordCounts {...counts} /></span>
      <div className="ml-auto flex shrink-0 items-center gap-0.5 text-[11px]" role="group" aria-label="Compare view">
        {(['changes', 'edit'] as const).map((t) => (
          <button
            key={t}
            aria-pressed={on[t]}
            className={clsx('rounded border px-1.5 py-px', on[t] ? 'border-ink bg-ink text-white' : 'border-hair bg-white text-ink-2 hover:bg-paper')}
            title={t === 'changes'
              ? `${on.changes ? 'Hide' : 'Show'} the changes: removed text struck through in red, new text in green.${formatted ? ' Read-only here — start typing to edit (edit with the changes marked in the Markdown tab).' : ''}`
              : `${on.edit ? 'Stop editing' : 'Edit the text'}${formatted ? '' : ' — with Changes on, the changes stay marked (↺ Revert puts the old text back)'}`}
            onClick={() => flip(t)}
          >
            {t === 'changes' ? 'Changes' : 'Edit'}
          </button>
        ))}
      </div>
      <button className="icon-btn h-5 w-5 shrink-0" title="Stop comparing" aria-label="Stop comparing" onClick={onClose}><X size={12} /></button>
    </div>
  )
}

function StatusLabel({ status, changed }: { status: SaveStatus; changed: boolean }) {
  if (status === 'saving') return <span className="flex items-center gap-1"><Loader2 size={12} className="animate-spin" /> Saving…</span>
  if (status === 'dirty') return <span>Unsaved…</span>
  if (status === 'error') return <span className="text-red-700">Not saved</span>
  return changed ? <span>Saved</span> : null
}

/**
 * An image, with notes for the agent: pin a point or draw a mark on it
 * (positions are fractions of the image, so they hold at any size).
 */
export function ImageView({ pid, path }: { pid: string; path: string }) {
  const version = useFileVersion(pid, path)
  const wrap = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState({ w: 800, h: 600 })
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null)
  const [noteMode, setNoteMode] = useState(false)
  const [showResolved, setShowResolved] = useState(false)
  const [draft, setDraft] = useState<NoteDraft | null>(null)
  const noteTool = useNotes((s) => s.tool)
  const allNotes = useNotes((s) => s.notes)
  useEscapeEndsNoteMode(noteMode, setNoteMode)
  useEffect(() => setDraft(null), [noteMode, noteTool])
  useLayoutEffect(() => {
    const el = wrap.current
    if (!el) return
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  // Fit the image into the view (never enlarged past its own size).
  const fit = natural ? Math.min(1, (box.w - 48) / natural.w, (box.h - 48) / natural.h) : 0
  const w = natural ? Math.max(1, Math.round(natural.w * fit)) : 0
  const h = natural ? Math.max(1, Math.round(natural.h * fit)) : 0
  const drawing = noteMode && noteTool === 'draw'
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-1 border-b border-hair bg-panel px-2">
        <SelectToolButton active={!noteMode} onSelect={() => setNoteMode(false)} />
        <span className="ml-2 truncate text-xs text-ink-3">{natural ? `${natural.w} × ${natural.h}` : ''}</span>
        <div className="ml-auto flex items-center gap-2 text-xs text-ink-3">
          <NoteToolButton active={noteMode} onToggle={() => setNoteMode(!noteMode)} />
          <button className="icon-btn" onClick={() => setShowResolved(!showResolved)} title={showResolved ? 'Hide resolved notes' : 'Show resolved notes'}>{showResolved ? <Eye size={15} /> : <EyeOff size={15} />}</button>
          <div className="h-5 w-px bg-hair" />
          <button className="tool-btn" title="Open with the default app" onClick={() => void api.openExternal(pid, path)}><ExternalLink size={14} /> Open</button>
        </div>
      </div>
      <div ref={wrap} className="flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[#e9e8e4]">
        <div
          className={clsx('relative shadow', noteMode && 'cursor-crosshair')}
          style={{ width: w, height: h }}
          onPointerDown={(e) => {
            if (!noteMode || drawing) return
            e.preventDefault() // the note box that opens takes the typing
            const r = e.currentTarget.getBoundingClientRect()
            setDraft({ x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height })
          }}
        >
          <img
            src={`${api.fileUrl(pid, path)}&v=${version}`}
            alt={path}
            draggable={false}
            className="block h-full w-full rounded-[2px] select-none"
            onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth || 800, h: e.currentTarget.naturalHeight || 600 })}
          />
          {drawing && (
            <DrawLayer
              width={w}
              height={h}
              onStroke={(st) => setDraft((d) => { const strokes = [...(d?.strokes ?? []), st]; return { ...pinFor(strokes), strokes } })}
              onTap={(p) => setDraft((d) => (d?.strokes?.length ? d : p))}
            />
          )}
          {natural && (
            <NotePins
              notes={notesForSlide(allNotes, path, '', 1)}
              width={w}
              height={h}
              showResolved={showResolved}
              draft={draft}
              onCancelDraft={() => setDraft(null)}
              onSaveDraft={async (text, actNow) => {
                const d = draft!
                setDraft(null)
                const note = await useNotes.getState().add({ deck: path, slideId: '', slideIndex: 1, x: d.x, y: d.y, strokes: d.strokes, text })
                setNoteMode(false)
                if (actNow && note) await sendToAgent(actNowPrompt(note, 'image'))
              }}
            />
          )}
        </div>
      </div>
    </div>
  )
}

export function OtherView({ pid, path }: { pid: string; path: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 text-sm text-ink-3">
      No preview for this file type.
      <button className="btn-ghost border border-hair" onClick={() => void api.openExternal(pid, path)}><ExternalLink size={14} /> Open with default app</button>
    </div>
  )
}

const Loading = () => (
  <div className="flex flex-1 items-center justify-center text-ink-3"><Loader2 className="animate-spin" size={18} /></div>
)
