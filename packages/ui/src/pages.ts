import type { DocumentInfo, PageRef, Rotation } from '@foliokite/client'

export const sequence = (docs: DocumentInfo[], plan?: Rotation): PageRef[] =>
  docs.flatMap((doc, i) =>
    Array.from({ length: doc.pages }, (_, j) => ({
      id: doc.id,
      page: j + 1,
      turns: !i && plan ? (plan.overrides[j + 1] ?? plan.all) : 0,
    })),
  )

export function repairNote(docs: DocumentInfo[]) {
  const names = docs.filter((d) => d.repaired).map((d) => d.name)
  if (!names.length) return ''
  return names.join(', ') + ' was damaged and has been recovered. Check that every page is there.'
}

export function ranges(text: string, total: number, limit?: number): number[][] {
  let count = 0
  return text.split(',').map((part) => {
    const match = /^\s*(\d+)\s*(?:[-–]\s*(\d+))?\s*$/.exec(part)
    if (!match) throw Error('Use page numbers or ranges, like 1–3, 5.')
    const a = Number(match[1]),
      b = Number(match[2] ?? match[1])
    if (Math.min(a, b) < 1 || Math.max(a, b) > total)
      throw Error('Choose pages from 1 to ' + total + '.')
    const length = Math.abs(a - b) + 1
    count += length
    if (limit && count > limit)
      throw Error('Choose a range of up to ' + limit + ' pages per print job.')
    if (count > Math.max(100000, total * 2))
      throw Error('Too many repeated pages in this selection.')
    return Array.from({ length }, (_, i) => a - 1 + i * Math.sign(b - a))
  })
}
export function describe(list: number[]) {
  const parts: string[] = []
  for (let i = 0; i < list.length; i++) {
    const start = list[i]
    while (list[i + 1] === list[i] + 1) i++
    parts.push(start === list[i] ? String(start + 1) : start + 1 + '-' + (list[i] + 1))
  }
  return parts.join(', ')
}

export function relocate(pages: PageRef[], positions: number[], target: number) {
  const indices = new Set(positions)
  const remaining = pages.filter((_, i) => !indices.has(i))
  const moved = pages.filter((_, i) => indices.has(i))
  const start = Math.min(Math.max(0, target), remaining.length)
  return {
    pages: [...remaining.slice(0, start), ...moved, ...remaining.slice(start)],
    selection: Array.from({ length: moved.length }, (_, i) => start + i),
  }
}
