import { useEffect, useRef, type RefObject } from 'react'
import {
  Crop,
  EyeOff,
  Hash,
  Highlighter,
  Minimize2,
  RotateCw,
  Scaling,
  ScanText,
  Signature,
  type LucideIcon,
} from 'lucide-react'
import type { Rotation } from '@foliokite/client'
import type { MarkState } from './FillSign'
import type { Past } from './past'
import type { ReviewState } from './Review'

export type StepTool = 'resize' | 'compress' | 'ocr' | 'redact' | 'crop' | 'number'
/** What people could still change by hand before a tool made it part of the file. */
export type Drafts = {
  review?: ReviewState
  marks?: MarkState
  turns?: { plan: Rotation; history: Past<Rotation>[]; saved: Rotation }
  /** The saved copy that has all of them, to print from. */
  printable?: number
}
/** One use of a tool, together with everything that went into the file with it. */
export type Step = {
  /** The file after it. */
  id: number
  bytes: number
  /** How many versions of the file exist after it. */
  depth: number
  /** None while the tool is still open without a result. */
  tool?: StepTool
  /** Redacting also left out comments on pages without a box. */
  silenced?: boolean
  drafts: Drafts
}
type Part = 'comments' | 'marks' | 'turns' | 'tool'
export type Change = {
  part: Part
  /** The step it belongs to. Later ones build on it. */
  at: number
  icon: LucideIcon
  text: string
}

const done: Record<StepTool, [LucideIcon, string]> = {
  crop: [Crop, 'Pages cropped'],
  number: [Hash, 'Page numbers added'],
  resize: [Scaling, 'Pages resized'],
  compress: [Minimize2, 'File made smaller'],
  ocr: [ScanText, 'Text made searchable'],
  redact: [EyeOff, 'Private details removed'],
}
export const doneText = (tool: StepTool) => done[tool][1]

/** What people did, in the order it went into the file. */
export function changesIn(
  at: number,
  {
    comments,
    marks,
    turned,
    tool,
    silenced,
  }: Record<'comments' | 'marks', number> & {
    turned: boolean
    tool?: StepTool
    silenced?: boolean
  },
): Change[] {
  const list: Change[] = []
  const count = (n: number, one: string) => n + ' ' + one + (n === 1 ? '' : 's')
  if (comments)
    list.push({ part: 'comments', at, icon: Highlighter, text: count(comments, 'comment') })
  if (marks) list.push({ part: 'marks', at, icon: Signature, text: count(marks, 'filled-in mark') })
  if (turned) list.push({ part: 'turns', at, icon: RotateCw, text: 'Pages rotated' })
  if (tool) {
    const [icon, usual] = done[tool]
    const text = silenced ? 'Private details and comments removed' : usual
    list.push({ part: 'tool', at, icon, text })
  }
  return list
}

/** Everything the next copy will contain, each with a way back. */
export function SaveList({
  name,
  changes,
  saved,
  anchor,
  undo,
  save,
  close,
}: {
  name: string
  changes: Change[]
  /** The last copy has all of this already. */
  saved: boolean
  /** The button that opens and closes the list. */
  anchor: RefObject<HTMLElement | null>
  undo: (change: Change) => void
  save: () => void
  close: () => void
}) {
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    root.current?.querySelector<HTMLElement>('.primary')?.focus()
    const outside = (e: PointerEvent) => {
      if (!anchor.current?.contains(e.target as Node)) close()
    }
    document.addEventListener('pointerdown', outside, true)
    return () => document.removeEventListener('pointerdown', outside, true)
  }, [])
  const title = 'Changes to ' + name.replace(/\.pdf$/i, '')
  return (
    <div className="saveList" role="dialog" aria-label={title} ref={root}>
      <h2 title={title}>{title}</h2>
      <ul>
        {changes.map((change) => {
          const { part, at, text, icon: Icon } = change
          return (
            <li key={at + part}>
              <Icon />
              <span>{text}</span>
              <button className="toolBtn" aria-label={'Undo: ' + text} onClick={() => undo(change)}>
                Undo
              </button>
            </li>
          )
        })}
      </ul>
      <button className="primary full" onClick={save}>
        {saved ? 'Save another copy' : 'Save a copy'}
      </button>
      <small>{saved ? 'Your last copy has all of this. ' : ''}Your original stays as it is.</small>
    </div>
  )
}
