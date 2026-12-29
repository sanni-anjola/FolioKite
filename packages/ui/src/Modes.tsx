import { LockKeyhole } from 'lucide-react'

export type Mode = 'read' | 'comment' | 'fill' | 'pages' | 'tools'
const names: [Mode, string][] = [
  ['read', 'Read'],
  ['comment', 'Comment'],
  ['fill', 'Fill & Sign'],
  ['pages', 'Pages'],
  ['tools', 'Tools'],
]

export function ModeSwitch({
  mode,
  pick,
  hidden = [],
  blocked = {},
  disabled,
}: {
  mode: Mode
  pick: (mode: Mode) => void
  hidden?: Mode[]
  /** Why a mode can't be used with this document. */
  blocked?: Partial<Record<Mode, string>>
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
            </button>
          ),
      )}
    </nav>
  )
}
