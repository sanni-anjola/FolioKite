import { LockKeyhole, SlidersHorizontal } from 'lucide-react'
import { hint } from './keys'

export type Mode = 'read' | 'comment' | 'fill' | 'pages' | 'tools'
/** Where to go in the reader. A search is the list of tools, ready to type in. */
export type Destination = Mode | 'search'
const names: [Mode, string][] = [
  ['read', 'Read'],
  ['comment', 'Comment'],
  ['fill', 'Fill & Sign'],
  ['pages', 'Pages'],
]

export function ModeSwitch({
  mode,
  pick,
  hidden = [],
  blocked = {},
  comments = 0,
  disabled,
}: {
  mode: Mode
  pick: (mode: Mode) => void
  hidden?: Mode[]
  /** Why a mode can't be used with this document. */
  blocked?: Partial<Record<Mode, string>>
  /** How many comments the document has, once that is known. */
  comments?: number
  disabled?: boolean
}) {
  return (
    <nav className="modeSwitch" aria-label="Mode">
      {names.map(
        ([id, name]) =>
          !hidden.includes(id) && (
            <button
              key={id}
              aria-pressed={mode === id}
              // A disabled button can't explain itself. This one still answers a click.
              aria-disabled={!!blocked[id] || undefined}
              disabled={disabled && mode !== id}
              title={blocked[id]}
              onClick={() => pick(id)}
            >
              {blocked[id] && <LockKeyhole />}
              {name}
              {id === 'comment' && mode !== id && comments > 0 && (
                <small aria-label={comments + (comments === 1 ? ' comment' : ' comments')}>
                  {comments}
                </small>
              )}
            </button>
          ),
      )}
    </nav>
  )
}

/** Opens the list of tools beside the page. */
export function ToolsButton({
  open = false,
  disabled,
  toggle,
}: {
  open?: boolean
  disabled?: boolean
  toggle: () => void
}) {
  return (
    <button
      className="toolsButton"
      aria-pressed={open}
      title={hint('Tools', 'T')}
      disabled={disabled}
      onClick={toggle}
    >
      <SlidersHorizontal />
      Tools
    </button>
  )
}
