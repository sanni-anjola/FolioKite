import { useRef, useState } from 'react'
import { Bookmark as Ribbon, BookmarkPlus, Pencil, Trash2 } from 'lucide-react'
import type { Bookmark, Client, OutlineItem, Reader } from '@foliokite/client'
import './bookmarks.css'

/** The heading a page falls under, in the contents that the PDF brings along. */
export function heading(items: OutlineItem[], page: number) {
  let title = '',
    at = 0
  const walk = (list: OutlineItem[]) => {
    for (const { title: name, destpageposfrom1: n, kids } of list) {
      if (n && n <= page && n >= at && name.trim()) [title, at] = [name.trim(), n]
      if (kids) walk(kids)
    }
  }
  walk(items)
  return title
}

export function useBookmarks({
  client,
  id,
  reader,
  first,
  secret,
  notify,
}: {
  client: Client
  id: number
  reader: Reader
  /** Undefined when this app keeps no bookmarks. */
  first?: Bookmark[]
  /** Headings of a protected PDF must not end up in a file without a password. */
  secret: boolean
  notify: (text: string) => void
}) {
  const [list, set] = useState(first ?? [])
  const latest = useRef(list)
  const change = (update: (old: Bookmark[]) => Bookmark[]) => {
    latest.current = update(latest.current).sort((a, b) => a.page - b.page)
    set(latest.current)
    client
      .library!.bookmarks(id, latest.current)
      .catch((e) => notify(e instanceof Error ? e.message : String(e)))
  }
  const has = (page: number) => list.some((b) => b.page === page)
  return {
    on: !!first && !!client.library,
    list,
    has,
    toggle: async (page: number) => {
      if (has(page)) {
        change((old) => old.filter((b) => b.page !== page))
        return
      }
      const contents = secret ? [] : await reader.outline().catch(() => [])
      const title = heading(contents, page) || 'Page ' + page
      change((old) => [...old.filter((b) => b.page !== page), { page, title }])
    },
    rename: (page: number, title: string) => {
      if (title.trim())
        change((old) => old.map((b) => (b.page === page ? { page, title: title.trim() } : b)))
    },
    remove: (page: number) => change((old) => old.filter((b) => b.page !== page)),
  }
}
type Bookmarks = ReturnType<typeof useBookmarks>

function Rename({ value, done }: { value: string; done: (title?: string) => void }) {
  const [text, setText] = useState(value)
  return (
    <input
      autoFocus
      className="renaming"
      aria-label="Bookmark name"
      maxLength={200}
      value={text}
      onFocus={(e) => e.target.select()}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => done(text)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') done(text)
        if (e.key === 'Escape') done()
      }}
    />
  )
}

export function BookmarkPanel({
  bookmarks: b,
  page,
  go,
}: {
  bookmarks: Bookmarks
  page: number
  go: (page: number) => void
}) {
  const [editing, edit] = useState<number>()
  const here = b.has(page)
  return (
    <aside className="bookmarks" aria-label="Bookmarks">
      <h2>Bookmarks</h2>
      <button className="addBookmark" onClick={() => void b.toggle(page)}>
        {here ? <Trash2 /> : <BookmarkPlus />}
        {here ? 'Remove this bookmark' : 'Bookmark this page'}
      </button>
      <ul>
        {b.list.map((item) => (
          <li key={item.page} aria-current={item.page === page || undefined}>
            {editing === item.page ? (
              <Rename
                value={item.title}
                done={(title) => {
                  edit(undefined)
                  if (title && title !== item.title) b.rename(item.page, title)
                }}
              />
            ) : (
              <>
                <button className="toBookmark" title={item.title} onClick={() => go(item.page)}>
                  <Ribbon />
                  <span>
                    <strong>{item.title}</strong>
                    <small>Page {item.page}</small>
                  </span>
                </button>
                <button
                  className="icon"
                  aria-label={'Rename ' + item.title}
                  title="Rename"
                  onClick={() => edit(item.page)}
                >
                  <Pencil />
                </button>
                <button
                  className="icon"
                  aria-label={'Delete ' + item.title}
                  title="Delete"
                  onClick={() => b.remove(item.page)}
                >
                  <Trash2 />
                </button>
              </>
            )}
          </li>
        ))}
      </ul>
      <p>
        {b.list.length
          ? 'Kept on this computer. The PDF itself does not change.'
          : 'Mark pages to come back to. Bookmarks stay on this computer, and the PDF itself does not change.'}
      </p>
    </aside>
  )
}
