import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { Client, DocumentInfo, Place, Rotation } from '@foliokite/client'
import { size } from './App'
import type { Others } from './CompareFiles'
import { confirmDiscard } from './confirm'
import { Editor } from './Editor'
import type { Paper } from './layout'
import type { Destination } from './Modes'
import { Organizer, type OrganizerMode } from './Organizer'

/** What the app may ask of an open file from outside. */
export type Handle = {
  /** Null when there is nothing here that a copy could keep. */
  save: React.RefObject<(() => Promise<boolean>) | null>
  /** Takes dropped files while the organizer is open. */
  drop: React.RefObject<(() => void) | null>
  /** Write down the last page before the file closes. */
  leave: React.RefObject<(() => void) | null>
  organizing: boolean
}

/** One tab: the reader and, when people ask for it, the page organizer. */
export function OpenFile({
  client,
  doc,
  place,
  dirty,
  active,
  alone,
  busy,
  handles,
  close,
  onDirty,
  ...shared
}: {
  client: Client
  doc: DocumentInfo
  place?: Place
  /** The latest answer, also before React has drawn it. */
  dirty: () => boolean
  active: boolean
  /** Whether this is the only open file, so that it carries its own controls. */
  alone: boolean
  /** Something in front of the page takes the keyboard. */
  busy: boolean
  handles: React.RefObject<Map<number, Handle>>
  home: () => void
  others: Others
  close: () => void
  onDirty: (value: boolean) => void
  utilities: ReactNode
  lockDocument: () => void
  job: (stage: string, action: () => Promise<void>) => Promise<void>
  setBusy: (stage: string) => void
  notify: (text: string) => void
  paper: Paper
  setPaper: (paper: Paper) => void
}) {
  const { job, setBusy, notify, utilities, home } = shared
  const [organizer, setOrganizer] = useState<
    { plan: Rotation; dirty: boolean; page: number; start?: OrganizerMode } | undefined
  >(doc.organize ? { plan: { all: 0, overrides: {} }, dirty: false, page: 1 } : undefined)
  const [request, setRequest] = useState<Destination>()
  const save = useRef<(() => Promise<boolean>) | null>(null)
  const drop = useRef<(() => void) | null>(null)
  const leave = useRef<(() => void) | null>(null)
  const organizing = !!organizer
  useEffect(() => {
    handles.current.set(doc.id, { save, drop, leave, organizing })
    return () => {
      handles.current.delete(doc.id)
    }
  }, [doc.id, organizing])
  return (
    <div className="openFile" data-away={active ? undefined : ''} inert={!active}>
      {!doc.organize && (
        <div className="contents" style={organizer ? { display: 'none' } : undefined}>
          <Editor
            {...{ client, doc, place, close, alone, ...shared }}
            active={active && !organizer}
            organize={
              client.organizer
                ? (plan, dirty, page, start) => setOrganizer({ plan, dirty, page, start })
                : undefined
            }
            saveDraft={save}
            leave={leave}
            request={request}
            requested={() => setRequest(undefined)}
            blocked={!active || busy || !!organizer}
            onDirty={organizer ? () => {} : onDirty}
            save={async (plan, markSaved, output) => {
              let saved = false
              await job('Choose a destination', async () => {
                const write = () => {
                  switch (output.kind) {
                    case 'review':
                      return client.saveReview!(doc.id, plan, output.review, setBusy)
                    case 'marks':
                      return client.saveMarks!(doc.id, plan, output.marks, setBusy)
                    case 'form':
                      return client.saveForm!(doc.id, output.changes, setBusy)
                    case 'protected':
                      return client.passwords!.protect(doc.id, plan, output.password, setBusy)
                    case 'copy':
                      return client.save(doc.id, plan, setBusy, output.resultId)
                  }
                }
                const result = await write()
                if (result) {
                  saved = true
                  markSaved(result.printId)
                  notify(
                    (output.kind === 'protected' ? 'Protected copy saved · ' : 'Saved ') +
                      result.name +
                      ' · ' +
                      size(result.bytes),
                  )
                }
              })
              return saved
            }}
          />
        </div>
      )}
      {organizer && (
        <Organizer
          {...{ doc, client, utilities, job, setBusy, notify, onDirty, home, alone }}
          addDrop={drop}
          initial={organizer}
          blocked={!active || busy}
          close={close}
          back={async (next) => {
            if (doc.organize) {
              close()
              return
            }
            if (dirty() && !(await confirmDiscard('Discard unsaved changes?'))) return
            client.organizer!.release(doc.id)
            setOrganizer(undefined)
            onDirty(organizer.dirty)
            setRequest(next)
          }}
        />
      )}
    </div>
  )
}
