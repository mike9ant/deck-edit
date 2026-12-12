/**
 * Review comments on the slide (toggled from the deck toolbar): a marker with the author's
 * initials where each comment sits — at the shape it's about, else at its spot — and its thread
 * (text, replies, who and when) on click. A new comment: "Add comment", a click where it goes, the
 * text (written into the deck: comments.ts addComment).
 */

import { useEffect, useRef, useState } from 'react'
import { MessageSquarePlus, MessageSquareText, Trash2, X } from 'lucide-react'
import clsx from 'clsx'
import type { PresentationData, SlideData } from '@diceui/pptx-core'
import { commentTime, readDeckComments, type DeckComment } from './comments'

/** A deck's comments by slide part — read again when the deck changes (`version`: a comment added). */
export function useDeckComments(pres: PresentationData | null | undefined, version = 0): Map<string, DeckComment[]> {
  const [comments, setComments] = useState<Map<string, DeckComment[]>>(new Map())
  useEffect(() => {
    if (!pres) return
    let live = true
    void readDeckComments(pres).then((c) => live && setComments(c))
    return () => { live = false }
  }, [pres, version])
  return comments
}

const AUTHOR_KEY = 'deckedit-comment-author'
/** The name comments are posted under (asked once, remembered). */
export const commentAuthor = () => localStorage.getItem(AUTHOR_KEY) ?? ''

/** Placing a new comment: a click on the slide says where (`onPlace`, slide px); Esc cancels. */
export function CommentPlacer({ scale, onPlace, onCancel }: { scale: number; onPlace(at: { x: number; y: number }): void; onCancel(): void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onCancel()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])
  return (
    <div
      className="absolute inset-0 z-[9] cursor-crosshair"
      data-comment-placer=""
      title="Click where the comment goes (Esc: cancel)"
      onPointerDown={(e) => {
        e.stopPropagation()
        e.preventDefault()
        const r = e.currentTarget.getBoundingClientRect()
        onPlace({ x: (e.clientX - r.left) / scale, y: (e.clientY - r.top) / scale })
      }}
    />
  )
}

/** A new comment being written, at its spot: the text (and the author's name, the first time). */
export function CommentDraft({ at, scale, onPost, onCancel }: { at: { x: number; y: number }; scale: number; onPost(text: string, author: string): Promise<void> | void; onCancel(): void }) {
  const [text, setText] = useState('')
  const [author, setAuthor] = useState(commentAuthor)
  const [askName, setAskName] = useState(() => !commentAuthor())
  const [busy, setBusy] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => box.current?.focus(), [])
  const post = async () => {
    if (!text.trim() || !author.trim() || busy) return
    localStorage.setItem(AUTHOR_KEY, author.trim())
    setBusy(true)
    await onPost(text.trim(), author.trim())
    setBusy(false)
  }
  const x = at.x * scale, y = at.y * scale
  return (
    <>
      <div className="pointer-events-none absolute z-[9] flex h-5 w-5 items-center justify-center rounded-full rounded-bl-none border-2 border-white bg-sky-600 text-white shadow" style={{ left: x - 10, top: y - 10 }}>
        <MessageSquarePlus size={10} />
      </div>
      <div
        className="absolute z-[10] w-64 rounded-lg border border-hair bg-white p-2 text-xs shadow-xl"
        style={{ left: Math.max(4, x - 230), top: y + 16 }}
        data-comment-draft=""
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Escape') onCancel()
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void post()
        }}
      >
        <div className="mb-1.5 flex items-center gap-1.5 text-[11px] text-ink-3">
          <MessageSquarePlus size={12} className="text-sky-600" /> New comment
          <button className="icon-btn ml-auto h-5 w-5" title="Cancel (Esc)" onClick={onCancel}><X size={12} /></button>
        </div>
        {askName && (
          <input
            className="input mb-1.5 w-full py-1 text-xs"
            placeholder="Your name (shown with your comments)"
            value={author}
            onChange={(e) => setAuthor(e.target.value)}
          />
        )}
        <textarea
          ref={box}
          className="h-20 w-full resize-none rounded border border-hair p-1.5 text-xs outline-none focus:border-sky-500"
          placeholder="Comment — saved in the deck, for people who open it (not a note for the AI)"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="mt-1.5 flex items-center gap-2">
          {!askName && (
            <button className="min-w-0 truncate text-[10px] text-ink-3 hover:text-ink" title="The name your comments are posted under — click to change it" onClick={() => setAskName(true)}>
              as {author} · change
            </button>
          )}
          <button className="btn-ghost ml-auto h-6 px-2" onClick={onCancel}>Cancel</button>
          <button className="btn-primary h-6 bg-sky-600 px-2 hover:bg-sky-700" disabled={!text.trim() || !author.trim() || busy} onClick={() => void post()} title="Post it (⌘Enter)">Post</button>
        </div>
      </div>
    </>
  )
}

/** Where a comment's marker goes (slide px): the top-right of its shape, else its spot, else the slide's top-right corner. */
function anchorOf(c: DeckComment, slide: SlideData, slideW: number, i: number) {
  const node = c.shapeId ? slide.nodes.find((n) => n.id === c.shapeId) : undefined
  if (node) return { x: node.position.x + node.size.w, y: node.position.y }
  if (c.pos) return c.pos
  return { x: slideW - 12, y: 12 + i * 26 }
}

export function CommentMarkers({ comments, slide, scale, slideW, onDelete }: {
  comments: DeckComment[]
  slide: SlideData
  scale: number
  slideW: number
  /** Delete a comment (undoable); absent: read-only. */
  onDelete?(c: DeckComment): Promise<boolean>
}) {
  const [open, setOpen] = useState<string | null>(null)
  /** The comment whose deletion is being confirmed. */
  const [confirming, setConfirming] = useState<string | null>(null)
  useEffect(() => setConfirming(null), [open])
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(null)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])
  // Markers at the same spot fan out sideways.
  const placed: { x: number; y: number }[] = []
  const at = comments.map((c, i) => {
    const a = anchorOf(c, slide, slideW, i)
    let x = a.x * scale - 10, y = a.y * scale - 10
    while (placed.some((p) => Math.abs(p.x - x) < 18 && Math.abs(p.y - y) < 18)) x -= 22
    placed.push({ x, y })
    return { x, y }
  })
  return (
    <div className="pointer-events-none absolute inset-0 z-[7]" data-comment-markers>
      {comments.map((c, i) => (
        <button
          key={c.id}
          className={clsx(
            'pointer-events-auto absolute flex h-5 min-w-5 items-center justify-center rounded-full rounded-bl-none border-2 border-white px-1 text-[9px] font-bold text-white shadow',
            c.resolved ? 'bg-ink-3' : 'bg-sky-600',
            open === c.id && 'ring-2 ring-sky-300',
          )}
          style={{ left: at[i].x, top: at[i].y }}
          title={`${c.author}${c.created ? ` · ${commentTime(c.created)}` : ''}: ${c.text}`}
          onPointerDown={(e) => e.stopPropagation() /* not a click on the slide */}
          onClick={() => setOpen(open === c.id ? null : c.id)}
        >
          {c.initials}
        </button>
      ))}
      {comments.map((c, i) => open === c.id && (
        <div
          key={`card${c.id}`}
          className="pointer-events-auto absolute z-[8] w-64 rounded-lg border border-hair bg-white p-2 text-xs shadow-xl"
          style={{ left: Math.max(4, at[i].x - 230), top: at[i].y + 24 }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="mb-1 flex items-center gap-1.5 text-[11px] text-ink-3">
            <MessageSquareText size={12} className="text-sky-600" />
            Comment{c.resolved ? ' · resolved' : ''}
            {onDelete && (
              <button className="icon-btn ml-auto h-5 w-5 hover:text-red-600" title="Delete this comment (undo brings it back)" data-delete-comment="" onClick={() => setConfirming(c.id)}>
                <Trash2 size={12} />
              </button>
            )}
            <button className={clsx('icon-btn h-5 w-5', !onDelete && 'ml-auto')} title="Close (Esc)" onClick={() => setOpen(null)}><X size={12} /></button>
          </div>
          <div className="max-h-72 space-y-2 overflow-y-auto">
            {[{ author: c.author, created: c.created, text: c.text }, ...c.replies].map((m, k) => (
              <div key={k} className={clsx(k > 0 && 'border-t border-hair pt-1.5')}>
                <div className="flex items-baseline gap-1.5">
                  <span className="font-semibold text-ink">{m.author}</span>
                  <span className="text-[10px] text-ink-3">{commentTime(m.created)}</span>
                </div>
                <div className="whitespace-pre-wrap break-words text-ink-2">{m.text}</div>
              </div>
            ))}
          </div>
          {confirming === c.id && onDelete && (
            <div className="mt-2 flex items-center gap-1.5 rounded-md border border-red-200 bg-red-50 px-2 py-1.5 text-[11px] text-red-900" data-confirm-delete="">
              <span className="min-w-0 flex-1">Delete this comment{c.replies.length ? ` and its ${c.replies.length} repl${c.replies.length > 1 ? 'ies' : 'y'}` : ''}?</span>
              <button className="btn-ghost h-6 px-2" onClick={() => setConfirming(null)}>Cancel</button>
              <button
                className="btn-primary h-6 bg-red-600 px-2 hover:bg-red-700"
                autoFocus
                onClick={() => void onDelete(c).then((ok) => { if (ok) setOpen(null) })}
              >
                Delete
              </button>
            </div>
          )}
        </div>
      ))}
    </div>
  )
}
