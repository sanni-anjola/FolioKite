import type { PDFPageProxy } from 'pdfjs-dist'
import type { Picture } from './index'

/** A page as running text. Every part knows how far down the page it starts. */
export type Block = { at: number } & (
  | { kind: 'text'; text: string; list?: boolean; edge?: boolean }
  | { kind: 'heading'; text: string; level: 1 | 2 | 3 }
  | { kind: 'figure'; box: Clip; paper: boolean }
)
/** A part of the page, and how many quarters its text is turned to the right. */
export type Clip = Picture & { turns?: number }

type Item = {
  str: string
  dir: string
  transform: number[]
  width: number
  height: number
  hasEOL: boolean
}
export type Line = {
  text: string
  x: number
  /** The baseline, down from the top of the page. */
  y: number
  right: number
  size: number
  /** Parts that stand far apart, as in a table. */
  cells: number
}

/** Put the pieces of a page back into lines, in the order of the PDF. */
export function lines(items: Item[], place: (x: number, y: number) => number[]): Line[] {
  const list: Line[] = []
  let line: Line | undefined
  for (const item of items) {
    const size = Math.hypot(item.transform[2], item.transform[3]) || item.height
    if (item.str.trim() && size) {
      const [x, y] = place(item.transform[4], item.transform[5])
      const [right, end] = place(
        item.transform[4] +
          (item.transform[0] / (Math.hypot(item.transform[0], item.transform[1]) || 1)) *
            item.width,
        item.transform[5] +
          (item.transform[1] / (Math.hypot(item.transform[0], item.transform[1]) || 1)) *
            item.width,
      )
      // Words along the side of the page, like a stamp from an archive.
      if (Math.abs(end - y) > size) continue
      const gap = line ? x - line.right : 0
      const same =
        line && Math.abs(line.y - y) < 0.45 * Math.max(line.size, size) && gap > -0.5 * size
      if (line && same) {
        const space = gap > 0.18 * size && !/\s$/.test(line.text) && !/^\s/.test(item.str)
        line.text += (space ? ' ' : '') + item.str
        if (gap > 1.8 * size) line.cells++
        line.right = right
        // A raised number does not make its line larger.
        if (item.str.trim().length > 3) line.size = Math.max(line.size, size)
      } else {
        line = { text: item.str, x, y, right, size, cells: 1 }
        list.push(line)
      }
    } else if (line && item.str && !/\s$/.test(line.text)) line.text += ' '
  }
  for (const l of list) l.text = l.text.replace(/\s+/g, ' ').trim()
  return list.filter((l) => l.text)
}

const bullet = /^(?:[•◦▪‣·●○■–—*-]|\(?(?:\d{1,3}|[a-zA-Z])[.)])\s+\S/
const numberOnly =
  /^(?:page\s*)?[-–(]?\s*(?:\d{1,5}|[ivxlc]{1,7})(?:\s*(?:\/|of)\s*\d{1,5})?\s*[-–)]?$/i

/** The most common size of the letters, by how many there are. */
function usual(list: Line[]) {
  const count = new Map<number, number>()
  for (const { size, text } of list) {
    const key = Math.round(size * 2) / 2
    count.set(key, (count.get(key) ?? 0) + text.length)
  }
  return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0
}

/** Join lines to paragraphs. Works on sizes in points, from the top left. */
export function blocks(list: Line[], page: { width: number; height: number }): Block[] {
  const body = usual(list)
  const result: Block[] = []
  let last: Line | undefined
  /** How far the lines of the current paragraph reach. */
  let reach = 0
  for (let i = 0; i < list.length; i++) {
    const line = list[i]
    // Rows of a table make no sense as running text. Show them as they are.
    let end = i
    while (end < list.length && list[end].cells > 1) {
      const next = list[end + 1]
      if (next && (next.y <= list[end].y || next.y - list[end].y > 4 * line.size)) {
        end++
        break
      }
      end++
    }
    if (end - i >= 3) {
      const rows = list.slice(i, end)
      const left = Math.min(...rows.map((r) => r.x)) - 6
      const right = Math.max(...rows.map((r) => r.right)) + 6
      const top = rows[0].y - rows[0].size * 1.4
      const bottom = rows[rows.length - 1].y + line.size * 0.7
      result.push({
        kind: 'figure',
        at: top / page.height,
        paper: true,
        box: {
          x: Math.max(0, left / page.width),
          y: Math.max(0, top / page.height),
          width: Math.min(1, right / page.width) - Math.max(0, left / page.width),
          height: Math.min(1, bottom / page.height) - Math.max(0, top / page.height),
        },
      })
      i = end - 1
      last = undefined
      continue
    }
    const at = (line.y - line.size) / page.height
    const large = line.size > body * 1.16
    const edge = line.y < page.height * 0.075 || line.y > page.height * 0.93
    if (edge && numberOnly.test(line.text)) continue
    const step = last ? line.y - last.y : 0
    const near = !!last && step > 0 && step < 1.75 * Math.max(last.size, line.size)
    const alike = !!last && Math.abs(last.size - line.size) < 0.08 * line.size
    const previous = result[result.length - 1]
    if (large && !edge && line.text.length < 220) {
      const level = line.size > body * 1.9 ? 1 : line.size > body * 1.4 ? 2 : 3
      if (previous?.kind === 'heading' && near && alike)
        previous.text = join(previous.text, line.text)
      else result.push({ kind: 'heading', at, text: line.text, level })
      last = line
      reach = line.right
      continue
    }
    const item = bullet.test(line.text)
    const indented = !!last && line.x - last.x > 0.8 * line.size && line.x - last.x < 6 * line.size
    // A line that stops early ends its paragraph.
    const short =
      !!last && last.right < reach - 0.16 * (reach - last.x) && /[.!?:”"’)]$/.test(last.text)
    // The same paragraph can go on at the top of the next column.
    const column = !!last && step < 0 && !/[.!?:”"]$/.test(last.text)
    const goesOn =
      previous?.kind === 'text' &&
      !!previous.edge === edge &&
      alike &&
      !item &&
      (column || (near && !short && (!indented || !!previous.list)))
    if (goesOn && previous.kind === 'text') {
      previous.text = join(previous.text, line.text)
      reach = column ? line.right : Math.max(reach, line.right)
    } else {
      result.push({
        kind: 'text',
        at,
        text: line.text,
        list: item || undefined,
        edge: edge || undefined,
      })
      reach = line.right
    }
    last = line
  }
  return result
}

/** A hyphen at the end of a line splits a word, unless the next part starts anew. */
export function join(a: string, b: string) {
  if (/\p{L}[-\u00ad\u2010]$/u.test(a) && /^\p{Ll}/u.test(b)) return a.slice(0, -1) + b
  return a + ' ' + b
}

/** How many quarters most of the text on a page is turned to the right. */
export function sideways(items: Pick<Item, 'str' | 'transform'>[], rotate: number) {
  const count = [0, 0, 0, 0]
  for (const { str, transform } of items) {
    const angle = (Math.atan2(-transform[1], transform[0]) * 180) / Math.PI + rotate
    count[((Math.round(angle / 90) % 4) + 4) % 4] += str.trim().length
  }
  const most = Math.max(...count)
  return count[0] === most ? 0 : count.indexOf(most)
}
/** Where a part of the upright page is on the page as people see it. */
function turned({ x, y, width, height }: Picture, turns: number): Picture {
  if (turns === 1) return { x: 1 - y - height, y: x, width: height, height: width }
  if (turns === 2) return { x: 1 - x - width, y: 1 - y - height, width, height }
  return { x: y, y: 1 - x - width, width: height, height: width }
}

export async function readPage(page: PDFPageProxy) {
  const content = await page.getTextContent()
  const items = content.items.filter((item) => 'str' in item) as Item[]
  const turns = sideways(items, page.rotate)
  // Read a page with sideways text as if it were turned upright.
  const viewport = page.getViewport({ scale: 1, rotation: (page.rotate + 360 - turns * 90) % 360 })
  const list = blocks(
    lines(items, (x, y) => viewport.convertToViewportPoint(x, y)),
    viewport,
  )
  if (turns)
    for (const b of list) if (b.kind === 'figure') b.box = { ...turned(b.box, turns), turns }
  return list
}
