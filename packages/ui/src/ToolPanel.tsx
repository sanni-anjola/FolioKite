import { useState, type ReactNode } from 'react'
import { CheckCircle2, X } from 'lucide-react'
import type { Output } from '@foliokite/client'
import { size } from './App'
import './tools.css'

/** The panel beside the page for one tool: its settings, then its result. */
export function ToolPanel({
  title,
  output,
  saved,
  save,
  reset,
  close,
  children,
  result,
}: {
  title: string
  output?: Output
  saved: boolean
  save: () => void
  reset: () => void
  close: () => void
  children: ReactNode
  /** What to check before saving. */
  result: ReactNode
}) {
  return (
    <section className="sizePanel" aria-label={title}>
      <div className="row">
        <h2>{title}</h2>
        <button className="icon" aria-label={'Close ' + title.toLowerCase()} onClick={close}>
          <X />
        </button>
      </div>
      {output ? (
        <div className="resultInfo">
          <div className="success" role="status">
            <CheckCircle2 />
            {saved ? 'Copy saved' : 'Ready to save'}
          </div>
          <div className="compareHelp">{result}</div>
          <small className="resultNote">
            {size(output.bytes)} · Your original stays unchanged.
          </small>
          {!saved && (
            <button className="primary full" onClick={save}>
              Save result
            </button>
          )}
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
