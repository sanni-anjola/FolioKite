import { useState, type ReactNode } from 'react'
import { CheckCircle2, SlidersHorizontal } from 'lucide-react'
import type { Output } from '@foliokite/client'
import { size } from './App'
import { PanelHead } from './ToolsPanel'
import './tools.css'

/** The panel beside the page for one tool: its settings, then its result. */
export function ToolPanel({
  title,
  done,
  output,
  saved,
  save,
  next,
  reset,
  close,
  children,
  result,
}: {
  title: string
  /** What the tool did, once there is a result. */
  done: string
  output?: Output
  saved: boolean
  save: () => void
  /** Go on with another tool on top of this result. */
  next: () => void
  reset: () => void
  close: () => void
  children: ReactNode
  /** What to check before saving. */
  result: ReactNode
}) {
  return (
    <section className="sizePanel" aria-label={title}>
      <PanelHead title={title} close={close} />
      {output ? (
        <div className="resultInfo">
          <div className="success" role="status">
            <CheckCircle2 />
            {done}
          </div>
          <div className="compareHelp">{result}</div>
          <small className="resultNote">{size(output.bytes)}</small>
          <GoOn {...{ saved, save, next }} />
          <button className="textBtn" onClick={reset}>
            Change settings
          </button>
        </div>
      ) : (
        children
      )}
    </section>
  )
}

/** Save now, or do more first. Both work, so say so. */
export function GoOn({
  saved,
  save,
  next,
}: {
  saved: boolean
  save: () => void
  next: () => void
}) {
  return (
    <>
      {saved ? (
        <p className="goOn">Copy saved. You can still do more and save again.</p>
      ) : (
        <p className="goOn">
          Carry on with another tool. Everything is saved together when you are ready.
        </p>
      )}
      <button className={saved ? 'primary full' : 'secondary full'} onClick={next}>
        <SlidersHorizontal />
        Next tool
      </button>
      {!saved && (
        <button className="primary full" onClick={save}>
          Save a copy
        </button>
      )}
    </>
  )
}

export type Span = { from: number; to: number }
type Scope = 'page' | 'all' | 'range'
/** Which pages a tool changes. */
export function useSpan(page: number, pages: number, first: Scope) {
  const [scope, setScope] = useState<Scope>(first)
  const [from, setFrom] = useState('1')
  const [to, setTo] = useState(String(pages))
  const range = { from: Number(from), to: Number(to) }
  const span: Span | undefined =
    scope === 'page'
      ? { from: page, to: page }
      : scope === 'all'
        ? { from: 1, to: pages }
        : Number.isInteger(range.from) &&
            Number.isInteger(range.to) &&
            range.from >= 1 &&
            range.from <= range.to &&
            range.to <= pages
          ? range
          : undefined
  const names: [Scope, string][] = [
    ['page', 'This page'],
    ['all', 'All pages'],
    ['range', 'Range'],
  ]
  const picker = pages > 1 && (
    <>
      <div className="mode scope" role="group" aria-label="Pages to change">
        {names.map(([id, name]) => (
          <button type="button" key={id} aria-pressed={scope === id} onClick={() => setScope(id)}>
            {name}
          </button>
        ))}
      </div>
      {scope === 'range' && (
        <div className="fields">
          <label>
            From page
            <input
              inputMode="numeric"
              value={from}
              onChange={(e) => setFrom(e.target.value.replace(/\D/g, ''))}
            />
          </label>
          <label>
            To page
            <input
              inputMode="numeric"
              value={to}
              onChange={(e) => setTo(e.target.value.replace(/\D/g, ''))}
            />
          </label>
        </div>
      )}
      {!span && <p role="alert">Choose pages from 1 to {pages}.</p>}
    </>
  )
  return { span, picker }
}
