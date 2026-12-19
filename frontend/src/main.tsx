import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App'
import { installShortcutLabels } from './shortcutLabels'
import { loadDragOut } from './components/dragOut'
import { startNavHistory } from './store/navHistory'
import { startDrive } from './store/driveStore'

// Windows / Linux: tooltips say Ctrl+… where the app writes ⌘….
installShortcutLabels()

// The desktop app: files can be dragged out of the Files list to other apps (components/dragOut.ts).
void loadDragOut()

// Back / forward through the files and slides you've been on.
startNavHistory()

// Google Drive: the sign-in and the project's Drive-linked files (store/driveStore.ts).
startDrive()

// Saved UI state from before the rename to Deck Edit (pdfedit-… / pptxedit-… keys: open project,
// tabs, panel sizes, drafts…) carries over once.
for (const store of [localStorage, sessionStorage]) {
  for (const key of Object.keys(store)) {
    const m = /^(?:pdfedit|pptxedit)-(.+)$/.exec(key)
    if (m && store.getItem(`deckedit-${m[1]}`) === null) store.setItem(`deckedit-${m[1]}`, store.getItem(key)!)
  }
}

// The page never scrolls (index.css): the panels scroll on their own. A focus or scrollIntoView can
// still scroll a clipping box, the page included — put it straight back.
const root = document.getElementById('root')!
const pinned = new Set<Element>([document.documentElement, document.body, root])
document.addEventListener(
  'scroll',
  (e) => {
    const el = e.target === document ? document.scrollingElement : e.target
    if (el instanceof Element && pinned.has(el) && (el.scrollTop || el.scrollLeft)) {
      el.scrollTop = 0
      el.scrollLeft = 0
    }
  },
  true,
)

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
