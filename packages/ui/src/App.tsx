import { useEffect, useRef, useState } from 'react'
import { ChevronRight, FolderOpen, Keyboard, LoaderCircle, Moon, Sun, X } from 'lucide-react'
import type {
  Client,
  DocumentInfo,
  LockedFile,
  Opened,
  Place,
  Shelf,
  Source,
} from '@foliokite/client'
import { Home } from './Home'
import { keepWindowStill } from './reveal'
import type { Paper } from './layout'
import { InstallationCheck } from './InstallationCheck'
import { OpenFile, type Handle } from './OpenFile'
import { TabStrip } from './Tabs'
import { PasswordDialog } from './PasswordDialog'
import { confirmDiscard } from './confirm'
import { repairNote } from './pages'
import { letters, mac, mod } from './keys'
import '@fontsource-variable/dm-sans/index.css'
import './styles.css'

export const size = (n: number) =>
  new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(
    n >= 1e9 ? n / 1e9 : n >= 1e6 ? n / 1e6 : n / 1e3,
  ) + (n >= 1e9 ? ' GB' : n >= 1e6 ? ' MB' : ' KB')
const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

const files: Keys = {
  title: 'Files',
  keys: [
    ['Open PDF', mod + ' O'],
    ['Close this file', mod + ' W'],
    ['Next file', 'Ctrl Tab'],
    ['Previous file', 'Ctrl Shift Tab'],
    ['Save a copy', mod + ' S'],
    ['Print', mod + ' P'],
    ['Undo', mod + ' Z'],
    ['This list', '?'],
  ],
}
type Keys = { title: string; keys: [label: string, ...keys: string[]][] }
const readingKeys: Keys[] = [
  {
    title: 'Move around',
    keys: [
      ['Next page', '→'],
      ['Previous page', '←'],
      ['Scroll', '↑', '↓'],
      ['One screen on', 'Space'],
      ['First and last page', 'Home', 'End'],
      ['Go to a page', 'G'],
      ['Find words', mod + ' F'],
      ['Bookmark this page', mod + ' D'],
    ],
  },
  {
    title: 'Tools',
    keys: [
      ['Show or hide the tools', 'T'],
      ['Find a tool by name', mod + ' K'],
      ['Highlight', 'H'],
      ['Underline', 'U'],
      ['Note', 'N'],
      ['Draw', 'D'],
      ['Fill in and sign', 'S'],
      ['Close what is open', 'Esc'],
    ],
  },
  {
    title: 'View',
    keys: [
      ['Zoom in and out', mod + ' +', mod + ' −'],
      ['Fit page', mod + ' 0'],
      ['Actual size', mod + ' 1'],
      ['Fit width', mod + ' 2'],
      ['Rotate the view', 'R'],
      ['Reader mode', 'M'],
    ],
  },
  files,
]
const organizingKeys: Keys[] = [
  {
    title: 'Pages',
    keys: [
      ['Select all pages', mod + ' A'],
      ['Select a range', 'Shift + click'],
      ['Export pages', mod + ' S'],
      ['Clear selection or go back', 'Esc'],
    ],
  },
  { ...files, keys: files.keys.filter(([label]) => label !== 'Save a copy' && label !== 'Print') },
]

function Shortcuts({ close, organizing }: { close: () => void; organizing: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [single, setSingle] = useState(letters.on)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  return (
    <dialog
      ref={dialog}
      className="shortcuts"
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
        <div className="keyGroups">
          {(organizing ? organizingKeys : readingKeys).map(({ title, keys }) => (
            <section key={title}>
              <h3>{title}</h3>
              {keys.map(([label, ...list]) => (
                <div
                  className={!single && /^[A-Z]$/.test(list[0]) ? 'keyline off' : 'keyline'}
                  key={label}
                >
                  {label}
                  <span>
                    {list.map((key) => (
                      <kbd key={key}>{key}</kbd>
                    ))}
                  </span>
                </div>
              ))}
            </section>
          ))}
        </div>
        {!organizing && (
          <label className="check">
            <input
              type="checkbox"
              checked={single}
              onChange={(e) => {
                letters.on = e.target.checked
                setSingle(e.target.checked)
              }}
            />
            <span>
              Use single letters as shortcuts
              <small>Turn this off if you control the computer with your voice.</small>
            </span>
          </label>
        )}
      </section>
    </dialog>
  )
}

type Tab = { doc: DocumentInfo; place?: Place; dirty: boolean }

export function App({ client }: { client: Client }) {
  const [tabs, setTabs] = useState<Tab[]>([])
  /** The file in front. Undefined shows the home screen. */
  const [current, setCurrent] = useState<number>()
  // What just changed, for code that runs before React draws it.
  const now = useRef({ tabs, current })
  const put = (next: Partial<typeof now.current>) => {
    now.current = { ...now.current, ...next }
    setTabs(now.current.tabs)
    setCurrent(now.current.current)
  }
  const handles = useRef(new Map<number, Handle>())
  const [dark, setDark] = useState(() =>
    localStorage.theme
      ? localStorage.theme === 'dark'
      : matchMedia('(prefers-color-scheme: dark)').matches,
  )
  const [paper, setPaper] = useState<Paper>(() =>
    localStorage.paper === 'sepia' || localStorage.paper === 'night'
      ? localStorage.paper
      : 'original',
  )
  const [shelf, setShelf] = useState<Shelf>()
  const [checking, setChecking] = useState(false)
  const [help, setHelp] = useState(false)
  const [drag, setDrag] = useState(false)
  const [closing, setClosing] = useState<Tab>()
  const prompt = useRef<HTMLDialogElement>(null)
  useEffect(keepWindowStill, [])
  useEffect(() => {
    if (closing) prompt.current?.showModal()
  }, [closing])
  const [locked, setLocked] = useState<LockedFile>()
  const asking = useRef(false)
  const ask = (file?: LockedFile) => {
    asking.current = !!file
    setLocked(file)
  }
  const [pending, setPending] = useState(0)
  const [note, setNote] = useState('')
  const [busy, drawBusy] = useState('')
  const stage = useRef('')
  const setBusy = (text: string) => {
    stage.current = text
    drawBusy(text)
  }
  const lock = useRef(false)
  const timer = useRef<number>(undefined)
  const notify = (text: string) => {
    clearTimeout(timer.current)
    setNote(text)
    timer.current = window.setTimeout(() => setNote(''), 6000)
  }
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  }, [dark])
  const home = current === undefined
  useEffect(() => {
    if (!home || !client.library) return
    let live = true
    // Without the list the home screen simply shows its usual invitation.
    client.library.list().then(
      (list) => live && setShelf(list),
      () => {},
    )
    return () => {
      live = false
    }
  }, [home, client])
  const reshelve = (change: Promise<Shelf>) => void change.then(setShelf, (e) => notify(message(e)))

  const organizing = () => {
    const id = now.current.current
    return id !== undefined && !!handles.current.get(id)?.organizing
  }
  /** Whether something waits for an answer first. */
  const waiting = () =>
    help || checking || asking.current || !!document.querySelector('dialog[open]')
  // Text recognition runs beside the page instead of in front of it. Anything
  // else that needs the engine has to wait, so say why nothing happens.
  const engaged = () => {
    if (lock.current && !stage.current)
      notify('Wait for the current task to finish, or cancel it first.')
    return lock.current
  }
  async function run(stage: string, action: () => Promise<void>) {
    if (engaged()) return false
    lock.current = true
    setNote('')
    setBusy(stage)
    try {
      await action()
      return true
    } catch (e) {
      if (message(e) !== 'Cancelled') notify(message(e))
      return false
    } finally {
      lock.current = false
      setBusy('')
    }
  }
  const job = async (stage: string, action: () => Promise<void>) => void (await run(stage, action))
  const show = (id?: number) => put({ current: id })
  function remove(id: number) {
    const { tabs, current } = now.current
    const at = tabs.findIndex((t) => t.doc.id === id)
    const rest = tabs.filter((t) => t.doc.id !== id)
    put({
      tabs: rest,
      current: current === id ? (rest[at] ?? rest[at - 1])?.doc.id : current,
    })
  }
  function finish(id: number) {
    handles.current.get(id)?.leave.current?.()
    client.close(id)
    setNote('')
    remove(id)
  }
  async function close(id: number) {
    const tab = now.current.tabs.find((t) => t.doc.id === id)
    if (!tab || waiting() || engaged()) return
    if (!tab.dirty) return finish(id)
    // Show what the question is about.
    show(id)
    const handle = handles.current.get(id)
    if (!handle?.organizing && handle?.save.current) setClosing(tab)
    else if ((await confirmDiscard('Discard unsaved changes?')) && !lock.current) finish(id)
  }
  const waitingFiles = () => client.pending?.().then(setPending, () => {})
  function open(source: Source | number) {
    if (waiting() || engaged()) return
    void run('Opening files', async () => {
      const next = await (
        typeof source === 'number'
          ? client.library!.open(source, setBusy)
          : client.open(source, setBusy)
      ).finally(() => source === 'system' && void waitingFiles())
      await accept(next)
    }).then((done) => done && source === 'system' && queueRef.current())
  }
  /** Open another file behind the current one, to compare the two. */
  const behind = useRef(false)
  async function add() {
    if (waiting() || engaged()) return undefined
    let file: DocumentInfo | undefined
    await run('Opening files', async () => {
      const next = await client.open('picker', setBusy)
      if (!next) return
      if ('open' in next) {
        file = now.current.tabs.find((t) => t.doc.id === next.open)?.doc
        return
      }
      behind.current = true
      await accept(next)
      if (!('challenge' in next) && !next.organize) file = next
    })
    return file
  }
  async function accept(next: Opened) {
    if (!next) return
    if ('open' in next) {
      if (now.current.tabs.some((t) => t.doc.id === next.open)) show(next.open)
      return
    }
    if ('challenge' in next) {
      ask(next)
      return
    }
    ask()
    const place = next.organize
      ? undefined
      : await client.library?.enter(next.id).catch(() => undefined)
    // Several pictures or PDFs at once are new pages to put together.
    const stay = behind.current && !next.organize
    behind.current = false
    put({
      tabs: [...now.current.tabs, { doc: next, place, dirty: false }],
      current: stay ? now.current.current : next.id,
    })
    const text = repairNote([next, ...(next.extra ?? [])])
    if (text) notify(text)
  }
  function cancelPassword() {
    if (locked) void client.passwords?.forget(locked.challenge)
    behind.current = false
    ask()
    // Once the question is gone from the screen, go on with any other files.
    setTimeout(() => queueRef.current())
  }
  function unlock(password: string) {
    if (!locked || !client.passwords) return
    void run('Opening protected PDF', async () => {
      try {
        await accept(await client.passwords!.unlock(locked.challenge, password))
      } catch (error) {
        cancelPassword()
        throw error
      }
    }).then((done) => done && queueRef.current())
  }
  function lockDocument(doc: DocumentInfo) {
    if (!doc.permissions?.lockable) return
    void job('Locking PDF', async () => {
      handles.current.get(doc.id)?.leave.current?.()
      remove(doc.id)
      ask(await client.passwords!.lock(doc.id))
    })
  }
  const openRef = useRef(open)
  openRef.current = open
  // Files from outside open one after the other, each in its own tab.
  const queueRef = useRef(() => {})
  queueRef.current = () => {
    void client
      .pending?.()
      .then((count) => {
        setPending(count)
        if (count && !lock.current && !waiting()) openRef.current('system')
      })
      .catch(() => {})
  }
  const closeRef = useRef(close)
  closeRef.current = close
  useEffect(() => {
    const off = client.events(
      (action) => {
        setDrag(action === 'enter' && !lock.current)
        if (action === 'drop' && !lock.current && !document.querySelector('dialog[open]')) {
          const id = now.current.current
          const add = id !== undefined && handles.current.get(id)?.drop.current
          if (add) add()
          else openRef.current('drop')
        }
      },
      () => notify('Cancel the active job before closing FolioKite.'),
      () => queueRef.current(),
      (name) => {
        const id = now.current.current
        if (name === 'open') openRef.current('picker')
        else if (id !== undefined) void closeRef.current(id)
      },
    )
    void off.then(() => queueRef.current())
    return () => {
      void off.then((fn) => fn())
    }
  }, [client])
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (busy || e.defaultPrevented || waiting()) return
      const letter = e.key.toLowerCase()
      if (e.key === 'Tab' && e.ctrlKey && tabs.length) {
        e.preventDefault()
        const at = tabs.findIndex((t) => t.doc.id === current)
        const step = e.shiftKey ? -1 : 1
        const next = at < 0 ? (step > 0 ? 0 : tabs.length - 1) : at + step
        show(tabs[(next + tabs.length) % tabs.length].doc.id)
        return
      }
      // On a Mac the menu of the app has this key.
      if (letter === 'w' && e.ctrlKey && !mac && current !== undefined) {
        e.preventDefault()
        void close(current)
        return
      }
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      )
        return
      if (e.key === '?') setHelp(true)
      if ((e.metaKey || e.ctrlKey) && letter === 'o') {
        e.preventDefault()
        open('picker')
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })
  const setDirty = (id: number, dirty: boolean) => {
    const tab = now.current.tabs.find((t) => t.doc.id === id)
    if (!tab || tab.dirty === dirty) return
    client.setDirty?.(id, dirty)
    put({ tabs: now.current.tabs.map((t) => (t === tab ? { ...t, dirty } : t)) })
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
  const strip = tabs.length > (home ? 0 : 1)
  return (
    <div className={'shell' + (drag ? ' dragging' : '')}>
      <div className="contents" inert={!!busy}>
        {!!pending && !busy && (
          <div className="pendingFiles">
            {pending} {pending === 1 ? 'PDF' : 'PDFs'} waiting
            <button className="toolBtn" onClick={() => open('system')}>
              Open next
            </button>
            <button
              className="icon"
              aria-label="Clear waiting files"
              onClick={() => void client.pending?.(true).then(setPending)}
            >
              <X />
            </button>
          </div>
        )}
        {strip && (
          <TabStrip
            tabs={tabs.map(({ doc, dirty }) => ({
              id: doc.id,
              name: doc.extra?.length ? doc.extra.length + 1 + ' files' : doc.name,
              dirty,
            }))}
            current={current}
            show={show}
            close={(id) => void close(id)}
            add={() => open('picker')}
          />
        )}
        <div className="desk">
          {home && (
            <div className="openFile">
              <Home
                {...{ client, utilities, strip, drag, shelf, open }}
                forget={(key) => reshelve(client.library!.forget(key))}
                keep={(on) => reshelve(client.library!.keep(on))}
                check={client.checkInstallation && (() => setChecking(true))}
              />
            </div>
          )}
          {tabs.map(({ doc, place }) => (
            <OpenFile
              key={doc.id}
              {...{ client, doc, place, utilities, handles, job, setBusy, notify, paper }}
              active={doc.id === current}
              alone={!strip}
              busy={help || checking || !!busy || !!closing || !!locked}
              dirty={() => !!now.current.tabs.find((t) => t.doc.id === doc.id)?.dirty}
              onDirty={(value) => setDirty(doc.id, value)}
              others={{
                files: tabs.flatMap((t) => (t.doc.id === doc.id || t.doc.organize ? [] : [t.doc])),
                add,
              }}
              home={() => show()}
              close={() => void close(doc.id)}
              lockDocument={() => lockDocument(doc)}
              setPaper={(next) => {
                localStorage.paper = next
                setPaper(next)
              }}
            />
          ))}
        </div>
        {locked && !busy && (
          <PasswordDialog
            mode="open"
            name={locked.name}
            retry={locked.retry}
            submit={unlock}
            close={cancelPassword}
          />
        )}
        {closing && (
          <dialog
            className="switchDocument"
            aria-label="Unsaved changes"
            ref={prompt}
            onCancel={() => setClosing(undefined)}
          >
            <section>
              <h2>Save your changes?</h2>
              <p>
                Save a copy of {closing.doc.name} before closing it. Your original stays unchanged.
              </p>
              <div className="row">
                <button className="toolBtn" onClick={() => setClosing(undefined)}>
                  Cancel
                </button>
                <button
                  className="toolBtn"
                  onClick={() => {
                    setClosing(undefined)
                    finish(closing.doc.id)
                  }}
                >
                  Discard
                </button>
                <button
                  className="primary"
                  onClick={async () => {
                    setClosing(undefined)
                    const { id } = closing.doc
                    if (await handles.current.get(id)?.save.current?.()) finish(id)
                  }}
                >
                  Save a copy
                </button>
              </div>
            </section>
          </dialog>
        )}
        {checking && client.checkInstallation && (
          <InstallationCheck run={client.checkInstallation} close={() => setChecking(false)} />
        )}
        {help && <Shortcuts organizing={organizing()} close={() => setHelp(false)} />}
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
      {drag && !home && (
        <div className="scrim">
          <div className="status">
            <FolderOpen />
            {organizing() ? 'Release to add files' : 'Release to open'}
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
