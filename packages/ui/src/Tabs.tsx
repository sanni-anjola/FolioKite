import { useEffect, useRef } from 'react'
import { Plus, X } from 'lucide-react'
import { Kite } from './Landscape'
import './tabs.css'

export type TabName = { id: number; name: string; dirty: boolean }

/** One row with every open file. It shows once there is something to choose. */
export function TabStrip({
  tabs,
  current,
  show,
  close,
  add,
}: {
  tabs: TabName[]
  /** Undefined while the home screen shows. */
  current?: number
  show: (id?: number) => void
  close: (id: number) => void
  add: () => void
}) {
  const row = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = row.current!
    const tab = el.querySelector<HTMLElement>('[data-current]')
    if (!tab) return
    // Move only this row. scrollIntoView() may push the whole window as well.
    const left = tab.offsetLeft - el.offsetLeft
    if (left < el.scrollLeft) el.scrollLeft = left
    else el.scrollLeft = Math.max(el.scrollLeft, left + tab.offsetWidth - el.clientWidth)
  }, [current, tabs.length])
  return (
    <nav className="tabStrip" aria-label="Open files">
      <button
        className="tabHome"
        aria-label="Home"
        title="Home"
        aria-current={current === undefined ? 'page' : undefined}
        onClick={() => show()}
      >
        <Kite logo />
      </button>
      <div className="tabRow" ref={row}>
        {tabs.map(({ id, name, dirty }) => (
          <div
            key={id}
            className="tab"
            data-current={id === current || undefined}
            onAuxClick={(e) => e.button === 1 && close(id)}
          >
            <button
              className="tabName"
              title={name}
              aria-current={id === current ? 'page' : undefined}
              onClick={() => show(id)}
            >
              <span>{name}</span>
              {dirty && (
                <span
                  className="unsavedDot"
                  role="img"
                  aria-label="Not saved yet"
                  title="Not saved yet"
                />
              )}
            </button>
            <button
              className="tabClose"
              aria-label={'Close ' + name}
              title="Close"
              onClick={() => close(id)}
            >
              <X />
            </button>
          </div>
        ))}
      </div>
      <button
        className="tabAdd"
        aria-label="Open another file"
        title="Open another file"
        onClick={add}
      >
        <Plus />
      </button>
    </nav>
  )
}
