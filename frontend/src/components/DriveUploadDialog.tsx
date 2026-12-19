/**
 * Upload to Google Drive: files dropped on the GoogleDrive folder (from the project or Finder) —
 * where they go (My Drive, or a folder picked in Google's picker, in the browser) and, for decks,
 * as what (.pptx, keeping everything; or converted to Google Slides). Their linked copies then
 * appear in GoogleDrive/; files from the project stay where they were (store/driveStore.ts).
 */

import { useEffect, useState } from 'react'
import { CloudUpload } from 'lucide-react'
import { useDrive } from '../store/driveStore'
import { useApp } from '../store/appStore'

export function DriveUploadDialog() {
  const items = useDrive((s) => s.uploadAsk)
  const pid = useApp((s) => s.projectId)
  const [where, setWhere] = useState<'root' | 'folder'>('folder')
  const [convert, setConvert] = useState(false)
  const close = () => useDrive.getState().setUploadAsk(null)
  useEffect(() => {
    if (!items) return
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [items])
  if (!items || !pid) return null
  const decks = items.filter((i) => /\.pptx$/i.test(i.name)).length
  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/30" onMouseDown={close}>
      <div data-drive-upload="" role="dialog" aria-label="Upload to Google Drive" className="w-[440px] max-w-[calc(100vw-32px)] rounded-xl bg-white p-5 text-sm shadow-2xl" onMouseDown={(e) => e.stopPropagation()}>
        <div className="mb-2 flex items-center gap-2 font-semibold"><CloudUpload size={16} className="text-sky-700" /> Upload to Google Drive</div>
        <ul className="mb-3 max-h-32 overflow-y-auto text-xs text-ink-2">
          {items.slice(0, 10).map((i) => <li key={i.name} className="truncate">• {i.name}</li>)}
          {items.length > 10 && <li>…and {items.length - 10} more</li>}
        </ul>
        <div className="mb-1 text-xs font-medium text-ink-2">Where</div>
        <label className="flex items-center gap-2 py-0.5">
          <input type="radio" data-upload-where="folder" checked={where === 'folder'} onChange={() => setWhere('folder')} />
          A folder in Drive — pick it in your browser
        </label>
        <label className="flex items-center gap-2 py-0.5">
          <input type="radio" data-upload-where="root" checked={where === 'root'} onChange={() => setWhere('root')} />
          My Drive (top level)
        </label>
        {decks > 0 && (
          <>
            <div className="mb-1 mt-3 text-xs font-medium text-ink-2">{decks === 1 ? 'The deck' : 'Decks'}, as</div>
            <label className="flex items-start gap-2 py-0.5">
              <input type="radio" className="mt-1" data-upload-as="pptx" checked={!convert} onChange={() => setConvert(false)} />
              <span>PowerPoint (.pptx) <span className="block text-xs text-ink-3">Keeps everything; Send updates it later.</span></span>
            </label>
            <label className="flex items-start gap-2 py-0.5">
              <input type="radio" className="mt-1" data-upload-as="slides" checked={convert} onChange={() => setConvert(true)} />
              <span>Google Slides <span className="block text-xs text-ink-3">Converted by Google (charts become pictures); then Get only, like other Slides decks.</span></span>
            </label>
          </>
        )}
        <p className="mt-3 text-xs text-ink-3">The uploaded files appear in GoogleDrive/, linked to Drive. Files from the project stay where they are.</p>
        <div className="mt-4 flex justify-end gap-2">
          <button className="btn-ghost" onClick={close}>Cancel</button>
          <button className="btn-primary" data-upload-go="" onClick={() => void useDrive.getState().uploadToDrive(pid, items, where, convert)}>
            {where === 'folder' ? 'Choose folder…' : 'Upload'}
          </button>
        </div>
      </div>
    </div>
  )
}
