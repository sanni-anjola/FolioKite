import { createContext, useContext, useState, type RefObject } from 'react'
import { ChevronLeft, Search, X, type LucideIcon } from 'lucide-react'
import { hint, mod } from './keys'

export type Tool = {
  id: string
  name: string
  note: string
  icon: LucideIcon
  /** Other words that people search for. */
  also?: string
  /** The key that opens it. */
  key?: string
  /** A shorter name, for the tools at the top of the list. */
  short?: string
  /** Why it can't be used now. */
  why?: string
  run: () => void
}
export type ToolGroup = { title: string; tools: Tool[] }

/** Every tool that fits the words, with the ones named that way first. */
export function matchTools(groups: ToolGroup[], query: string) {
  const phrase = query.trim().toLowerCase()
  const words = phrase.split(/\s+/).filter(Boolean)
  const rank = ({ name }: Tool) => {
    const at = name.toLowerCase().indexOf(phrase)
    return at === 0 ? 0 : at > 0 ? 1 : 2
  }
  return groups
    .flatMap((group) =>
      group.tools.filter((tool) => {
        const text = [tool.name, tool.note, tool.also, group.title].join(' ').toLowerCase()
        return words.every((word) => text.includes(word))
      }),
    )
    .sort((a, b) => rank(a) - rank(b))
}

/** Goes back from one tool to the list of all of them. */
export const AllTools = createContext<(() => void) | undefined>(undefined)

/** The top of everything that opens beside the page. */
export function PanelHead({
  title,
  label = 'Close ' + title.toLowerCase(),
  close,
  disabled,
}: {
  title: string
  label?: string
  close: () => void
  disabled?: boolean
}) {
  const back = useContext(AllTools)
  return (
    <div className="panelHead">
      {back && (
        <button
          className="icon"
          aria-label="All tools"
          title="All tools"
          disabled={disabled}
          onClick={back}
        >
          <ChevronLeft />
        </button>
      )}
      <h2>{title}</h2>
      <button
        className="icon"
        aria-label={label}
        title={hint('Close', 'Esc')}
        disabled={disabled}
        onClick={close}
      >
        <X />
      </button>
    </div>
  )
}

const common = ['comment', 'fill', 'redact', 'compress']

export function ToolsPanel({
  groups,
  input,
  close,
}: {
  groups: ToolGroup[]
  input: RefObject<HTMLInputElement | null>
  close: () => void
}) {
  const [query, setQuery] = useState('')
  const searching = !!query.trim()
  const found = searching ? matchTools(groups, query) : []
  const first = found.find((tool) => !tool.why)
  const all = groups.flatMap((group) => group.tools)
  const top = common
    .map((id) => all.find((tool) => tool.id === id))
    .filter((tool) => tool && !tool.why) as Tool[]
  const row = ({ id, name, note, why, key, icon: Icon, run }: Tool) => (
    <button
      key={id}
      className={searching && id === first?.id ? 'toolRow first' : 'toolRow'}
      disabled={!!why}
      title={why ? undefined : note}
      aria-describedby={why ? 'why-' + id : undefined}
      onClick={run}
    >
      <Icon />
      <span>
        {name}
        {why && (
          <small aria-hidden id={'why-' + id}>
            {why}
          </small>
        )}
      </span>
      {key && !why && <kbd aria-hidden>{key}</kbd>}
    </button>
  )
  return (
    <section className="sizePanel toolsPanel" aria-label="Tools">
      <AllTools value={undefined}>
        <PanelHead title="Tools" close={close} />
      </AllTools>
      <label className="toolSearch">
        <Search />
        <input
          ref={input}
          type="text"
          aria-label="Search tools"
          placeholder="What do you want to do?"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || !first) return
            // The same key press would also press a button in a dialog that opens.
            e.preventDefault()
            first.run()
          }}
        />
        <kbd>{mod} K</kbd>
      </label>
      {searching ? (
        <>
          {found.length > 0 && (
            <section>
              <h3>Best match first</h3>
              {found.map(row)}
            </section>
          )}
          <p role="status">
            {first
              ? 'Press Enter to open ' + first.name + '.'
              : found.length
                ? 'These can’t be used with this document.'
                : 'No tool matches that. Try a simpler word, such as “sign” or “small”.'}
          </p>
        </>
      ) : (
        <>
          {top.length > 1 && (
            <div className="commonTools" role="group" aria-label="Common tools">
              {top.map(({ id, name, short, note, icon: Icon, run }) => (
                <button key={id} title={note} onClick={run}>
                  <Icon />
                  {short ?? name}
                </button>
              ))}
            </div>
          )}
          {groups.map(({ title, tools }) => (
            <section key={title}>
              <h3>{title}</h3>
              {tools.map(row)}
            </section>
          ))}
        </>
      )}
    </section>
  )
}
