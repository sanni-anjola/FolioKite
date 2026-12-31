import './theme.css'
import { createRoot } from 'react-dom/client'
import { Channel, invoke, isTauri } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { App } from '@foliokite/ui'
import {
  ocrRenderer,
  renderImage,
  type Client,
  type Drag,
  type DocumentInfo,
  type LockedFile,
  type OpenFile,
  type Opened,
  type Output,
  type OcrResult,
  type Report,
} from '@foliokite/client'

// Tauri delivers progress and command responses independently. A queued
// progress event must never reopen a finished job's modal.
async function withProgress<T>(
  command: string,
  args: Record<string, unknown>,
  report?: Report,
): Promise<T> {
  const progress = new Channel<string>()
  if (report) progress.onmessage = report
  try {
    return await invoke<T>(command, { ...args, progress })
  } finally {
    progress.onmessage = () => {}
  }
}
type OpenReply = DocumentInfo[] | LockedFile | OpenFile
async function openFiles(args: Record<string, unknown>, report?: Report): Promise<Opened> {
  const docs = await withProgress<OpenReply>('open_pdf', args, report)
  if (!Array.isArray(docs)) return docs
  if (!docs.length) return null
  const [first, ...extra] = docs
  return {
    ...first,
    extra,
    organize: !!first.image || extra.length > 0 || args.source === 'merge',
  }
}
let rendering: AbortController | undefined
const native: Client = {
  signatures: {
    verify: (id, chooseRoot) => invoke('verify_signatures', { id, chooseRoot }),
    identities: (id) => invoke('digital_ids', { id }),
    sign: (id, fingerprint, progress) => withProgress('sign_pdf', { id, fingerprint }, progress),
  },
  comments: (id) => invoke('pdf_comments', { id }),
  steps: {
    apply: (id, changes, progress) => withProgress('apply_changes', { id, changes }, progress),
    keep: (id, result) => invoke('keep_result', { id, result }),
    back: (id, versions) => invoke('undo_changes', { id, versions }),
  },
  saveForm: (id, changes, progress) => withProgress('save_form', { id, changes }, progress),
  passwords: {
    async unlock(challenge, password) {
      const response = await invoke<DocumentInfo[] | LockedFile>('unlock_pdf', {
        challenge,
        password,
      })
      return Array.isArray(response) ? response[0] : response
    },
    forget: (challenge) => invoke('forget_challenge', { challenge }),
    lock: (id) => invoke('lock_pdf', { id }),
    protect: (id, plan, changes, password, progress) =>
      withProgress('protect_copy', { id, plan, changes, password }, progress),
  },
  pending: (clear = false) => invoke('pending_pdfs', { clear }),
  fullScreen: {
    set: (on) => getCurrentWindow().setFullscreen(on),
    active: () => getCurrentWindow().isFullscreen(),
  },
  print: (id) => invoke('print_reader', { id }),
  visit: (id, url) => invoke('visit_link', { id, url }),
  range: (id, offset, length) => invoke('read_range', { id, offset, length }),
  outline: (id) => invoke('pdf_outline', { id }),
  checkInstallation: () => invoke('check_installation'),
  open: (source, report) => openFiles({ source }, report),
  library: {
    list: () => invoke('library_list'),
    open: (recent, report) => openFiles({ source: 'recent', recent }, report),
    enter: (id) => invoke('library_enter', { id }),
    page: (id, page) => invoke('library_page', { id, page }),
    bookmarks: (id, bookmarks) => invoke('library_bookmarks', { id, bookmarks }),
    forget: (key) => invoke('library_forget', { key }),
    keep: (keep) => invoke('library_keep', { keep }),
  },
  organizer: {
    add: (append, source, layout, report) =>
      withProgress('open_pdf', { append, source, layout }, report),
    layout: (id, layout, report) => withProgress('layout_images', { id, layout }, report),
    release(id) {
      void invoke('release_added', { id })
    },
    export: (id, groups, split, report) =>
      withProgress('export_pages', { id, groups, split }, report),
    async images(id, pages, options, report) {
      if (
        !(await invoke<boolean>('start_images', {
          id,
          pages,
          dpi: options.dpi,
          format: options.format,
        }))
      )
        return null
      const control = new AbortController()
      rendering = control
      let failure: string | undefined
      try {
        for (let i = 0; i < pages.length; i++) {
          control.signal.throwIfAborted()
          const ref = pages[i]
          report('Rendering page ' + (i + 1) + ' of ' + pages.length)
          const page = await invoke<ArrayBuffer>('image_page', { id: ref.id, number: ref.page })
          const bytes = await renderImage(page, ref.turns, options, control.signal)
          control.signal.throwIfAborted()
          await invoke('write_image', bytes)
        }
      } catch (e) {
        failure = control.signal.aborted ? 'Cancelled' : e instanceof Error ? e.message : String(e)
      } finally {
        rendering = undefined
      }
      const saved = await invoke<string>('finish_images')
      if (failure) throw Error(failure + ' ' + saved)
      return saved
    },
  },
  page: (id, number) => invoke('page', { id, number }),
  ocr: {
    async run(id, plan, pages, progress) {
      const control = new AbortController()
      const renderer = ocrRenderer(control.signal)
      rendering = control
      let started = false
      try {
        await invoke('ocr_begin', { id, plan, pages })
        started = true
        for (const [index, number] of pages.entries()) {
          control.signal.throwIfAborted()
          progress(index, 'Reading page ' + number)
          const page = await invoke<ArrayBuffer>('ocr_page', { number })
          control.signal.throwIfAborted()
          if (page.byteLength) {
            const bytes = await renderer.raster(page, plan.overrides[number] ?? plan.all)
            control.signal.throwIfAborted()
            await invoke('ocr_feed', bytes)
          }
        }
        control.signal.throwIfAborted()
        progress(pages.length, 'Checking the searchable copy')
        return await invoke<OcrResult>('ocr_finish', { id })
      } catch (error) {
        if (started) await invoke('ocr_abort')
        if (control.signal.aborted) throw Error('Cancelled')
        throw error
      } finally {
        renderer.destroy()
        rendering = undefined
      }
    },
    words: (id, number) => invoke('ocr_words', { id, number }),
  },
  redact: {
    async run(id, plan, areas, all, comments, progress) {
      const control = new AbortController()
      rendering = control
      let started = false
      try {
        const pages = await invoke<number[]>('redact_begin', {
          id,
          plan,
          redaction: { areas, all, comments },
        })
        started = true
        for (const [index, number] of pages.entries()) {
          control.signal.throwIfAborted()
          progress('Redacting page ' + (index + 1) + ' of ' + pages.length)
          const page = await invoke<ArrayBuffer>('redact_page', { number })
          const options = { format: 'png', dpi: 300, quality: 100 } as const
          const bytes = await renderImage(page, 0, options, control.signal, undefined, true)
          control.signal.throwIfAborted()
          await invoke('redact_feed', bytes)
        }
        return await withProgress<Output>('redact_finish', { id }, progress)
      } catch (error) {
        if (started) await invoke('redact_abort')
        if (control.signal.aborted) throw Error('Cancelled')
        throw error
      } finally {
        rendering = undefined
      }
    },
  },
  sizes: {
    analyze: (id) => invoke('analyze_pdf', { id }),
    prepare(id, plan, task, onStage, smallerThan) {
      return withProgress('prepare_pdf', { id, plan, task, smallerThan }, onStage)
    },
    discard(id) {
      void invoke('discard_result', { id })
    },
  },
  save(id, plan, changes, onStage, resultId) {
    return withProgress('save_copy', { id, plan, changes, resultId }, onStage)
  },
  setDirty(id, dirty) {
    void invoke('set_dirty', { id, dirty })
  },
  close(id) {
    void invoke('close_pdf', { id })
  },
  cancel() {
    rendering?.abort()
    void invoke('cancel_job')
  },
  async events(drop, active, incoming, command) {
    const unlisten = await Promise.all([
      listen<Drag>('pdf-drag', (e) => drop(e.payload)),
      listen('job-active', active),
      listen('pdf-open', () => incoming?.()),
      listen<'open' | 'close'>('menu', (e) => command?.(e.payload)),
    ])
    return () => unlisten.forEach((stop) => stop())
  },
}

async function start() {
  const client = isTauri() ? native : (await import('./browser')).browser
  createRoot(document.getElementById('root')!).render(<App client={client} />)
}
void start()
