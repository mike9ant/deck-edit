/**
 * A Drive-linked file's row in the Files list: a badge saying how it differs from its Google Drive
 * file (✓ same · ↓ newer in Drive · ↑ changed here · ⇅ both · gone), its menu (get, send, review,
 * compare, Drive's history, open in Drive, unlink), and — while Drive has a version this file
 * doesn't — a "☁ Drive version" row under it that opens Drive's version, read-only.
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Cloud, CloudAlert, CloudDownload, CloudOff, CloudUpload, ExternalLink, GitCompareArrows, GitMerge, History, Loader2, RefreshCw, Unlink } from 'lucide-react'
import clsx from 'clsx'
import type { DriveLinkView, DriveRevision, DriveStatus } from '../api/types'
import { comparable, useDrive, useDriveLink } from '../store/driveStore'
import { docKind, useApp } from '../store/appStore'
import { ageLabel } from './fileAge'
import { DriveProgressIcon, progressTitle } from './DriveProgressIcon'
import { askConfirm } from './confirmDialog'

const ms = (t: string | null | undefined) => (t ? Date.parse(t) : NaN)
/** "2 h ago", or "" when unknown. */
const ago = (t: string | null | undefined) => (Number.isFinite(ms(t)) ? (ageLabel(ms(t), Date.now()) === 'now' ? 'just now' : `${ageLabel(ms(t), Date.now())} ago`) : '')
const when = (t: string | null | undefined) =>
  Number.isFinite(ms(t)) ? new Date(ms(t)).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : ''

const LOOK: Record<DriveStatus, { icon: typeof Cloud; cls: string; title: string }> = {
  synced: { icon: Cloud, cls: 'text-ink-3/70', title: 'Same as its Google Drive file' },
  remote: { icon: CloudDownload, cls: 'text-sky-600', title: 'Google Drive has a newer version' },
  local: { icon: CloudUpload, cls: 'text-amber-600', title: 'Changed here — not yet sent to Google Drive' },
  both: { icon: CloudAlert, cls: 'text-red-600', title: 'Changed here and in Google Drive' },
  missing: { icon: CloudOff, cls: 'text-ink-3', title: 'The file here is gone' },
  gone: { icon: CloudOff, cls: 'text-red-600', title: 'No longer in Google Drive' },
}

/** What the menu says about the file and Drive. */
function sentence(l: DriveLinkView): string {
  const by = l.remote.modifiedBy ? ` by ${l.remote.modifiedBy}` : ''
  switch (l.status) {
    case 'synced': return `Same as Drive’s version (saved${by} ${ago(l.remote.modifiedTime)}).`
    case 'remote': return `Drive has a newer version — saved${by} ${ago(l.remote.modifiedTime)}.`
    case 'local': return `Changed here. Drive still has the version from ${when(l.synced.modifiedTime) || 'the last sync'}.`
    case 'both': return `Changed here, and in Drive too — saved${by} ${ago(l.remote.modifiedTime)}.`
    case 'missing': return 'The file here is gone (moved outside Deck Edit, or deleted).'
    case 'gone': return 'Not in Google Drive anymore — deleted, or no longer shared with you.'
  }
}

export function DriveLinkBadge({ path, className }: { path: string; className?: string }) {
  const link = useDriveLink(path)
  const busy = useDrive((s) => s.busy[path])
  const progress = useDrive((s) => s.progress[path])
  const [open, setOpen] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  if (!link) return null
  const look = LOOK[link.status]
  const working = !!busy || !!progress
  const Icon = look.icon
  return (
    <>
      <button
        ref={btn}
        data-drive-badge={link.status}
        className={clsx('-my-1 shrink-0 rounded p-0.5 hover:bg-black/10', working ? 'text-sky-700' : look.cls, className)}
        title={progress ? progressTitle(progress) : busy ?? `${look.title}${link.error ? ` (${link.error})` : ''} — click for Google Drive actions`}
        onClick={(e) => { e.stopPropagation(); setOpen((o) => !o) }}
        onDoubleClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
      >
        {working ? <DriveProgressIcon progress={progress} /> : <Icon size={13} />}
      </button>
      {open && <DriveMenu link={link} anchor={btn.current} onClose={() => setOpen(false)} />}
    </>
  )
}

/** Under a file Drive has a newer version of: opens Drive's version, read-only. */
export function DriveCloudRow({ path, depth }: { path: string; depth: number }) {
  const link = useDriveLink(path)
  const pid = useApp((s) => s.projectId)
  const active = useApp((s) => s.activePath)
  if (!link || !pid || (link.status !== 'remote' && link.status !== 'both')) return null
  const by = link.remote.modifiedBy ? `, ${link.remote.modifiedBy}` : ''
  return (
    <div
      data-drive-cloud-row={path}
      className={clsx('flex cursor-default select-none items-center gap-1.5 py-[2px] pr-2 text-[12px] text-sky-800 hover:bg-sky-50', link.copyPath && active === link.copyPath && 'bg-sky-100 font-medium')}
      style={{ paddingLeft: 8 + depth * 14 + 17 + 14 }}
      title="Google Drive's newer version — click to open it (read-only)"
      onClick={() => void useDrive.getState().openCopy(pid, path)}
    >
      <Cloud size={12} className="shrink-0" />
      <span className="truncate">Drive version · {ago(link.remote.modifiedTime)}{by}</span>
    </div>
  )
}

function DriveMenu({ link, anchor, onClose }: { link: DriveLinkView; anchor: HTMLElement | null; onClose(): void }) {
  const pid = useApp((s) => s.projectId)
  const box = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: 0, top: 0 })
  const [history, setHistory] = useState<DriveRevision[] | null>(null)
  const [loadingHistory, setLoadingHistory] = useState(false)
  const d = useDrive.getState()
  // Under the badge, moved up as far as needed to stay on screen (and scrolling, if taller than it).
  useLayoutEffect(() => {
    const r = anchor?.getBoundingClientRect()
    if (!r) return
    const w = 320
    const h = box.current?.offsetHeight ?? 0
    const top = Math.max(8, Math.min(r.bottom + 4, window.innerHeight - 8 - h))
    setPos((p) => {
      const next = { left: Math.max(8, Math.min(window.innerWidth - w - 8, r.left - 8)), top }
      return p.left === next.left && p.top === next.top ? p : next
    })
  })
  useEffect(() => {
    const down = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node) && !anchor?.contains(e.target as Node)) onClose() }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('mousedown', down, true)
    window.addEventListener('keydown', key, true)
    return () => {
      window.removeEventListener('mousedown', down, true)
      window.removeEventListener('keydown', key, true)
    }
  }, [anchor, onClose])
  if (!pid) return null
  const path = link.path
  const deck = docKind(path) === 'pptx'
  const canCompare = comparable(path)
  const act = (f: () => unknown) => () => { onClose(); void f() }
  const item = (label: string, f: () => unknown, opts: { primary?: boolean; disabled?: string; icon?: typeof Cloud; data?: string; hint?: string } = {}) => {
    const I = opts.icon
    return (
      <button
        key={label}
        data-drive-action={opts.data ?? label}
        disabled={!!opts.disabled}
        title={opts.disabled}
        className={clsx('flex w-full items-start gap-2 rounded px-2 py-1 text-left text-[13px] disabled:opacity-45', opts.primary ? 'font-medium text-accent hover:bg-accent-soft' : 'hover:bg-black/5')}
        onClick={act(f)}
      >
        {I ? <I size={13} className="mt-[3px] shrink-0 text-ink-3" /> : <span className="w-[13px] shrink-0" />}
        <span className="min-w-0">
          {label}
          {opts.hint && <span className="block text-[11px] font-normal leading-snug text-ink-3">{opts.hint}</span>}
        </span>
      </button>
    )
  }
  const compareItem = () =>
    item('Compare with Drive’s version', () => d.compareWithDrive(pid, path), { icon: GitCompareArrows, data: 'compare', hint: 'Just look: the differences marked — nothing changes.' })
  /** A native deck: Google re-imports the whole deck from your .pptx (after a warning). */
  const replaceItem = () =>
    item('Replace the Google Slides deck…', async () => {
      const ok = await askConfirm(
        `Replace the content of the Google Slides deck “${link.remote.name}” with your ${path.split('/').pop()}?\n\n` +
          'Google re-imports the whole deck from the .pptx: some structure and formatting is overridden — comments attached to slides may come loose, charts become pictures, ' +
          'and anyone editing it right now sees it change. The deck keeps its name, link and sharing, and its previous version stays in Slides’ version history (File → Version history) if you need it back.\n\n' +
          'Your copy here then becomes Google’s version too, so the two stay the same (Deck Edit backs up the project first). This takes a few seconds.',
        'Replace the deck',
      )
      if (ok) await d.send(pid, path, true)
    }, { primary: true, icon: CloudUpload, data: 'replace-deck', disabled: link.canReplace ? undefined : 'You can only view this deck in Google Drive', hint: 'Google re-imports it from your .pptx — asks first.' })
  const actions: React.ReactNode[] = []
  switch (link.status) {
    case 'remote':
      actions.push(item('Get Drive’s version', () => d.get(pid, path), { primary: true, icon: CloudDownload, data: 'get', hint: 'Your copy becomes Drive’s version.' }))
      if (canCompare) actions.push(compareItem())
      break
    case 'local':
      if (link.native) actions.push(replaceItem())
      else actions.push(item('Send to Drive', () => d.send(pid, path), { primary: true, icon: CloudUpload, disabled: link.canSend ? undefined : 'You can only view this file in Google Drive', data: 'send', hint: 'Your copy becomes Drive’s newest version.' }))
      if (canCompare) actions.push(compareItem())
      break
    case 'both':
      if (deck) actions.push(item('Merge Drive’s changes into yours…', () => d.reviewDriveChanges(pid, path), { primary: true, icon: GitMerge, data: 'review', hint: 'Drive’s changes are taken and yours kept; you decide only where you both changed the same thing (or ask the AI). Apply, then send.' }))
      if (canCompare) actions.push(compareItem())
      actions.push(
        item('Replace mine with Drive’s version…', async () => {
          if (await askConfirm(`Replace your copy of ${path.split('/').pop()} with Google Drive’s version? Your changes here will be replaced (Deck Edit takes a backup of the project first).`, 'Replace'))
            await d.get(pid, path, true)
        }, { data: 'replace', hint: 'Drops your changes (a backup is kept).' }),
      )
      break
    case 'missing':
      actions.push(item('Get Drive’s version again', () => d.get(pid, path), { primary: true, icon: CloudDownload, data: 'get' }))
      break
    default:
      break
  }
  if (link.status !== 'gone' && link.status !== 'synced') actions.push(item('Open Drive’s version', () => d.openCopy(pid, path), { data: 'open-copy', hint: 'In a tab of its own, read-only.' }))

  const showHistory = async () => {
    setLoadingHistory(true)
    setHistory(await d.revisions(pid, path))
    setLoadingHistory(false)
  }

  return createPortal(
    <div
      ref={box}
      data-drive-menu={path}
      className="fixed z-[80] w-[320px] overflow-y-auto rounded-lg border border-hair bg-white p-1.5 text-ink shadow-xl"
      style={{ left: pos.left, top: pos.top, maxHeight: 'calc(100vh - 16px)' }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {history ? (
        // The version history: a page of its own in the popup (← back to the actions).
        <>
          <div className="flex items-center gap-1.5 px-1 pb-1.5 pt-0.5">
            <button className="rounded px-1.5 py-0.5 text-[12px] text-accent hover:bg-accent-soft" data-drive-history-back="" onClick={() => setHistory(null)}>← Back</button>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide text-ink-3"><History size={12} /> Drive’s version history</div>
              <div className="truncate text-[12px] font-medium" title={link.remote.name}>{link.remote.name}</div>
            </div>
          </div>
          <div className="border-t border-hair pt-1">
            <RevisionList pid={pid} path={path} revisions={history} canCompare={canCompare} slidesUrl={link.native ? link.remote.webViewLink : undefined} onPick={onClose} />
          </div>
        </>
      ) : (
      <>
      <div className="px-2 pb-1.5 pt-1">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-ink-3">
          <Cloud size={12} /> Google Drive{link.native ? ' · Google Slides deck' : ''}
        </div>
        <div className="truncate text-[13px] font-medium" title={link.remote.name}>{link.remote.name}</div>
        <div className="mt-0.5 text-xs text-ink-2" data-drive-sentence="">{sentence(link)}</div>
        {link.native && <div className="mt-0.5 text-[11px] text-ink-3">A Google Slides deck in Drive — here as an exported .pptx. Sending back replaces the whole deck (asked first).</div>}
        {link.error && <div className="mt-0.5 text-[11px] text-red-700">Last check: {link.error}</div>}
      </div>
      {actions.length > 0 && <div className="border-t border-hair pt-1">{actions}</div>}
      <div className="mt-1 border-t border-hair pt-1">
        {link.status !== 'gone' && (
          <button data-drive-action="history" className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-[13px] hover:bg-black/5" onClick={() => void showHistory()}>
            {loadingHistory ? <Loader2 size={13} className="animate-spin text-ink-3" /> : <History size={13} className="text-ink-3" />}
            Drive’s version history…
          </button>
        )}
        {link.remote.webViewLink && item('Open in Google Drive', () => window.open(link.remote.webViewLink!, '_blank', 'noopener'), { icon: ExternalLink, data: 'open-drive' })}
        {item('Check Drive now', () => d.check(pid), { icon: RefreshCw, data: 'check' })}
        {item('Unlink from Drive…', async () => {
          if (await askConfirm(`Stop linking ${path.split('/').pop()} to its Google Drive file? Both copies stay as they are; the file just won't show Drive's changes anymore.`, 'Unlink'))
            await d.unlink(pid, path)
        }, { icon: Unlink, data: 'unlink' })}
      </div>
      </>
      )}
    </div>,
    document.body,
  )
}

/**
 * Drive's versions of the file (newest first), under "Your copy": open one, or compare any two —
 * "Compare…" marks one (①), then "Compare with ①" on another (a version, or your copy) opens the
 * comparison, the older one as the base.
 */
function RevisionList({ pid, path, revisions, canCompare, slidesUrl, onPick }: { pid: string; path: string; revisions: DriveRevision[]; canCompare: boolean; slidesUrl?: string | null; onPick(): void }) {
  const d = useDrive.getState()
  const [marked, setMarked] = useState<string | null>(null)
  if (!revisions.length) return <div className="px-2 py-1 text-xs text-ink-3">No versions in Drive’s history.</div>
  const rows = [
    { id: 'local', label: 'Your copy (in Deck Edit)', sub: 'as it is now, with your changes', rev: null as DriveRevision | null },
    ...revisions.map((r) => ({
      id: r.id,
      label: `${when(r.modifiedTime)} · ${r.by ?? 'someone'}`,
      sub: [r.current && 'Drive now', r.synced && 'your copy started here', r.keepForever && 'kept forever'].filter(Boolean).join(' · '),
      rev: r as DriveRevision | null,
    })),
  ]
  /** Rows run newest to oldest: the one further down is the older. */
  const compare = (a: string, b: string) => {
    const ia = rows.findIndex((x) => x.id === a), ib = rows.findIndex((x) => x.id === b)
    const [newer, older] = ia < ib ? [a, b] : [b, a]
    onPick()
    void d.compareVersions(pid, path, older, newer)
  }
  const link = 'rounded px-1 text-[11px] text-accent hover:underline'
  return (
    <div className="px-1 pb-1" data-drive-history="">
      {revisions.some((r) => !r.available) && (
        // Google answers with the current deck for any older version of a Slides deck.
        <div data-drive-unavailable-note="" className="mx-1 mb-1.5 rounded bg-amber-50 px-1.5 py-1 text-[11px] leading-snug text-amber-900">
          Google only gives out the <b>current</b> version of a Slides deck. Older ones open here only if Deck Edit downloaded them while they were current.
          For the others: in {slidesUrl ? <button className="text-accent underline" onClick={() => window.open(slidesUrl, '_blank', 'noopener')}>Google Slides</button> : 'Google Slides'}, File → Version history →
          pick one → ⋮ → Make a copy, then add that copy with “Add from Google Drive”.
        </div>
      )}
      {canCompare && (
        <div className="px-1 pb-1 text-[10px] leading-snug text-ink-3">
          {marked ? 'Now pick what to compare ① with — another version, or your copy.' : 'To compare two versions: “Compare…” on one, then “Compare with ①” on the other.'}
        </div>
      )}
      {rows.map((r) => (
        <div key={r.id} className={clsx('group flex items-center gap-1.5 rounded px-1 py-0.5 text-xs hover:bg-black/5', marked === r.id && 'bg-amber-50 ring-1 ring-inset ring-amber-300', r.id === 'local' && 'mb-0.5 border-b border-hair pb-1')} data-revision={r.id}>
          <div className="min-w-0 flex-1">
            <div className={clsx('truncate', r.id === 'local' && 'font-medium')}>{r.label}</div>
            {r.sub && <div className="text-[10px] text-ink-3">{r.sub}</div>}
          </div>
          {r.rev && !r.rev.available && <span className="shrink-0 text-[10px] text-ink-3" data-rev-unavailable="" title="Google doesn't give out this older version, and Deck Edit didn't download it while it was current">only in Slides</span>}
          {r.rev?.available && <button className={link} data-rev-action="open" onClick={() => { onPick(); void d.openCopy(pid, path, r.id) }}>Open</button>}
          {canCompare && (!r.rev || r.rev.available) && (marked === null ? (
            <button className={link} data-rev-action="mark" title="Mark this version, then pick the one to compare it with" onClick={() => setMarked(r.id)}>Compare…</button>
          ) : marked === r.id ? (
            <span className="flex items-center gap-0.5">
              <span className="rounded bg-amber-500 px-1 text-[10px] font-semibold text-white" data-rev-marked="">①</span>
              <button className="rounded px-0.5 text-[11px] text-ink-3 hover:text-ink" title="Unmark" data-rev-action="unmark" onClick={() => setMarked(null)}>✕</button>
            </span>
          ) : (
            <button className={clsx(link, 'font-medium')} data-rev-action="compare-with" onClick={() => compare(marked, r.id)}>Compare with ①</button>
          ))}
        </div>
      ))}
    </div>
  )
}
