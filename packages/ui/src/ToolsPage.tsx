import { useEffect, useRef, useState } from 'react'
import { Search, type LucideIcon } from 'lucide-react'

export type Tool = {
  id: string
  name: string
  note: string
  icon: LucideIcon
  /** Other words that people search for. */
  also?: string
  /** Why it can't be used now. It takes the place of the note. */
  why?: string
  run: () => void
}
export type ToolGroup = { title: string; tools: Tool[] }

export function matchTools(groups: ToolGroup[], query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  return groups.flatMap((group) =>
    group.tools.filter((tool) => {
      const text = [tool.name, tool.note, tool.also, group.title].join(' ').toLowerCase()
      return words.every((word) => text.includes(word))
    }),
  )
}

export function ToolsPage({ groups }: { groups: ToolGroup[] }) {
  const [query, setQuery] = useState('')
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => input.current?.focus(), [])
  const found = groups
    .map((group) => ({ ...group, tools: matchTools([group], query) }))
    .filter((group) => group.tools.length)
  return (
    <div className="toolsPage" role="region" aria-label="Tools">
      <div className="toolsHead">
        <h1>What do you want to do?</h1>
        <label>
          <Search />
          <input
            ref={input}
            type="text"
            aria-label="Search tools"
            placeholder="Search tools"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              const only = found.flatMap((group) => group.tools).filter((tool) => !tool.why)
              if (e.key !== 'Enter' || !query.trim() || !only.length) return
              // The same key press would also press a button in a dialog that opens.
              e.preventDefault()
              only[0].run()
            }}
          />
        </label>
      </div>
      <div className="toolGroups">
        {found.map(({ title, tools }) => (
          <section key={title}>
            <h2>{title}</h2>
            {tools.map(({ id, name, note, why, icon: Icon, run }) => (
              <button key={id} disabled={!!why} aria-describedby={'note-' + id} onClick={run}>
                <i>
                  <Icon />
                </i>
                <span>
                  <strong>{name}</strong>
                  <small aria-hidden id={'note-' + id}>
                    {why ?? note}
                  </small>
                </span>
              </button>
            ))}
          </section>
        ))}
      </div>
      {!found.length && (
        <p role="status">No tool matches that. Try a simpler word, such as “sign” or “small”.</p>
      )}
    </div>
  )
}
