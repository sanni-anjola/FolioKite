import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from 'react'
import { ArrowRight, Check, ClipboardPenLine, Undo2 } from 'lucide-react'
import type { FormWidget, FormPage } from '@foliokite/client'
import './forms.css'
import { reveal } from './reveal'
import { PanelHead } from './ToolsPanel'

const same = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i])
const empty: FormWidget[] = []
type Edit = { index: number; previous: string[] }

export function useFormDraft(fields: FormWidget[] = empty, go: (page: number) => void) {
  const [values, setValues] = useState(new Map<string, string[]>())
  const [saved, setSaved] = useState(new Map<string, string[]>())
  const [printId, setPrintId] = useState<number>()
  const [active, setActive] = useState(false)
  const [target, focus] = useState<number>()
  const [current, select] = useState(-1)
  const [history, setHistory] = useState<Edit[]>([])
  const typing = useRef<number>(undefined)
  const { editable, pages, names } = useMemo(() => {
    const editable: number[] = []
    const pages = new Map<number, number[]>()
    const names = new Set<string>()
    fields.forEach((f, i) => {
      if (!pages.has(f.page)) pages.set(f.page, [])
      pages.get(f.page)!.push(i)
      if (!f.readOnly) {
        editable.push(i)
        names.add(f.name)
      }
    })
    return { editable, pages, names }
  }, [fields])
  const get = (i: number) => values.get(fields[i].name) ?? fields[i].value
  const required = useMemo(
    () => editable.filter((i) => fields[i].required && !get(i).some((v) => v.trim())),
    [values, fields, editable],
  )
  const remaining = new Set(required.map((i) => fields[i].name)).size
  const dirty =
    values.size !== saved.size || [...values].some(([name, v]) => !same(v, saved.get(name) ?? []))
  const jump = (i: number) => {
    setActive(true)
    focus(i)
    go(fields[i].page)
  }
  const assign = (i: number, value: string[]) => {
    const f = fields[i]
    const next = new Map(values)
    if (same(value, f.value)) next.delete(f.name)
    else next.set(f.name, value)
    setValues(next)
  }
  const change = (i: number, value: string[]) => {
    if (fields[i].readOnly || same(value, get(i))) return
    if (typing.current !== i)
      setHistory((old) => [...old.slice(-99), { index: i, previous: get(i) }])
    typing.current = ['text', 'multiline'].includes(fields[i].kind) ? i : undefined
    assign(i, value)
  }
  const undo = () => {
    const last = history.at(-1)
    if (!last) return
    typing.current = undefined
    setHistory(history.slice(0, -1))
    assign(last.index, last.previous)
    jump(last.index)
  }
  const key = (e: KeyboardEvent, i: number) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      ;(e.currentTarget as HTMLElement).blur()
    }
    if (e.key !== 'Tab') return
    const next = editable[editable.indexOf(i) + (e.shiftKey ? -1 : 1)]
    if (next === undefined) return
    e.preventDefault()
    jump(next)
  }
  return {
    fields,
    active,
    target,
    pages,
    dirty,
    remaining,
    printId,
    values,
    history,
    get,
    change,
    undo,
    key,
    jump,
    total: names.size,
    start: () => jump(editable[0]),
    stop: () => {
      setActive(false)
      focus(undefined)
    },
    nextRequired: () => jump(required.find((i) => i > current) ?? required[0]),
    focused(i: number) {
      select(i)
      focus(undefined)
      typing.current = undefined
    },
    markSaved(id?: number) {
      setSaved(values)
      setPrintId(id)
      typing.current = undefined
    },
  }
}
type Draft = ReturnType<typeof useFormDraft>

export function FormBar({ draft, partial }: { draft: Draft; partial?: boolean }) {
  return (
    <div className="formBar">
      <ClipboardPenLine />
      <strong>{draft.active ? 'Filling form' : 'Fillable PDF'}</strong>
      <span className="formStatus" role="status">
        {draft.active
          ? draft.dirty
            ? 'Unsaved changes'
            : draft.printId !== undefined
              ? 'Copy saved'
              : 'Tab to move between fields'
          : draft.total + ' editable field' + (draft.total === 1 ? '' : 's')}
        {partial && ' · Some fields can’t be filled here'}
      </span>
      {!draft.active ? (
        <button className="toolBtn" onClick={draft.start}>
          Fill form <ArrowRight />
        </button>
      ) : (
        <>
          <button className="toolBtn" disabled={!draft.history.length} onClick={draft.undo}>
            <Undo2 />
            Undo
          </button>
          {!draft.remaining && (
            <span className="formComplete">
              <Check />
              No required fields left
            </span>
          )}
        </>
      )}
    </div>
  )
}

const most = 200
/** The fields of a form as a list to work through. */
export function FormPanel({ draft, close }: { draft: Draft; close: () => void }) {
  const rows = useMemo(() => {
    const seen = new Set<string>()
    return draft.fields.flatMap((f, index) => {
      if (f.readOnly || seen.has(f.name)) return []
      seen.add(f.name)
      const done = draft.get(index).some((v) => v.trim())
      return [{ index, label: f.label || f.name, page: f.page, required: f.required, done }]
    })
  }, [draft.fields, draft.values])
  // A long form shows what still has to be filled in.
  const long = rows.length > most
  const list = long ? rows.filter((r) => r.required && !r.done).slice(0, most) : rows
  return (
    <section className="sizePanel formPanel" aria-label="Fill in the form">
      <PanelHead title="Fill & Sign" label="Finish filling in" close={close} />
      <h3>{draft.remaining ? draft.remaining + ' still to do' : 'Nothing required is left'}</h3>
      {list.map(({ index, label, page, required, done }) => (
        <button
          key={index}
          className={done ? 'toolRow done' : 'toolRow'}
          title={label}
          onClick={() => draft.jump(index)}
        >
          <i>{done && <Check />}</i>
          <span>{label}</span>
          <small>{done ? 'Done' : required ? 'Required' : 'Page ' + page}</small>
        </button>
      ))}
      {long && <p>Only required fields that are still empty are listed.</p>}
    </section>
  )
}
export function NextField({ draft }: { draft: Draft }) {
  if (!draft.active || !draft.remaining) return null
  return (
    <button
      className="nextField"
      aria-label={draft.remaining + ' required left. Next required field'}
      title="Next required field"
      onClick={draft.nextRequired}
    >
      {draft.remaining} required left. Next
    </button>
  )
}

export function FormLayer({
  draft,
  page,
  n,
  width,
}: {
  draft: Draft
  page: FormPage
  n: number
  width: number
}) {
  const indices = draft.pages.get(n)
  const root = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (draft.target === undefined || !indices?.includes(draft.target)) return
    const el = root.current?.querySelector<HTMLElement>('[data-field="' + draft.target + '"]')
    if (!el) return
    // Finish the page layout first, but transfer focus before the next
    // keyboard event. Waiting a frame can send Space to the previous radio.
    let canceled = false
    queueMicrotask(() => {
      if (canceled || !el.isConnected) return
      el.focus({ preventScroll: true })
      reveal(el)
    })
    return () => {
      canceled = true
    }
  }, [draft.target, indices, page])
  if (!indices) return null
  return (
    <div
      ref={root}
      className="formLayer"
      style={{
        width: page.width,
        height: page.height,
        transform: 'scale(' + width / page.width + ')',
      }}
    >
      {indices.map((i) => {
        const f = draft.fields[i]
        const box = page.box(f)
        const value = draft.get(i)
        const label = f.label || f.name
        const style: CSSProperties = {
          ...box,
          fontSize: Math.min(f.size * page.unit, box.height * 0.8),
          textAlign: f.align === 2 ? 'right' : f.align === 1 ? 'center' : 'left',
        }
        const key = i
        const attrs = {
          'data-field': i,
          'aria-label': label,
          'aria-required': f.required,
          disabled: f.readOnly,
          style,
          className: 'pdfField ' + f.kind + (f.required && !value.length ? ' missing' : ''),
          title: label + (f.readOnly ? ' · Read only' : f.required ? ' · Required' : ''),
          onFocus: () => draft.focused(i),
          onKeyDown: (e: KeyboardEvent) => draft.key(e, i),
        }
        if (!draft.active)
          return f.readOnly ? null : (
            <button
              key={key}
              className="fieldHint"
              aria-label={'Fill ' + label}
              style={style}
              onClick={() => draft.jump(i)}
            />
          )
        if (f.kind === 'radio' || f.kind === 'checkbox')
          return (
            <input
              key={key}
              {...attrs}
              type={f.kind}
              name={f.kind === 'radio' ? 'group-' + f.name : undefined}
              checked={value.includes(f.export)}
              onChange={(e) => draft.change(i, e.target.checked ? [f.export] : [])}
            />
          )
        if (f.kind === 'dropdown' || f.kind === 'list')
          return (
            <select
              key={key}
              {...attrs}
              multiple={f.multiple}
              size={f.kind === 'list' ? Math.max(2, f.options.length) : 1}
              value={f.multiple ? value : (value[0] ?? '')}
              onChange={(e) =>
                draft.change(
                  i,
                  Array.from(e.target.selectedOptions)
                    .map((o) => o.value)
                    .filter(Boolean),
                )
              }
            >
              {!f.multiple && <option value="">Select…</option>}
              {f.options.map(([v, label], j) => (
                <option value={v} key={j}>
                  {label}
                </option>
              ))}
            </select>
          )
        const text = {
          ...attrs,
          autoComplete: 'off',
          spellCheck: false,
          maxLength: f.maxLength ?? 65536,
          value: value[0] ?? '',
          onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
            draft.change(i, e.target.value ? [e.target.value] : []),
        }
        return f.kind === 'multiline' ? (
          <textarea key={key} {...text} />
        ) : (
          <input key={key} {...text} type="text" />
        )
      })}
    </div>
  )
}
