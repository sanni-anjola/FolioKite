import type { Picture, Reader } from '@foliokite/client'
import { matches } from './Reading'

export type Box = Picture

/** Lay a page out unseen, and measure words on it. */
export async function offstage<T>(
  reader: Reader,
  n: number,
  signal: AbortSignal,
  measure: (layer: HTMLElement, frame: DOMRect) => T,
) {
  const host = document.createElement('div')
  host.className = 'offstage'
  host.setAttribute('aria-hidden', 'true')
  const layer = document.createElement('div')
  layer.className = 'textLayer'
  host.append(layer)
  document.body.append(host)
  try {
    const size = await reader.layer(n, signal, layer)
    host.style.width = size.width + 'px'
    host.style.height = size.height + 'px'
    return measure(layer, host.getBoundingClientRect())
  } finally {
    host.remove()
  }
}

type Run = { node: Text; from: number; to: number }
/** The text of a page as search sees it, with the nodes it comes from. */
function runs(layer: HTMLElement) {
  const list: Run[] = []
  let text = ''
  const walk = document.createTreeWalker(layer, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    if (node instanceof Text) {
      if (!node.data) continue
      list.push({ node, from: text.length, to: text.length + node.data.length })
      text += node.data
    } else if (node.nodeName === 'BR' && text) text += ' '
  }
  return { list, text }
}

function measured(list: Run[], from: number, to: number, frame: DOMRect, pad = 0) {
  const boxes: Box[] = []
  // The runs are in order, so the first one can be found quickly.
  let low = 0
  for (let high = list.length; low < high;) {
    const middle = (low + high) >> 1
    if (list[middle].to <= from) low = middle + 1
    else high = middle
  }
  for (let i = low; i < list.length && list[i].from < to; i++) {
    const run = list[i]
    const range = document.createRange()
    const start = Math.max(from - run.from, 0)
    const end = Math.min(to - run.from, run.node.length)
    range.setStart(run.node, start)
    range.setEnd(run.node, end)
    for (const r of range.getClientRects()) {
      if (r.width < 0.1 || r.height < 0.1) continue
      // The screen font stands in for the one in the PDF. Inside a longer run
      // its letters can sit a little to the side of the real ones.
      const across = Math.min(r.width, r.height)
      const before = pad * across * (start ? 2 : 1)
      const after = pad * across * (end < run.node.length ? 2 : 1)
      const flat = r.width >= r.height || end - start < 2
      const [l, right, t, b] = flat
        ? [before, after, pad * across, pad * across]
        : [pad * across, pad * across, Math.max(before, after), Math.max(before, after)]
      const x = Math.max(0, (r.left - l - frame.left) / frame.width)
      const y = Math.max(0, (r.top - t - frame.top) / frame.height)
      const width = Math.min(1, (r.right + right - frame.left) / frame.width) - x
      const height = Math.min(1, (r.bottom + b - frame.top) / frame.height) - y
      if (width > 0 && height > 0) boxes.push({ x, y, width, height })
    }
  }
  return boxes
}

/** Boxes over every place where the words stand, one list for each place. */
export function findBoxes(layer: HTMLElement, frame: DOMRect, query: string, pad: number) {
  const { list, text } = runs(layer)
  return matches(text, query).map(({ start, end }) => measured(list, start, end, frame, pad))
}

export type Word = { text: string; boxes: Box[] }
export function wordsOf(layer: HTMLElement, frame: DOMRect, most: number): Word[] {
  const { list, text } = runs(layer)
  const words: Word[] = []
  for (const { 0: word, index } of text.matchAll(/\S+/g)) {
    words.push({ text: word, boxes: measured(list, index, index + word.length, frame) })
    if (words.length === most) break
  }
  return words
}
