import { useState, type ReactNode } from 'react'
import { ArrowRight, Files, FolderOpen, Images, LockKeyhole, X } from 'lucide-react'
import type { Client, Shelf, Source } from '@foliokite/client'
import { Kite, Landscape } from './Landscape'
import { mod } from './keys'
import './home.css'

const few = 4

/** Files to go on with. The list lives on this computer and people can empty it. */
function Recents({
  shelf,
  open,
  forget,
  keep,
}: {
  shelf: Shelf
  open: (key: number) => void
  forget: (key?: number) => void
  keep: (on: boolean) => void
}) {
  const [all, setAll] = useState(false)
  const shown = all ? shelf.items : shelf.items.slice(0, few)
  return (
    <section className="recents" aria-label="Continue reading">
      <h2>Continue reading</h2>
      <ul>
        {shown.map(({ key, name, page, pages }) => (
          <li key={key}>
            <button className="recent" title={name} onClick={() => open(key)}>
              <i aria-hidden>{name.trim().slice(0, 1).toUpperCase() || 'P'}</i>
              <span>
                <strong>{name.replace(/\.pdf$/i, '')}</strong>
                <small>
                  Page {page} of {pages}
                </small>
                <span className="progress" aria-hidden>
                  <span style={{ width: (page / pages) * 100 + '%' }} />
                </span>
              </span>
            </button>
            <button
              className="icon"
              aria-label={'Remove ' + name + ' from this list'}
              title="Remove from this list"
              onClick={() => forget(key)}
            >
              <X />
            </button>
          </li>
        ))}
      </ul>
      {shelf.items.length > few && (
        <button className="checkLink" onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : 'Show all ' + shelf.items.length}
        </button>
      )}
      <p>
        This list stays on this computer.
        <button className="checkLink" onClick={() => forget()}>
          Clear it
        </button>
        <button
          className="checkLink"
          title="Clears the list and stops adding files to it. Your bookmarks stay."
          onClick={() => keep(false)}
        >
          Turn it off
        </button>
      </p>
    </section>
  )
}

export function Home({
  client,
  utilities,
  strip,
  drag,
  open,
  shelf,
  forget,
  keep,
  check,
}: {
  client: Client
  utilities: ReactNode
  /** Whether the row of open files already shows the logo. */
  strip: boolean
  drag: boolean
  open: (source: Source | number) => void
  shelf?: Shelf
  forget: (key?: number) => void
  keep: (on: boolean) => void
  check?: () => void
}) {
  const recents = !!shelf?.items.length
  return (
    <>
      <header>
        <span className="brand">
          {!strip && <Kite logo />}
          FolioKite
        </span>
        {utilities}
      </header>
      <main className={recents ? 'home withRecents' : 'home'}>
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
                  ? 'Read, comment, sign, organize and make files smaller.'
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
          {recents && <Recents shelf={shelf} open={open} forget={forget} keep={keep} />}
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
        {shelf && !shelf.keep && (
          <>
            <span aria-hidden="true">·</span>
            <button className="checkLink" onClick={() => keep(true)}>
              Show recent files here
            </button>
          </>
        )}
        {check && (
          <>
            <span aria-hidden="true">·</span>
            <button className="checkLink" onClick={check}>
              Check installation
            </button>
          </>
        )}
      </footer>
    </>
  )
}
