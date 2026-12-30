// Browser preview and UI test adapter. The desktop uses the native client.
import { PDFDocument, degrees, PDFName } from 'pdf-lib'
import type { Client } from '@foliokite/client'

function pick() {
  return new Promise<File | undefined>((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.pdf'
    input.onchange = () => resolve(input.files?.[0])
    input.oncancel = () => resolve(undefined)
    input.click()
  })
}

type Open = { pdf: PDFDocument; name: string; original: File; readOnly: boolean }
const docs = new Map<number, Open>()
let id = 0,
  dropped: File[] = []
let cancelled = false
function get(key: number) {
  const doc = docs.get(key)
  if (!doc) throw Error('Closed PDF')
  return doc
}
export const browser: Client = {
  async range(key, offset, length) {
    return get(key)
      .original.slice(offset, offset + length)
      .arrayBuffer()
  },
  fullScreen: {
    async set(on) {
      if (on) await document.documentElement.requestFullscreen()
      else if (document.fullscreenElement) await document.exitFullscreen()
    },
    active: async () => !!document.fullscreenElement,
  },
  async print() {
    window.print()
  },
  async visit(_, url) {
    if (/^https?:\/\//i.test(url) && (await confirm('Open this link in your browser?\n' + url)))
      window.open(url, '_blank', 'noopener,noreferrer')
  },
  async events(drop) {
    function over(e: DragEvent) {
      e.preventDefault()
      drop('enter')
    }
    function leave(e: DragEvent) {
      if (!e.relatedTarget) drop('leave')
    }
    function receive(e: DragEvent) {
      e.preventDefault()
      dropped = Array.from(e.dataTransfer?.files ?? [])
      drop('drop')
    }
    window.addEventListener('dragover', over)
    window.addEventListener('dragleave', leave)
    window.addEventListener('drop', receive)
    return () => {
      window.removeEventListener('dragover', over)
      window.removeEventListener('dragleave', leave)
      window.removeEventListener('drop', receive)
    }
  },
  async open(source) {
    cancelled = false
    if (source === 'drop' && dropped.length !== 1) throw Error('Drop one PDF at a time.')
    const file =
      source === 'sample'
        ? new File([await (await fetch('/alpine.pdf')).blob()], 'Alpine Journal.pdf')
        : source === 'drop'
          ? dropped[0]
          : await pick()
    dropped = []
    if (!file) return null
    if (!/\.pdf$/i.test(file.name)) throw Error('Choose a PDF file.')
    if (file.size > 64 * 1024 * 1024)
      throw Error('Open large PDFs in the desktop app. The browser preview is limited to 64 MB.')
    let candidate: PDFDocument
    try {
      candidate = await PDFDocument.load(await file.arrayBuffer(), { updateMetadata: false })
      if (!candidate.getPageCount()) throw Error()
    } catch {
      throw Error('Choose a readable PDF without a password.')
    }
    if (cancelled) return null
    const readOnly =
      candidate.catalog.has(PDFName.of('AcroForm')) || candidate.catalog.has(PDFName.of('Perms'))
    docs.set(++id, { pdf: candidate, name: file.name, original: file, readOnly })
    return {
      reader: true,
      readOnly: readOnly ? 'Form or signature · not verified' : undefined,
      id,
      name: file.name,
      bytes: file.size,
      pages: candidate.getPageCount(),
    }
  },
  async page(key, n) {
    const { pdf } = get(key)
    const single = await PDFDocument.create()
    const [page] = await single.copyPages(pdf, [n - 1])
    single.addPage(page)
    return (await single.save()).slice().buffer
  },
  async save(key, plan, _, progress) {
    const { pdf, name, readOnly } = get(key)
    if (readOnly) throw Error()
    cancelled = false
    progress('Preparing download')
    const copy = await PDFDocument.load(await pdf.save())
    copy.getPages().forEach((page, i) => {
      page.setRotation(
        degrees((page.getRotation().angle + 90 * (plan.overrides[i + 1] ?? plan.all)) % 360),
      )
    })
    const bytes = await copy.save()
    if (cancelled) return null
    const a = document.createElement('a')
    a.download = name.replace(/\.pdf$/i, '-copy.pdf')
    a.href = URL.createObjectURL(new Blob([bytes.slice().buffer], { type: 'application/pdf' }))
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 30000)
    return { name: a.download, bytes: bytes.length }
  },
  close(key) {
    docs.delete(key)
  },
  cancel() {
    cancelled = true
  },
}
