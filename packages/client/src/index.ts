export interface DocumentInfo {
  image?: boolean
  extra?: DocumentInfo[]
  organize?: boolean
  id: number
  name: string
  pages: number
  bytes: number
  /** The file was damaged. Recovery can lose pages, so ask people to check. */
  repaired?: boolean
}
export interface Rotation {
  all: number
  overrides: Record<number, number>
}
export interface Saved {
  name: string
  bytes: number
}
export type Source = 'picker' | 'drop' | 'sample' | 'merge' | 'images'
export type Drag = 'enter' | 'leave' | 'drop'
export type Profile = 'lossless' | 'detail' | 'balanced' | 'compact'
export interface Analysis {
  images: number
  eligible: number
  recommended: Profile
  estimates: { profile: Profile; bytes: number }[]
}
export type Task =
  | { kind: 'compress'; profile: Profile }
  | { kind: 'target'; bytes: number }
  | { kind: 'resize'; width: number; height: number }
export interface Output {
  id: number
  bytes: number
  profile: Profile | null
  limit: number | null
}
export interface SizeTools {
  analyze(id: number): Promise<Analysis>
  prepare(
    id: number,
    plan: Rotation,
    task: Task,
    progress: (stage: string) => void,
    smallerThan?: number,
  ): Promise<Output>
  discard(id: number): void
}
export type PageRef = { id: number; page: number; turns: number }
export type Layout = { paper: 'original' | 'a4' | 'letter'; margin: number }
export type ImageOptions = { format: 'png' | 'jpg'; dpi: number; quality: number }
export type Report = (stage: string) => void
export interface PageTools {
  add(
    id: number,
    source: 'picker' | 'drop',
    layout: Layout,
    report: Report,
  ): Promise<DocumentInfo[]>
  layout(id: number, layout: Layout, report: Report): Promise<void>
  release(id: number): void
  export(id: number, groups: PageRef[][], split: boolean, report: Report): Promise<string | null>
  images(
    id: number,
    pages: PageRef[],
    options: ImageOptions,
    report: Report,
  ): Promise<string | null>
}
export interface Word {
  text: string
  line: number
  confidence: number
  x: number
  y: number
  width: number
  height: number
}
export interface OcrSummary {
  added: number
  words: number
  existing: number[]
  empty: number[]
  /** Pages with marked words, worst first. */
  uncertain: number[]
  /** How many of those were hard to read as a whole. */
  unclear: number
}
export type OcrResult = { output: Output | null; summary: OcrSummary }
export interface OcrTools {
  run(
    id: number,
    plan: Rotation,
    pages: number[],
    progress: (done: number, stage: string) => void,
  ): Promise<OcrResult>
  words(id: number, number: number): Promise<Word[]>
}
export interface Installation {
  version: string
  platform: string
  arch: string
  pdf: boolean
  ocr: boolean
  cache: boolean
}
export interface Client {
  checkInstallation?(): Promise<Installation>
  ocr?: OcrTools
  organizer?: PageTools
  sizes?: SizeTools
  open(source: Source, report?: Report): Promise<DocumentInfo | null>
  page(id: number, number: number): Promise<ArrayBuffer>
  save(
    id: number,
    plan: Rotation,
    progress: (stage: string) => void,
    resultId?: number,
  ): Promise<Saved | null>
  setDirty?(id: number, dirty: boolean): void
  close(id: number): void
  cancel(): void
  events(drop: (action: Drag) => void, active: () => void): Promise<() => void>
}

export { paint, renderImage, ocrRenderer } from './render'
