import { useEffect, useRef, useState } from 'react'
import {
  ArrowRight,
  Files,
  Images,
  ChevronRight,
  FolderOpen,
  Keyboard,
  LoaderCircle,
  LockKeyhole,
  Moon,
  Sun,
  X,
} from 'lucide-react'
import type { Client, DocumentInfo, Source, Rotation } from '@foliokite/client'
import { Kite, Landscape } from './Landscape'
import { Organizer } from './Organizer'
import { InstallationCheck } from './InstallationCheck'
import { Editor } from './Editor'
import { confirmDiscard } from './confirm'
import { repairNote } from './pages'
import '@fontsource-variable/dm-sans/index.css'
import './styles.css'

export const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'
export const size = (n: number) =>
  new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(
    n >= 1e9 ? n / 1e9 : n >= 1e6 ? n / 1e6 : n / 1e3,
  ) + (n >= 1e9 ? ' GB' : n >= 1e6 ? ' MB' : ' KB')
const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

function Shortcuts({ close, organizing }: { close: () => void; organizing: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  return (
    <dialog
      ref={dialog}
      onClose={close}
      onClick={(e) => {
        if (e.target === dialog.current) close()
      }}
      aria-label="Keyboard shortcuts"
    >
      <section>
        <div className="row">
          <h2>Keyboard shortcuts</h2>
          <button className="icon" aria-label="Close shortcuts" onClick={close}>
            <X />
          </button>
        </div>
        {[
          ['Open PDF', mod + ' O'],
          ...(organizing
            ? [
                ['Select all pages', mod + ' A'],
                ['Select a range', 'Shift + click'],
              ]
            : [
                ['Previous / next page', '←   →'],
                ['Rotate right', 'R'],
                ['Rotate left', 'Shift R'],
              ]),
          ['Undo', mod + ' Z'],
          [organizing ? 'Export pages' : 'Save a copy', mod + ' S'],
          [organizing ? 'Clear selection or go back' : 'Close document', 'Esc'],
          ['Keyboard shortcuts', '?'],
        ].map(([label, key]) => (
          <div className="keyline row" key={key}>
            {label}
            <kbd>{key}</kbd>
          </div>
        ))}
      </section>
    </dialog>
  )
}

export function App({ client }: { client: Client }) {
  const [doc, setDoc] = useState<DocumentInfo | null>(null)
  const [dark, setDark] = useState(() =>
    localStorage.theme
      ? localStorage.theme === 'dark'
      : matchMedia('(prefers-color-scheme: dark)').matches,
  )
  const [organizer, setOrganizer] = useState<{ plan: Rotation; dirty: boolean; page: number }>()
  const addDrop = useRef<(() => void) | null>(null)
  const [checking, setChecking] = useState(false)
  const [help, setHelp] = useState(false)
  const [drag, setDrag] = useState(false)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState('')
  const lock = useRef(false)
  const dirty = useRef(false)
  const timer = useRef<number>(undefined)
  const notify = (text: string) => {
    clearTimeout(timer.current)
    setNote(text)
    timer.current = window.setTimeout(() => setNote(''), 6000)
  }
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  }, [dark])
  const confirmClose = async () => !dirty.current || confirmDiscard('Discard unsaved changes?')
  async function close() {
    if (!doc || lock.current || !(await confirmClose()) || lock.current) return
    client.close(doc.id)
    dirty.current = false
    setOrganizer(undefined)
    setDoc(null)
    setNote('')
  }
  async function job(stage: string, action: () => Promise<void>) {
    if (lock.current) return
    lock.current = true
    setNote('')
    setBusy(stage)
    try {
      await action()
    } catch (e) {
      if (message(e) !== 'Cancelled') notify(message(e))
    } finally {
      lock.current = false
      setBusy('')
    }
  }
  async function open(source: Source) {
    if (lock.current || checking || help || !(await confirmClose())) return
    void job('Opening files', async () => {
      const next = await client.open(source, setBusy)
      if (next) {
        dirty.current = false
        setOrganizer(
          next.organize ? { plan: { all: 0, overrides: {} }, dirty: false, page: 1 } : undefined,
        )
        setDoc(next)
        const text = repairNote([next, ...(next.extra ?? [])])
        if (text) notify(text)
      }
    })
  }
  const openRef = useRef(open)
  openRef.current = open
  useEffect(() => {
    const off = client.events(
      (action) => {
        setDrag(action === 'enter' && !lock.current)
        if (action === 'drop' && !lock.current) {
          if (addDrop.current) addDrop.current()
          else openRef.current('drop')
        }
      },
      () => notify('Cancel the active job before closing FolioKite.'),
    )
    return () => {
      void off.then((fn) => fn())
    }
  }, [client])
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (help || checking || lock.current) return
      if (e.key === '?') setHelp(true)
      if (e.key === 'Escape' && !organizer) close()
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'o') {
        e.preventDefault()
        open('picker')
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })
  const onDirty = (value: boolean) => {
    if (doc && dirty.current !== value) {
      dirty.current = value
      client.setDirty?.(doc.id, value)
    }
  }
  const utilities = (
    <div className="utilities">
      <button
        className="shortcutBtn"
        onClick={() => setHelp(true)}
        title="Keyboard shortcuts (?)"
        aria-label="Keyboard shortcuts"
      >
        <Keyboard />
        <span>Shortcuts</span>
      </button>
      <span className="divider" />
      <button
        className="icon"
        aria-label={dark ? 'Use light mode' : 'Use dark mode'}
        title={dark ? 'Use light mode' : 'Use dark mode'}
        onClick={() => {
          localStorage.theme = dark ? 'light' : 'dark'
          setDark(!dark)
        }}
      >
        {dark ? <Sun /> : <Moon />}
      </button>
    </div>
  )
  const brand = (
    <span className="brand">
      <Kite logo />
      FolioKite
    </span>
  )
  return (
    <div className={'shell' + (drag ? ' dragging' : '')}>
      <div className="contents" inert={!!busy}>
        {!doc ? (
          <>
            <header>
              {brand}
              {utilities}
            </header>
            <main className="home">
              <div className="welcome">
                <div className="dropArea" onClick={() => open('picker')}>
                  <Landscape />
                  <div className="invitation">
                    <Kite />
                    <h1>
                      {drag
                        ? 'Release to open'
                        : client.organizer
                          ? 'Drop PDFs or images here'
                          : 'Drop a PDF here'}
                    </h1>
                    <p>
                      {client.sizes
                        ? 'Compress, organize, convert and make scans searchable.'
                        : 'Preview, rotate, and save a copy.'}
                    </p>
                    <button
                      className="primary openButton"
                      onClick={(e) => {
                        e.stopPropagation()
                        open('picker')
                      }}
                    >
                      <FolderOpen />
                      Open PDF <kbd>{mod} O</kbd>
                    </button>
                  </div>
                </div>
                {client.organizer && (
                  <div className="quickTools">
                    <button onClick={() => open('merge')}>
                      <Files />
                      Merge PDFs
                    </button>
                    <button onClick={() => open('images')}>
                      <Images />
                      Images to PDF
                    </button>
                  </div>
                )}
                <button className="sample" onClick={() => open('sample')}>
                  <span className="miniCover" aria-hidden>
                    Alpine
                  </span>
                  <span>
                    <strong>Try a sample PDF</strong>
                    <small>
                      Alpine Journal <span>·</span> 6 pages
                    </small>
                  </span>
                  <ArrowRight />
                </button>
              </div>
            </main>
            <footer>
              <LockKeyhole />
              Your files stay on this device
              {client.checkInstallation && (
                <>
                  <span aria-hidden="true">·</span>
                  <button className="checkLink" onClick={() => setChecking(true)}>
                    Check installation
                  </button>
                </>
              )}
            </footer>
          </>
        ) : (
          <>
            {!doc.organize && (
              <div className="contents" style={organizer ? { display: 'none' } : undefined}>
                <Editor
                  organize={
                    client.organizer
                      ? (plan, dirty, page) => setOrganizer({ plan, dirty, page })
                      : undefined
                  }
                  key={doc.id}
                  {...{ doc, client, utilities, close, job, setBusy }}
                  blocked={help || !!busy || !!organizer}
                  onDirty={organizer ? () => {} : onDirty}
                  save={(plan, markSaved, resultId) => {
                    void job('Choose a destination', async () => {
                      const result = await client.save(doc.id, plan, setBusy, resultId)
                      if (result) {
                        markSaved()
                        notify('Saved ' + result.name + ' · ' + size(result.bytes))
                      }
                    })
                  }}
                />
              </div>
            )}
            {organizer && (
              <Organizer
                key={doc.id}
                {...{ doc, client, utilities, job, setBusy, notify, onDirty, addDrop }}
                initial={organizer}
                blocked={help || !!busy}
                back={async () => {
                  if (doc.organize) {
                    await close()
                    return
                  }
                  if (!(await confirmClose()) || lock.current) return
                  client.organizer!.release(doc.id)
                  setOrganizer(undefined)
                  onDirty(organizer.dirty)
                }}
              />
            )}
          </>
        )}
        {checking && client.checkInstallation && (
          <InstallationCheck run={client.checkInstallation} close={() => setChecking(false)} />
        )}
        {help && <Shortcuts organizing={!!organizer} close={() => setHelp(false)} />}
      </div>
      {busy && (
        <div className="scrim">
          <section className="status" role="status">
            <LoaderCircle className="spin" />
            {busy}
            <button autoFocus onClick={() => client.cancel()}>
              Cancel
            </button>
          </section>
        </div>
      )}
      {drag && doc && (
        <div className="scrim">
          <div className="status">
            <FolderOpen />
            {organizer ? 'Release to add files' : 'Release to open'}
            <ChevronRight />
          </div>
        </div>
      )}
      {note && (
        <div role="alert" className="toast">
          <span>{note}</span>
          <button aria-label="Dismiss" onClick={() => setNote('')}>
            <X size={16} />
          </button>
        </div>
      )}
    </div>
  )
}
