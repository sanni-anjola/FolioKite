import type { Client } from './index'
import type { RenderTask } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'

const pdf = async () => {
  const mod = await import('pdfjs-dist/legacy/build/pdf.mjs')
  mod.GlobalWorkerOptions.workerSrc = workerUrl
  return mod
}

// One decoder at a time. Never start a backlog of thumbnail extractions on scroll.
interface Request {
  signal: AbortSignal
  run(): Promise<void>
}
// Reuse a worker for adjacent pages. Each individual PDF is destroyed after paint.
let worker: import('pdfjs-dist').PDFWorker | undefined
let retire: number | undefined
// Keep a reference only while the main sheet is mounted. A visible thumbnail
// can sample that canvas without requesting or decoding the same page twice.
let primary: { id: number; page: number; canvas: HTMLCanvasElement; ratio: number } | undefined
const queue: Request[] = []
let busy = false
async function pump() {
  if (busy) return
  busy = true
  clearTimeout(retire)
  try {
    while (queue.length) {
      const job = queue.shift()!
      if (!job.signal.aborted) await job.run()
    }
  } finally {
    busy = false
    retire = window.setTimeout(() => {
      worker?.destroy()
      worker = undefined
    }, 15000)
  }
}

export function paint(
  client: Client,
  id: number,
  page: number,
  canvas: HTMLCanvasElement,
  thumbnail: boolean,
  done: (ratio: number) => void,
  error: (message: string) => void,
) {
  const control = new AbortController()
  const { signal } = control
  let rendering: RenderTask | undefined
  const job: Request = {
    signal,
    async run() {
      try {
        if (thumbnail && primary?.id === id && primary.page === page) {
          const { canvas: source, ratio } = primary
          const scale = 210 / Math.max(source.width, source.height)
          canvas.width = Math.ceil(source.width * scale)
          canvas.height = Math.ceil(source.height * scale)
          const context = canvas.getContext('2d')!
          context.imageSmoothingQuality = 'high'
          context.drawImage(source, 0, 0, canvas.width, canvas.height)
          done(ratio)
          return
        }
        const [lib, data] = await Promise.all([pdf(), client.page(id, page)])
        if (signal.aborted) return
        const base = new URL('/pdfjs/', location.href).href
        worker ??= new lib.PDFWorker()
        const loading = lib.getDocument({
          worker,
          data: new Uint8Array(data),
          cMapUrl: base + 'cmaps/',
          standardFontDataUrl: base + 'standard_fonts/',
          wasmUrl: base + 'wasm/',
          iccUrl: base + 'iccs/',
          maxImageSize: 64_000_000,
          canvasMaxAreaInBytes: 64_000_000,
          stopAtErrors: true,
        })
        try {
          const document = await loading.promise
          const proxy = await document.getPage(1)
          if (signal.aborted) return
          const { width, height } = proxy.getViewport({ scale: 1 })
          const longSide = thumbnail ? 210 : 2450
          const viewport = proxy.getViewport({ scale: longSide / Math.max(width, height) })
          canvas.width = Math.max(1, Math.ceil(viewport.width))
          canvas.height = Math.max(1, Math.ceil(viewport.height))
          rendering = proxy.render({ canvas, viewport })
          await rendering.promise
          if (!signal.aborted) {
            if (!thumbnail) primary = { id, page, canvas, ratio: width / height }
            done(width / height)
          }
        } finally {
          await loading.destroy()
        }
      } catch (e) {
        if (!signal.aborted) error(typeof e === 'string' ? e : 'Couldn’t render this page.')
      }
    },
  }
  if (thumbnail) queue.push(job)
  else queue.unshift(job)
  // Collect sibling effects first so the main preview wins over thumbnails.
  queueMicrotask(pump)
  return () => {
    if (primary?.canvas === canvas) primary = undefined
    control.abort()
    rendering?.cancel()
    const i = queue.indexOf(job)
    if (i !== -1) queue.splice(i, 1)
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
      const { width, height } = page.getViewport({ scale: 1 })
      scale = Math.min(
        scale,
        Math.sqrt(15_900_000 / (width * height)),
        16000 / Math.max(width, height),
      )
      if (scale < 1) throw Error('This page is too large to recognize reliably.')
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
