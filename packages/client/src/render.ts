import type { Client, DocumentInfo, OutlineItem, FormWidget, PageBox, Picture, Spot } from './index'
import type { PDFDocumentProxy, PDFDocumentLoadingTask, PDFPageProxy, RenderTask } from 'pdfjs-dist'
import { readPage, type Block, type Clip } from './article'
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'

const pdf = async () => {
  const mod = await import('pdfjs-dist/legacy/build/pdf.mjs')
  mod.GlobalWorkerOptions.workerSrc = workerUrl
  return mod
}

function resources() {
  const base = new URL('/pdfjs/', location.href).href
  return {
    cMapUrl: base + 'cmaps/',
    standardFontDataUrl: base + 'standard_fonts/',
    wasmUrl: base + 'wasm/',
    iccUrl: base + 'iccs/',
    maxImageSize: 64_000_000,
    canvasMaxAreaInBytes: 64_000_000,
    stopAtErrors: true,
    enableXfa: false,
    isEvalSupported: false,
  }
}

// All surfaces share one extraction lane. A scroll can retire stale pages
// before they allocate a bitmap. Background search only queues one page.
type Request = { priority: number; run(): Promise<void> }
const queue: Request[] = []
let busy = false
let worker: import('pdfjs-dist').PDFWorker | undefined
let retire: number | undefined
async function pump() {
  if (busy) return
  busy = true
  clearTimeout(retire)
  try {
    while (queue.length) await queue.shift()!.run()
  } finally {
    busy = false
    retire = window.setTimeout(() => {
      worker?.destroy()
      worker = undefined
    }, 15000)
  }
}

function schedule<T>(priority: number, signal: AbortSignal, run: () => Promise<T>) {
  return new Promise<T>((resolve, reject) => {
    signal.throwIfAborted()
    const abort = () => {
      const index = queue.indexOf(job)
      if (index >= 0) queue.splice(index, 1)
      reject(signal.reason)
    }
    const job: Request = {
      priority,
      async run() {
        signal.removeEventListener('abort', abort)
        try {
          signal.throwIfAborted()
          resolve(await run())
        } catch (e) {
          reject(e)
        }
      },
    }
    signal.addEventListener('abort', abort, { once: true })
    const at = queue.findIndex((j) => j.priority > priority)
    queue.splice(at < 0 ? queue.length : at, 0, job)
    queueMicrotask(pump)
  })
}

async function destination(doc: PDFDocumentProxy, dest: unknown) {
  const target = typeof dest === 'string' ? await doc.getDestination(dest) : dest
  if (!Array.isArray(target) || target[0] == null) return null
  const index = typeof target[0] === 'number' ? target[0] : await doc.getPageIndex(target[0])
  return Number.isInteger(index) && index >= 0 && index < doc.numPages
    ? { page: index + 1, dest: target as unknown[] }
    : null
}

// PDF.js names a view with an object and qpdf with a string such as "/XYZ".
function spot(page: PDFPageProxy, dest: unknown): Spot | null {
  if (!Array.isArray(dest)) return null
  const [, view, ...rest] = dest
  const name = String((view as { name?: string } | null)?.name ?? view).replace(/^\//, '')
  const at = {
    XYZ: [rest[0], rest[1]],
    FitH: [null, rest[0]],
    FitBH: [null, rest[0]],
    FitR: [rest[0], rest[3]],
  }[name]
  if (typeof at?.[1] !== 'number') return null
  const viewport = page.getViewport({ scale: 1 })
  const left = typeof at[0] === 'number' ? at[0] : page.view[0]
  const [x, y] = viewport.convertToViewportPoint(left, at[1])
  const fraction = (n: number) => Math.min(1, Math.max(0, n))
  return {
    x: fraction(x / viewport.width),
    y: fraction(y / viewport.height),
    size: { width: viewport.width, height: viewport.height },
  }
}

const running = (text: string) => text.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ')

type Lib = Awaited<ReturnType<typeof pdf>>
type PageJob<T> = (page: PDFPageProxy, lib: Lib, whole?: PDFDocumentProxy) => Promise<T>
export class Reader {
  private loading?: PDFDocumentLoadingTask
  private lifetime = new AbortController()
  private stopped = false
  private failed?: string
  private uses = 0
  private contents?: Promise<OutlineItem[]>
  private readonly ranged: boolean
  constructor(
    private client: Client,
    private doc: Pick<DocumentInfo, 'bytes' | 'id' | 'reader' | 'permissions'>,
  ) {
    // PDF.js ChunkedStream allocates a typed array the size of the file.
    // Never create that array for a large scan, even with auto-fetch off.
    this.ranged = !!(
      doc.reader &&
      !doc.permissions &&
      client.range &&
      doc.bytes <= 64 * 1024 * 1024
    )
  }
  close() {
    this.stopped = true
    this.lifetime.abort()
    evictThumbnails(this.doc.id)
    void this.loading?.destroy().catch(() => {})
  }
  /** Let go of the loaded PDF while nobody looks at it. The next use loads it
   * again, and page sizes and search results stay valid. */
  rest() {
    if (this.uses || !this.loading) return
    void this.loading.destroy().catch(() => {})
    this.loading = undefined
  }
  private async original(lib: Lib) {
    if (this.failed) throw Error(this.failed)
    if (!this.loading) {
      const { client, doc } = this
      const transport = new lib.PDFDataRangeTransport(doc.bytes, null)
      transport.requestDataRange = (start, end) => {
        void (async () => {
          if (this.stopped || this.failed || this.loading !== task) return
          if (start < 0 || end > doc.bytes || end <= start) throw Error()
          const data = new Uint8Array(end - start)
          for (let pos = start; pos < end;) {
            if (this.stopped || this.failed || this.loading !== task) return
            const length = Math.min(end - pos, 1024 * 1024)
            const chunk = await client.range!(doc.id, pos, length)
            if (chunk.byteLength !== length) throw Error()
            data.set(new Uint8Array(chunk), pos - start)
            pos += length
          }
          if (!this.stopped && !this.failed && this.loading === task)
            transport.onDataRange(start, data)
        })().catch(() => {
          if (this.loading !== task || this.failed) return
          this.failed = 'The file changed or is unavailable. Reopen it to continue.'
          this.lifetime.abort(Error(this.failed))
          void this.loading?.destroy().catch(() => {})
        })
      }
      const task = lib.getDocument({
        ...resources(),
        range: transport,
        rangeChunkSize: 128 * 1024,
        disableStream: true,
        disableAutoFetch: true,
      })
      this.loading = task
    }
    return this.loading.promise
  }
  async page<T>(n: number, signal: AbortSignal, action: PageJob<T>) {
    // Destroying PDF.js during a failed range request may leave its original
    // loading promise pending. Release the render queue even in that case.
    if (!this.ranged) return this.processPage(n, signal, action)
    const life = this.lifetime.signal
    life.throwIfAborted()
    this.uses++
    let abort!: () => void
    const stopped = new Promise<never>((_, reject) => {
      abort = () => reject(life.reason)
      life.addEventListener('abort', abort)
    })
    try {
      return await Promise.race([this.processPage(n, signal, action), stopped])
    } finally {
      this.uses--
      life.removeEventListener('abort', abort)
    }
  }
  private async processPage<T>(n: number, signal: AbortSignal, action: PageJob<T>) {
    const lib = await pdf()
    signal.throwIfAborted()
    if (this.stopped) throw Error('Document closed.')
    let fragment: PDFDocumentLoadingTask | undefined
    let page: PDFPageProxy | undefined
    try {
      if (!this.ranged) {
        const data = await this.client.page(this.doc.id, n)
        signal.throwIfAborted()
        worker ??= new lib.PDFWorker()
        fragment = lib.getDocument({ ...resources(), worker, data: new Uint8Array(data) })
      }
      const doc = await (fragment?.promise ?? this.original(lib))
      signal.throwIfAborted()
      page = await doc.getPage(fragment ? 1 : n)
      signal.throwIfAborted()
      return await action(page, lib, fragment ? undefined : doc)
    } finally {
      page?.cleanup()
      await fragment?.destroy()
    }
  }
  request<T>(n: number, signal: AbortSignal, priority: number, action: PageJob<T>) {
    return schedule(priority, signal, () => this.page(n, signal, action))
  }
  /** The contents that the PDF brings along. Read once. */
  outline() {
    this.contents ??= this.readOutline().catch((error) => {
      this.contents = undefined
      throw error
    })
    return this.contents
  }
  private async readOutline(): Promise<OutlineItem[]> {
    if (this.client.outline && this.doc.reader) return this.client.outline(this.doc.id)
    if (!this.ranged) return []
    const doc = await this.original(await pdf())
    type Entry = Awaited<ReturnType<PDFDocumentProxy['getOutline']>>[number]
    const tree = async (items: Entry[], level: number): Promise<OutlineItem[]> => {
      if (level > 32) return []
      return Promise.all(
        items.map(async (item) => ({
          title: item.title,
          ...(await destination(doc, item.dest).then(
            (to) => ({ destpageposfrom1: to?.page ?? null, dest: to?.dest }),
            () => ({ destpageposfrom1: null }),
          )),
          kids: await tree(item.items, level + 1),
        })),
      )
    }
    return tree((await doc.getOutline()) ?? [], 0)
  }
  /** Null when a bookmark or link names a page but no place on it. */
  locate(n: number, dest: unknown, signal: AbortSignal) {
    return this.request(n, signal, 0, async (page) => spot(page, dest))
  }
  text(n: number, signal: AbortSignal) {
    return this.request(n, signal, 3, async (page) => {
      // PDF.js reports spaces between words itself, so a word that the PDF
      // stores in pieces joins up again. markText() must read the same text.
      const content = await page.getTextContent()
      return content.items
        .map((item) => ('str' in item ? item.str + (item.hasEOL ? ' ' : '') : ''))
        .join('')
    })
  }
  private readonly edges = new Map<number, Promise<string[]>>()
  /** The top and bottom lines of a page, with every number made the same. */
  private edge(n: number, signal: AbortSignal) {
    const known = this.edges.get(n)
    if (known) return known
    const found = this.request(n, signal, 3, readPage).then((list) =>
      list.flatMap((b) => (b.kind === 'text' && b.edge ? [running(b.text)] : [])),
    )
    this.edges.set(n, found)
    found.catch(() => this.edges.delete(n))
    return found
  }
  /** The text of a page in reading order. Titles that repeat on the pages
   * around it are left out, on both sides of a book. */
  async article(n: number, pages: number, signal: AbortSignal): Promise<Block[]> {
    const list = await this.request(n, signal, 2, readPage)
    if (!list.some((b) => b.kind === 'text' && b.edge)) return list
    const near = [n + 1, n + 2, n - 1, n - 2].filter((k) => k > 0 && k <= pages)
    const others = new Set<string>()
    for (const k of near)
      for (const text of await this.edge(k, signal).catch(() => [])) others.add(text)
    signal.throwIfAborted()
    return list.filter((b) => !(b.kind === 'text' && b.edge && others.has(running(b.text))))
  }
  /** Cut pictures out of a page. Without boxes, take the photos it has. */
  clips(n: number, boxes: Clip[], photos: boolean, signal: AbortSignal) {
    return this.request(n, signal, 3, async (page) => {
      const { width, height } = page.getViewport({ scale: 1 })
      const canvas = document.createElement('canvas')
      const part = document.createElement('canvas')
      const result: { box: Clip; url: string; photo: boolean }[] = []
      try {
        const scale = Math.min(3, 1800 / Math.max(width, height))
        const found = await draw(page, scale, canvas, signal)
        const list = [
          ...boxes.map((box: Clip) => ({ box, photo: false })),
          ...(photos
            ? found
                // Leave out icons, rules and logos.
                .filter((p) => p.width > 0.12 && p.height > 0.05)
                .map((box: Clip) => ({ box, photo: true }))
            : []),
        ]
        for (const { box, photo } of list) {
          const [x, y] = [Math.floor(box.x * canvas.width), Math.floor(box.y * canvas.height)]
          const w = Math.max(1, Math.min(canvas.width - x, Math.ceil(box.width * canvas.width)))
          const h = Math.max(1, Math.min(canvas.height - y, Math.ceil(box.height * canvas.height)))
          // Show a table that lies on its side upright.
          const turns = box.turns ?? 0
          ;[part.width, part.height] = turns % 2 ? [h, w] : [w, h]
          const c = part.getContext('2d')!
          c.translate(part.width / 2, part.height / 2)
          c.rotate((-turns * Math.PI) / 2)
          c.drawImage(canvas, x, y, w, h, -w / 2, -h / 2, w, h)
          const blob = await new Promise<Blob | null>((resolve) => part.toBlob(resolve))
          signal.throwIfAborted()
          if (blob) result.push({ box, url: URL.createObjectURL(blob), photo })
        }
        return result
      } catch (error) {
        for (const { url } of result) URL.revokeObjectURL(url)
        throw error
      } finally {
        canvas.width = canvas.height = part.width = part.height = 0
      }
    })
  }
  /** Draw a page by itself, so many pixels wide or on its longer side. */
  picture(
    n: number,
    size: { width: number } | { side: number },
    signal: AbortSignal,
    priority = 3,
  ) {
    return this.request(n, signal, priority, async (page) => {
      const { width, height } = page.getViewport({ scale: 1 })
      const scale = 'width' in size ? size.width / width : size.side / Math.max(width, height)
      const canvas = document.createElement('canvas')
      // Very long pages would need more pixels than a canvas can have.
      await draw(page, Math.min(scale, 8000 / Math.max(width, height)), canvas, signal, true)
      return canvas
    })
  }
  /** Lay the words of a page out in an element, where they can be measured. */
  layer(n: number, signal: AbortSignal, root: HTMLElement) {
    return this.request(n, signal, 3, async (page, lib) => {
      const viewport = page.getViewport({ scale: 1 })
      const content = await page.getTextContent()
      signal.throwIfAborted()
      root.style.setProperty('--total-scale-factor', String(viewport.userUnit))
      await new lib.TextLayer({ container: root, textContentSource: content, viewport }).render()
      return { width: viewport.width, height: viewport.height }
    })
  }
  printPage(
    n: number,
    turns: number,
    canvas: HTMLCanvasElement,
    signal: AbortSignal,
    annotations = true,
  ) {
    return this.request(n, signal, 1, async (page) => {
      const rotation = (page.rotate + turns * 90) % 360
      const base = page.getViewport({ scale: 1, rotation })
      const scale = Math.min(
        2,
        Math.sqrt(6_000_000 / (base.width * base.height)),
        8000 / Math.max(base.width, base.height),
      )
      const viewport = page.getViewport({ scale, rotation })
      canvas.width = Math.ceil(viewport.width)
      canvas.height = Math.ceil(viewport.height)
      const render = page.render({
        canvas,
        viewport,
        intent: 'print',
        background: '#fff',
        annotationMode: annotations ? undefined : (await pdf()).AnnotationMode.DISABLE,
      })
      const cancel = () => render.cancel()
      signal.addEventListener('abort', cancel)
      try {
        await render.promise
      } finally {
        signal.removeEventListener('abort', cancel)
      }
      return { width: base.width, height: base.height }
    })
  }
}

export interface FormPage {
  width: number
  height: number
  unit: number
  box(field: FormWidget): {
    left: number
    top: number
    width: number
    height: number
    transform: string
  }
}
export type PageSize = { width: number; height: number; project: (rect: number[]) => number[] }
export interface Layers {
  dimensions?: (size: PageSize) => void
  widgets?: (v: FormPage) => void
  root: HTMLElement
  navigate: (to: number | string, dest?: unknown) => void
}
async function overlay(
  page: PDFPageProxy,
  lib: Lib,
  whole: PDFDocumentProxy | undefined,
  signal: AbortSignal,
  layers: Layers,
) {
  const viewport = page.getViewport({ scale: 1 })
  const [content, links] = await Promise.all([
    page.getTextContent(),
    page.getAnnotations({ intent: 'display' }).catch(() => []),
  ])
  signal.throwIfAborted()
  if (layers.widgets) {
    // Retain just the page transform and widget geometry, never a PDF.js page.
    const widgets = new Map<string, number[]>()
    for (const a of links)
      if (a.subtype === 'Widget' && Array.isArray(a.rect))
        widgets.set(a.fieldName + ':' + a.rect.join(','), a.rect)
    const unit = viewport.userUnit
    layers.widgets({
      width: viewport.width,
      height: viewport.height,
      unit,
      box(field) {
        const rect = widgets.get(field.name + ':' + field.rect.join(',')) ?? field.rect
        const [x, y, r, b] = viewport.convertToViewportRectangle(rect)
        const width = Math.abs(rect[2] - rect[0]) * unit
        const height = Math.abs(rect[3] - rect[1]) * unit
        return {
          width,
          height,
          left: (x + r - width) / 2,
          top: (y + b - height) / 2,
          transform: 'rotate(' + viewport.rotation + 'deg)',
        }
      },
    })
  }
  const text = document.createElement('div')
  text.className = 'textLayer'
  const layer = new lib.TextLayer({ container: text, textContentSource: content, viewport })
  const cancel = () => layer.cancel()
  signal.addEventListener('abort', cancel)
  layers.root.style.setProperty('--total-scale-factor', String(viewport.userUnit))
  layers.root.replaceChildren(text)
  try {
    await layer.render()
  } finally {
    signal.removeEventListener('abort', cancel)
  }
  signal.throwIfAborted()
  for (const a of links) {
    if (a.subtype !== 'Link' || !Array.isArray(a.rect)) continue
    const url: string | undefined =
      typeof a.url === 'string' && /^https?:\/\//i.test(a.url) ? a.url : undefined
    if (!url && !(whole && a.dest)) continue
    const [x, y, r, b] = viewport.convertToViewportRectangle(a.rect)
    const link = document.createElement('button')
    link.className = 'pdfLink'
    link.title = url ?? 'Go to linked page'
    link.setAttribute('aria-label', link.title)
    Object.assign(link.style, {
      left: Math.min(x, r) + 'px',
      top: Math.min(y, b) + 'px',
      width: Math.abs(r - x) + 'px',
      height: Math.abs(b - y) + 'px',
    })
    link.onclick = async () => {
      if (url) return layers.navigate(url)
      const target = whole && (await destination(whole, a.dest).catch(() => null))
      if (target && !signal.aborted) layers.navigate(target.page, target.dest)
    }
    layers.root.append(link)
  }
}

// A covered window gets no screen frames, and PDF.js waits for one between the
// steps of a drawing. All page work shares a queue, so that would hold up
// everything. Without a frame for a moment, go on without them.
let covered = false
function soon(step: () => void) {
  const { port1, port2 } = new MessageChannel()
  port1.onmessage = () => {
    port1.close()
    step()
  }
  port2.postMessage(0)
}
function onFrame(step: () => void) {
  let waiting = true
  const go = () => {
    if (waiting) step()
    waiting = false
  }
  const timer = setTimeout(() => {
    covered = true
    go()
  }, 150)
  // This also comes when the window is uncovered.
  requestAnimationFrame(() => {
    clearTimeout(timer)
    covered = false
    go()
  })
}
/** Finish a drawing even when the window is covered. */
function steady(render: RenderTask, job: boolean) {
  render.onContinue = (next: () => void) => {
    const wait = job || covered ? soon : onFrame
    wait(() => {
      const real = window.requestAnimationFrame
      // PDF.js asks for its frame before next() returns.
      window.requestAnimationFrame = (step) => {
        queueMicrotask(() => step(performance.now()))
        return 0
      }
      try {
        next()
      } finally {
        window.requestAnimationFrame = real
      }
    })
  }
}

async function draw(
  page: PDFPageProxy,
  scale: number,
  canvas: HTMLCanvasElement,
  signal: AbortSignal,
  // A job doesn't need to wait for the screen at all.
  job = false,
) {
  const viewport = page.getViewport({ scale })
  canvas.width = Math.max(1, Math.ceil(viewport.width))
  canvas.height = Math.max(1, Math.ceil(viewport.height))
  const render = page.render({ canvas, viewport, recordImages: true })
  steady(render, job)
  const cancel = () => render.cancel()
  signal.addEventListener('abort', cancel)
  try {
    await render.promise
  } finally {
    signal.removeEventListener('abort', cancel)
  }
  signal.throwIfAborted()
  // PDF.js records these once, however often it draws the page.
  return pictures(page.imageCoordinates)
}

// PDF.js lists three corners for each picture. A picture that fills the page is
// a scan, which reads like paper and not like a photo.
function pictures(corners: ArrayLike<number> | null) {
  const list: Picture[] = []
  for (let i = 0; corners && i + 5 < corners.length && list.length < 60; i += 6) {
    const xs = [corners[i], corners[i + 2], corners[i + 4]].map((n) => Math.min(1, Math.max(0, n)))
    const ys = [corners[i + 1], corners[i + 3], corners[i + 5]].map((n) =>
      Math.min(1, Math.max(0, n)),
    )
    const x = Math.min(...xs)
    const y = Math.min(...ys)
    const width = Math.max(...xs) - x
    const height = Math.max(...ys) - y
    if (width > 0.02 && height > 0.02 && width * height < 0.6) list.push({ x, y, width, height })
  }
  return list
}

/** Draw a page again at another scale. The old picture stays until the new one is ready. */
export function sharpen(
  reader: Reader,
  n: number,
  canvas: HTMLCanvasElement,
  scale: number,
  done: () => void,
) {
  const control = new AbortController()
  const { signal } = control
  void reader
    .request(n, signal, 1, async (page) => {
      const next = document.createElement('canvas')
      try {
        await draw(page, scale, next, signal)
        canvas.width = next.width
        canvas.height = next.height
        canvas.getContext('2d')!.drawImage(next, 0, 0)
        done()
      } finally {
        next.width = next.height = 0
      }
    })
    // The page is already on screen, only softer than it could be.
    .catch(() => {})
  return () => control.abort()
}

const visible = new Map<HTMLCanvasElement, { id: number; n: number; size: PageBox }>()
const THUMB_LIMIT = 160
const thumbnails = new Map<string, { canvas: HTMLCanvasElement; size: PageBox }>()
function evictThumbnails(id: number) {
  const prefix = id + ':'
  for (const [key, entry] of thumbnails) {
    if (key.startsWith(prefix)) {
      entry.canvas.width = entry.canvas.height = 0
      thumbnails.delete(key)
    }
  }
}
function storeThumbnail(key: string, sample: HTMLCanvasElement, size: PageBox) {
  const copy = document.createElement('canvas')
  copy.width = sample.width
  copy.height = sample.height
  copy.getContext('2d')!.drawImage(sample, 0, 0)
  const existing = thumbnails.get(key)
  if (existing) {
    existing.canvas.width = existing.canvas.height = 0
    thumbnails.delete(key)
  }
  thumbnails.set(key, { canvas: copy, size })
  while (thumbnails.size > THUMB_LIMIT) {
    const oldest = thumbnails.keys().next().value!
    const dropped = thumbnails.get(oldest)!
    dropped.canvas.width = dropped.canvas.height = 0
    thumbnails.delete(oldest)
  }
}
export function paint(
  client: Client,
  id: number,
  n: number,
  canvas: HTMLCanvasElement,
  thumbnail: boolean,
  done: (size: PageBox, pictures?: Picture[]) => void,
  error: (message: string) => void,
  reader?: Reader,
  layers?: Layers,
  // Canvas pixels in a point.
  detail = ({ width, height }: PageBox) => 2450 / Math.max(width, height),
) {
  const control = new AbortController()
  const signal = control.signal
  const thumbKey = thumbnail && reader ? `${id}:${n}` : undefined
  if (thumbKey) {
    const saved = thumbnails.get(thumbKey)
    if (saved) {
      thumbnails.delete(thumbKey)
      thumbnails.set(thumbKey, saved)
      canvas.width = saved.canvas.width
      canvas.height = saved.canvas.height
      canvas.getContext('2d')!.drawImage(saved.canvas, 0, 0)
      done(saved.size)
      return () => {
        control.abort()
        canvas.height = canvas.width = 0
      }
    }
  }
  const source = reader ?? new Reader(client, { id, bytes: 0 })
  const paintPage = async () => {
    if (thumbnail) {
      const cached = [...visible].find(([, v]) => v.id === id && v.n === n)
      if (cached) {
        const [sample, { size }] = cached
        const scale = 210 / Math.max(sample.width, sample.height)
        canvas.width = Math.ceil(sample.width * scale)
        canvas.height = Math.ceil(sample.height * scale)
        canvas.getContext('2d')!.drawImage(sample, 0, 0, canvas.width, canvas.height)
        if (thumbKey) storeThumbnail(thumbKey, canvas, size)
        done(size)
        return
      }
    }
    await source.page(n, signal, async (page, lib, whole) => {
      const base = page.getViewport({ scale: 1 })
      const { width, height } = base
      const scale = thumbnail ? 210 / Math.max(width, height) : detail({ width, height })
      const found = await draw(page, scale, canvas, signal)
      if (!thumbnail) visible.set(canvas, { id, n, size: { width, height } })
      else if (thumbKey && !signal.aborted) storeThumbnail(thumbKey, canvas, { width, height })
      if (layers) {
        layers.dimensions?.({
          width,
          height,
          project: (rect) => base.convertToViewportRectangle(rect),
        })
        layers.root.style.width = width + 'px'
        layers.root.style.height = height + 'px'
        layers.root.style.setProperty('--page-width', String(width))
        layers.root.style.setProperty('--page-height', String(height))
        await overlay(page, lib, whole, signal, layers).catch(() => {})
      }
      if (!signal.aborted) done({ width, height }, found)
    })
  }
  // Sample only when this job reaches the front, after the main canvas is ready.
  void schedule(thumbnail ? 2 : 0, signal, paintPage).catch((e) => {
    if (!signal.aborted)
      error(
        typeof e === 'string'
          ? e
          : e instanceof Error && e.message.startsWith('The file changed')
            ? e.message
            : 'Couldn’t render this page.',
      )
  })
  return () => {
    control.abort()
    visible.delete(canvas)
    layers?.root.replaceChildren()
    canvas.height = canvas.width = 0
  }
}
// Export from the vector page at the requested resolution. Thumbnail and
// screen-preview canvases have independent, much smaller resolution limits.
export async function renderImage(
  data: ArrayBuffer,
  turns: number,
  options: import('./index').ImageOptions,
  signal: AbortSignal,
  ocrWorker?: import('pdfjs-dist').PDFWorker,
  // Draw a page that is too large for the resolution at a lower one.
  fit = false,
) {
  const lib = await pdf()
  const base = new URL('/pdfjs/', location.href).href
  const loading = lib.getDocument({
    worker: ocrWorker,
    data: new Uint8Array(data),
    cMapUrl: base + 'cmaps/',
    standardFontDataUrl: base + 'standard_fonts/',
    wasmUrl: base + 'wasm/',
    iccUrl: base + 'iccs/',
    maxImageSize: 40_000_000,
    canvasMaxAreaInBytes: 160_000_000,
    stopAtErrors: true,
  })
  const canvas = document.createElement('canvas')
  let render: RenderTask | undefined
  const abort = () => render?.cancel()
  signal.addEventListener('abort', abort)
  try {
    const doc = await loading.promise
    const page = await doc.getPage(1)
    signal.throwIfAborted()
    let scale = options.dpi / 72
    if (ocrWorker) {
      const content = await page.getTextContent()
      signal.throwIfAborted()
      if (content.items.some((item) => 'str' in item && item.str.trim())) return new Uint8Array([0])
      const base = page.getViewport({ scale: 1 })
      const { width, height } = base
      scale = Math.min(
        scale,
        Math.sqrt(15_900_000 / (width * height)),
        16000 / Math.max(width, height),
      )
      if (scale < 1) throw Error('This page is too large to recognize reliably.')
    }
    if (fit) {
      const { width, height } = page.getViewport({ scale: 1 })
      scale = Math.min(
        scale,
        Math.sqrt(15_900_000 / (width * height)),
        16000 / Math.max(width, height),
      )
    }
    const viewport = page.getViewport({
      scale,
      rotation: (page.rotate + 90 * turns) % 360,
    })
    const w = Math.round(viewport.width),
      h = Math.round(viewport.height)
    if (!(w > 0 && h > 0 && w * h <= 24_000_000 && Math.max(w, h) <= 16384))
      throw Error('This page is too large at this resolution. Choose a lower DPI.')
    canvas.width = w
    canvas.height = h
    render = page.render({
      canvas,
      viewport,
      background: '#fff',
      annotationMode: ocrWorker ? lib.AnnotationMode.DISABLE : lib.AnnotationMode.ENABLE,
    })
    steady(render, true)
    await render.promise
    signal.throwIfAborted()
    const mime = options.format === 'png' ? 'image/png' : 'image/jpeg'
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, mime, options.quality / 100),
    )
    if (!blob || blob.type !== mime) throw Error('Couldn’t encode this page. Try a lower DPI.')
    return new Uint8Array(await blob.arrayBuffer())
  } finally {
    signal.removeEventListener('abort', abort)
    canvas.height = canvas.width = 0
    await loading.destroy()
  }
}

// Keep the OCR decoder separate from preview and thumbnail work.
export function ocrRenderer(signal: AbortSignal) {
  let decoder: import('pdfjs-dist').PDFWorker | undefined
  return {
    async raster(data: ArrayBuffer, turns: number) {
      decoder ??= new (await pdf()).PDFWorker()
      return renderImage(data, turns, { format: 'png', dpi: 300, quality: 100 }, signal, decoder)
    },
    destroy() {
      decoder?.destroy()
    },
  }
}
