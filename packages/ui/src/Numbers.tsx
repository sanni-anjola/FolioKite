import { useEffect, useState } from 'react'
import type { Output, Task } from '@foliokite/client'
import { doneText } from './Changes'
import { ToolPanel, useSpan } from './ToolPanel'

export type Numbers = Extract<Task, { kind: 'number' }>
const styles = [
  ['plain', '1'],
  ['total', '1 / 9'],
  ['words', 'Page 1 of 9'],
] as const
const places = [
  [true, 'left', 'Top left'],
  [true, 'center', 'Top center'],
  [true, 'right', 'Top right'],
  [false, 'left', 'Bottom left'],
  [false, 'center', 'Bottom center'],
  [false, 'right', 'Bottom right'],
] as const

/** Where a number will stand, drawn over the page as people see it. */
export function NumberLayer({
  numbers: t,
  n,
  scale,
}: {
  numbers?: Numbers
  n: number
  /** Screen pixels in a point. */
  scale: number
}) {
  if (!t || n < t.from || n > t.to) return null
  const value = t.start + n - t.from
  const total = t.start + t.to - t.from
  const margin = t.margin * scale
  return (
    <span
      className="pageNumber"
      aria-hidden
      style={{
        fontSize: t.size * scale,
        ...(t.top ? { top: margin } : { bottom: margin }),
        ...(t.side === 'left'
          ? { left: margin }
          : t.side === 'right'
            ? { right: margin }
            : { left: '50%', translate: '-50% 0' }),
      }}
    >
      {t.style === 'plain'
        ? value
        : t.style === 'total'
          ? value + ' / ' + total
          : 'Page ' + value + ' of ' + total}
    </span>
  )
}

export function NumberPanel({
  page,
  pages,
  preview,
  prepare,
  ...panel
}: {
  page: number
  pages: number
  preview: (numbers?: Numbers) => void
  prepare: (task: Task) => void
  output?: Output
  saved: boolean
  save: () => void
  next: () => void
  reset: () => void
  close: () => void
}) {
  const { span, picker } = useSpan(page, pages, 'all')
  const [style, setStyle] = useState<Numbers['style']>('plain')
  const [place, setPlace] = useState(4)
  const [start, setStart] = useState('1')
  const [size, setSize] = useState(10)
  const [top, side] = places[place]
  const task: Numbers | undefined =
    span && start
      ? { kind: 'number', ...span, start: Number(start), style, side, top, size, margin: 28 }
      : undefined
  useEffect(() => preview(task), [JSON.stringify(task)])
  return (
    <ToolPanel
      title="Page numbers"
      done={doneText('number')}
      {...panel}
      result={<p>Go through the pages and check that no number covers other content.</p>}
    >
      <p>The page shows where the numbers will be.</p>
      {picker}
      <span className="panelLabel">Position</span>
      <div className="places" role="group" aria-label="Position">
        {places.map(([, , name], i) => (
          <button
            key={name}
            aria-label={name}
            title={name}
            aria-pressed={place === i}
            onClick={() => setPlace(i)}
          >
            <i />
          </button>
        ))}
      </div>
      <span className="panelLabel">Style</span>
      <div className="mode scope" role="group" aria-label="Style">
        {styles.map(([id, name]) => (
          <button key={id} aria-pressed={style === id} onClick={() => setStyle(id)}>
            {name}
          </button>
        ))}
      </div>
      <div className="fields">
        <label>
          Start at
          <input
            inputMode="numeric"
            value={start}
            onChange={(e) => setStart(e.target.value.replace(/\D/g, '').slice(0, 6))}
          />
        </label>
        <label>
          Text size
          <select
            className="wideSelect"
            value={size}
            onChange={(e) => setSize(Number(e.target.value))}
          >
            {[8, 9, 10, 11, 12, 14, 18, 24].map((n) => (
              <option key={n} value={n}>
                {n} pt
              </option>
            ))}
          </select>
        </label>
      </div>
      <button className="primary full" disabled={!task} onClick={() => task && prepare(task)}>
        Add page numbers
      </button>
      <small className="hint">Existing numbers on the page stay where they are.</small>
    </ToolPanel>
  )
}
