/**
 * Help pages that come with the app (frontend/src/help/*.md, built into it): opened from a link
 * in a dialog, shown read-only over the app — they aren't files of any project. Web links in them
 * open in the browser.
 */

import { useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { BookOpen, X } from 'lucide-react'
import googleDriveSetup from '../help/googleDriveSetup.md?raw'

const DOCS = {
  'google-drive-setup': googleDriveSetup,
} as const

export type HelpDocName = keyof typeof DOCS

/** Show a help page over the app until it's closed. */
export function openHelp(name: HelpDocName) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const close = () => {
    root.unmount()
    host.remove()
  }
  root.render(<HelpDocViewer text={DOCS[name]} onClose={close} />)
}

function HelpDocViewer({ text, onClose }: { text: string; onClose(): void }) {
  useEffect(() => {
    // (Capture, ahead of the dialog it was opened from: Escape closes just this.)
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [onClose])
  const title = /^#\s+(.+)$/m.exec(text)?.[1] ?? 'Help'
  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/30" onMouseDown={onClose}>
      <div
        data-help-doc=""
        role="dialog"
        aria-label={title}
        className="flex max-h-[calc(100vh-48px)] w-[760px] max-w-[calc(100vw-32px)] flex-col rounded-xl bg-white shadow-2xl"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-hair px-5 py-3 text-sm font-semibold">
          <BookOpen size={15} className="text-sky-700" />
          <span className="min-w-0 flex-1 truncate">{title}</span>
          <button className="icon-btn" title="Close (Esc)" onClick={onClose}><X size={15} /></button>
        </div>
        <div className="prose prose-sm min-h-0 max-w-none overflow-y-auto px-6 py-4 text-ink prose-headings:text-ink prose-h1:hidden prose-pre:text-xs prose-table:text-xs prose-code:before:content-none prose-code:after:content-none">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              a: ({ href, children }) => (
                <a
                  href={href}
                  onClick={(e) => {
                    e.preventDefault()
                    if (href && /^https?:/.test(href)) window.open(href, '_blank', 'noopener')
                  }}
                >
                  {children}
                </a>
              ),
            }}
          >
            {text}
          </ReactMarkdown>
        </div>
      </div>
    </div>
  )
}
