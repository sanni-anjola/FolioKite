import type { Picture } from '@foliokite/client'
import type { Word } from './words'

/** A stretch that differs: words from..to on either side. */
export type Hunk = { a: [number, number]; b: [number, number] }

/** Pairs of word groups that stand exactly once on both sides, in order. */
function anchors(a: string[], b: string[], [a0, a1]: number[], [b0, b1]: number[], n: number) {
  const once = (list: string[], from: number, to: number) => {
    const at = new Map<string, number>()
    for (let i = from; i + n <= to; i++) {
      const key = n === 1 ? list[i] : list.slice(i, i + n).join('\n')
      at.set(key, at.has(key) ? -1 : i)
    }
    return at
  }
  const left = once(a, a0, a1)
  const right = once(b, b0, b1)
  const pairs: [number, number][] = []
  for (const [key, i] of left) {
    const j = right.get(key)
    if (i >= 0 && j !== undefined && j >= 0) pairs.push([i, j])
  }
  // The longest run of pairs that are in order on the other side, too.
  const tails: number[] = []
  const before = new Array<number>(pairs.length)
  pairs.forEach(([, j], k) => {
    let low = 0
    for (let high = tails.length; low < high;) {
      const middle = (low + high) >> 1
      if (pairs[tails[middle]][1] < j) low = middle + 1
      else high = middle
    }
    before[k] = low ? tails[low - 1] : -1
    tails[low] = k
  })
  const chain: [number, number][] = []
  for (let k = tails.length ? tails[tails.length - 1] : -1; k >= 0; k = before[k])
    chain.push(pairs[k])
  return chain.reverse()
}

const effort = 600
/** The shortest way from one side to the other (Myers), as equal pairs. When
 * it gets too long, the way that came furthest, and where it ended. */
function shortest(a: string[], b: string[], [a0, a1]: number[], [b0, b1]: number[]) {
  const n = a1 - a0
  const m = b1 - b0
  const most = Math.min(n + m, effort)
  const mid = most + 1
  const v = new Int32Array(2 * most + 3)
  const trace: Int32Array[] = []
  const back = (x: number, y: number, d: number) => {
    const pairs: [number, number][] = []
    for (let e = d; e >= 0; e--) {
      const at = (k: number) => trace[e][k + e + 1]
      const k = x - y
      const down = k === -e || (k !== e && at(k - 1) < at(k + 1))
      const from = e ? (down ? at(k + 1) : at(k - 1)) : 0
      const start = e && !down ? from + 1 : from
      while (x > start) pairs.push([a0 + --x, b0 + --y])
      if (e) {
        y = from - (down ? k + 1 : k - 1)
        x = from
      }
    }
    return pairs
  }
  for (let d = 0; d <= most; d++) {
    trace.push(v.slice(mid - d - 1, mid + d + 2))
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && v[mid + k - 1] < v[mid + k + 1])
      let x = down ? v[mid + k + 1] : v[mid + k - 1] + 1
      while (x < n && x - k < m && a[a0 + x] === b[b0 + x - k]) x++
      v[mid + k] = x
      if (x >= n && x - k >= m) return { pairs: back(n, m, d), end: [a1, b1] }
    }
  }
  let [x, y] = [0, 0]
  for (let k = -most; k <= most; k += 2) {
    const far = v[mid + k]
    if (far <= n && far - k <= m && far - k >= 0 && 2 * far - k > x + y) [x, y] = [far, far - k]
  }
  return { pairs: back(x, y, most), end: [a0 + x, b0 + y] }
}

export function diff(a: string[], b: string[]) {
  const equal: [number, number][] = []
  // The last number counts steps in a row that found next to nothing.
  const work: [number, number, number, number, number][] = [[0, a.length, 0, b.length, 0]]
  while (work.length) {
    let [a0, a1, b0, b1, poor] = work.pop()!
    for (; a0 < a1 && b0 < b1 && a[a0] === b[b0]; a0++, b0++) equal.push([a0, b0])
    for (; a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]; a1--, b1--) equal.push([a1 - 1, b1 - 1])
    if (a0 === a1 || b0 === b1) continue
    let chain: [number, number][] = []
    // Anchors were looked for before, when this is the rest of a long search.
    if (!poor && a1 - a0 + b1 - b0 > 60)
      for (const n of [4, 2, 1]) {
        chain = anchors(a, b, [a0, a1], [b0, b1], n)
        if (chain.length) break
      }
    if (!chain.length) {
      const { pairs, end } = shortest(a, b, [a0, a1], [b0, b1])
      for (const pair of pairs) equal.push(pair)
      const far = end[0] - a0 + end[1] - b0
      const next = pairs.length * 10 < far ? poor + 1 : 0
      if (next < 8) work.push([end[0], a1, end[1], b1, next])
      continue
    }
    for (const [i, j] of chain) {
      equal.push([i, j])
      work.push([a0, i, b0, j, 0])
      ;[a0, b0] = [i + 1, j + 1]
    }
    work.push([a0, a1, b0, b1, 0])
  }
  equal.sort((x, y) => x[0] - y[0])
  const hunks: Hunk[] = []
  let [i, j] = [0, 0]
  for (const [x, y] of [...equal, [a.length, b.length]]) {
    if (x > i || y > j) {
      const last = hunks[hunks.length - 1]
      // One or two equal words between changes are chance, not a match.
      const run = last ? i - last.a[1] : Infinity
      const size = (h: Hunk) => h.a[1] - h.a[0] + h.b[1] - h.b[0]
      if (last && (run <= 1 || (run <= 3 && size(last) > 5 && x - i + y - j > 5))) {
        last.a[1] = x
        last.b[1] = y
      } else hunks.push({ a: [i, x], b: [j, y] })
    }
    ;[i, j] = [x + 1, y + 1]
  }
  return { equal, hunks }
}

export type Token = Word & { page: number; key: string }
const plain = (word: string) =>
  word
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u201a\u2032]/g, "'")
    .replace(/[\u201c\u201d\u201e\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\u00ad/g, '')

/** The words of a file in one long row, and its repeating margins in another. */
export function streams(pages: Word[][]) {
  const lines = new Map<string, number>()
  const margins = pages.map((words) => {
    const rows = new Map<string, Word[]>()
    for (const word of words) {
      const box = word.boxes[0]
      if (!box) continue
      const middle = box.y + box.height / 2
      if (middle > 0.09 && middle < 0.91) continue
      const row = String(Math.round(middle * 200))
      rows.set(row, [...(rows.get(row) ?? []), word])
    }
    return [...rows.values()].map((row) => {
      const text = row
        .map((w) => w.text)
        .join(' ')
        .replace(/\d+/g, '#')
      lines.set(text, (lines.get(text) ?? 0) + 1)
      return { row, text }
    })
  })
  const body: Token[] = []
  const edge: Token[] = []
  pages.forEach((words, i) => {
    const repeated = new Set(
      margins[i].flatMap(({ row, text }) => (lines.get(text)! > 1 ? row : [])),
    )
    for (const word of words) {
      let key = plain(word.text)
      if (repeated.has(word)) {
        // Page numbers change with every page that comes or goes.
        const number = /^\D?(\d{1,4})\D?$/.exec(key)
        if (number && Number(number[1]) <= pages.length + 20) key = '#'
        edge.push({ ...word, key, page: i + 1 })
        continue
      }
      const last = body[body.length - 1]
      // A word split at the end of a line is one word.
      if (last && /\p{L}-$/u.test(last.key) && /^\p{Ll}/u.test(key) && last.page === i + 1) {
        last.key = last.key.slice(0, -1) + key
        last.text = last.text.slice(0, -1) + word.text
        last.boxes = [...last.boxes, ...word.boxes]
      } else body.push({ ...word, key, page: i + 1 })
    }
  })
  return { body, edge }
}

/** One side of a change: where it is and what it says. */
export type Side = {
  page: number
  text: string
  places: { page: number; box: Picture; gap?: boolean }[]
}
export type Change = {
  kind: 'added' | 'removed' | 'changed' | 'picture'
  sides: [Side, Side]
}

function side(list: Token[], [from, to]: [number, number]): Side {
  if (from < to) {
    const words = list.slice(from, to)
    return {
      page: words[0].page,
      text:
        words
          .slice(0, 60)
          .map((w) => w.text)
          .join(' ') + (words.length > 60 ? ' …' : ''),
      places: words.flatMap(({ page, boxes }) => boxes.map((box) => ({ page, box }))),
    }
  }
  // Nothing here: point at the gap where the words would be.
  const before = list[from - 1]
  const next = list[from]
  const near = before ?? next
  const box = before ? before.boxes[before.boxes.length - 1] : next?.boxes[0]
  if (!near || !box) return { page: near?.page ?? 1, text: '', places: [] }
  const gap = {
    ...box,
    x: before ? Math.min(0.99, box.x + box.width) : Math.max(0, box.x - 0.008),
    width: 0.006,
  }
  return { page: near.page, text: '', places: [{ page: near.page, box: gap, gap: true }] }
}

export type Comparison = {
  changes: Change[]
  /** The page of the other file that shows the same, from one to the other. */
  pairs: Map<number, number>
  /** Pairs with their words in the same places, so that pictures compare. */
  still: [number, number][]
  /** Pages that match, but with the words somewhere else. */
  moved: number
}
export function compareText(a: Word[][], b: Word[][]): Comparison {
  const left = streams(a)
  const right = streams(b)
  const changes: Change[] = []
  const votes = new Map<string, { a: number; b: number; all: number; still: number }>()
  for (const part of ['body', 'edge'] as const) {
    const [x, y] = [left[part], right[part]]
    const { equal, hunks } = diff(
      x.map((w) => w.key),
      y.map((w) => w.key),
    )
    for (const [i, j] of equal) {
      const key = x[i].page + ':' + y[j].page
      const vote = votes.get(key) ?? { a: x[i].page, b: y[j].page, all: 0, still: 0 }
      votes.set(key, vote)
      vote.all++
      const [p, q] = [x[i].boxes[0], y[j].boxes[0]]
      if (p && q && Math.abs(p.x - q.x) < 0.003 && Math.abs(p.y - q.y) < 0.003) vote.still++
    }
    for (const { a, b } of hunks)
      changes.push({
        kind: a[0] === a[1] ? 'added' : b[0] === b[1] ? 'removed' : 'changed',
        sides: [side(x, a), side(y, b)],
      })
  }
  const best = (from: 'a' | 'b') => {
    const map = new Map<number, typeof votes extends Map<string, infer V> ? V : never>()
    for (const vote of votes.values())
      if (vote.all > (map.get(vote[from])?.all ?? 0)) map.set(vote[from], vote)
    return map
  }
  const forth = best('a')
  const over = best('b')
  const pairs = new Map<number, number>()
  const still: [number, number][] = []
  let moved = 0
  for (const [page, vote] of forth) {
    if (over.get(vote.b) !== vote) continue
    pairs.set(page, vote.b)
    if (vote.still >= vote.all * 0.9) still.push([page, vote.b])
    else moved++
  }
  return { changes, pairs, still, moved }
}

/** Pairs of alike pages in order, for pages without words. */
export function alike(a: Uint8ClampedArray[], b: Uint8ClampedArray[]) {
  const apart = (x: Uint8ClampedArray, y: Uint8ClampedArray) => {
    let sum = 0
    for (let i = 0; i < x.length; i++) sum += Math.abs(x[i] - y[i])
    return sum / x.length / 255
  }
  const skip = 0.09
  const width = b.length + 1
  const cost = new Float64Array((a.length + 1) * width)
  for (let i = 0; i <= a.length; i++)
    for (let j = 0; j <= b.length; j++) {
      if (!i && !j) continue
      cost[i * width + j] = Math.min(
        i ? cost[(i - 1) * width + j] + skip : Infinity,
        j ? cost[i * width + j - 1] + skip : Infinity,
        i && j ? cost[(i - 1) * width + j - 1] + apart(a[i - 1], b[j - 1]) : Infinity,
      )
    }
  const pairs: [number, number][] = []
  for (let i = a.length, j = b.length; i && j;) {
    const here = cost[i * width + j]
    if (here === cost[(i - 1) * width + j] + skip) i--
    else if (here === cost[i * width + j - 1] + skip) j--
    else pairs.push([--i, --j])
  }
  return pairs.reverse()
}

type Pixels = Pick<ImageData, 'data' | 'width' | 'height'>
/** Boxes around what looks different on two pages of the same shape. */
export function lookDifferent(a: Pixels, b: Pixels, ignore: Picture[]): Picture[] {
  const cell = 4
  const cols = Math.ceil(a.width / cell)
  const rows = Math.ceil(a.height / cell)
  const off = new Uint8Array(cols * rows)
  let count = 0
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      let n = 0
      const sum = [0, 0, 0]
      for (let y = r * cell; y < Math.min(a.height, (r + 1) * cell); y++)
        for (let x = c * cell; x < Math.min(a.width, (c + 1) * cell); x++) {
          const i = (y * a.width + x) * 4
          for (let k = 0; k < 3; k++) sum[k] += a.data[i + k] - b.data[i + k]
          n++
        }
      if (!sum.some((s) => Math.abs(s) / n > 16)) continue
      const [x, y] = [(c + 0.5) / cols, (r + 0.5) / rows]
      const air = 0.006
      const known = ignore.some(
        (box) =>
          x > box.x - air &&
          x < box.x + box.width + air &&
          y > box.y - air &&
          y < box.y + box.height + air,
      )
      if (known) continue
      off[r * cols + c] = 1
      count++
    }
  if (!count) return []
  if (count > off.length * 0.3) return [{ x: 0, y: 0, width: 1, height: 1 }]
  // Gather cells that are close together.
  const boxes: Picture[] = []
  const reach = 4
  for (let start = 0; start < off.length; start++) {
    if (off[start] !== 1) continue
    off[start] = 2
    const stack = [start]
    let size = 0
    let [l, t, r, b] = [cols, rows, 0, 0]
    while (stack.length) {
      const at = stack.pop()!
      const [c, row] = [at % cols, Math.floor(at / cols)]
      size++
      ;[l, t, r, b] = [Math.min(l, c), Math.min(t, row), Math.max(r, c), Math.max(b, row)]
      for (let y = Math.max(0, row - reach); y <= Math.min(rows - 1, row + reach); y++)
        for (let x = Math.max(0, c - reach); x <= Math.min(cols - 1, c + reach); x++)
          if (off[y * cols + x] === 1) {
            off[y * cols + x] = 2
            stack.push(y * cols + x)
          }
    }
    if (size > 1)
      boxes.push({
        x: l / cols,
        y: t / rows,
        width: (r - l + 1) / cols,
        height: (b - t + 1) / rows,
      })
  }
  if (boxes.length <= 40) return boxes
  const x = Math.min(...boxes.map((v) => v.x))
  const y = Math.min(...boxes.map((v) => v.y))
  return [
    {
      x,
      y,
      width: Math.max(...boxes.map((v) => v.x + v.width)) - x,
      height: Math.max(...boxes.map((v) => v.y + v.height)) - y,
    },
  ]
}
