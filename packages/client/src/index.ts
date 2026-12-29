export interface LockedFile {
  challenge: number
  name: string
  retry: boolean
}
/** The chosen file is open already, under this ID. */
export interface OpenFile {
  open: number
}
export type Opened = DocumentInfo | LockedFile | OpenFile | null
export type Recent = { key: number; name: string; pages: number; page: number; opened: number }
export type Shelf = { keep: boolean; items: Recent[] }
export type Bookmark = { page: number; title: string }
/** Where people stopped in a file, and what they marked in it. */
export type Place = { page: number; bookmarks: Bookmark[] }
/** Recent files and bookmarks, kept on this computer and never in the PDF. */
export interface Library {
  list(): Promise<Shelf>
  open(key: number, report?: Report): Promise<Opened>
  enter(id: number): Promise<Place>
  page(id: number, page: number): Promise<void>
  bookmarks(id: number, list: Bookmark[]): Promise<void>
  /** Forget one file, or all of them. */
  forget(key?: number): Promise<Shelf>
  keep(on: boolean): Promise<Shelf>
}
export type Artwork =
  | { kind: 'text'; text: string }
  | { kind: 'tick' | 'cross' }
  | { kind: 'ink'; strokes: [number, number][][] }
  | { kind: 'image'; png: string }
  | { kind: 'stamp'; text: string; note: string; color: RGB }
export type PageMark = Artwork & {
  page: number
  turns: number
  x: number
  y: number
  width: number
  height: number
}
export type FormChanges = Record<string, string[]>
export interface FormWidget {
  name: string
  label: string
  kind: 'text' | 'multiline' | 'checkbox' | 'radio' | 'dropdown' | 'list'
  page: number
  rect: number[]
  required: boolean
  readOnly: boolean
  value: string[]
  options: [string, string][]
  multiple: boolean
  export: string
  maxLength: number | null
  size: number
  align: number
}
export interface DocumentInfo {
  fields?: FormWidget[] | null
  permissions?: { copy: boolean; print: boolean; lockable: boolean } | null
  image?: boolean
  extra?: DocumentInfo[]
  organize?: boolean
  id: number
  name: string
  pages: number
  bytes: number
  /** The file was damaged. Recovery can lose pages, so ask people to check. */
  repaired?: boolean
  reader?: boolean
  readOnly?: string
}
export interface Rotation {
  all: number
  overrides: Record<number, number>
}
export interface Saved {
  printId?: number
  name: string
  bytes: number
}
export type Source = 'system' | 'picker' | 'drop' | 'sample' | 'merge' | 'images'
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
  | ({ kind: 'crop'; from: number; to: number } & Edges)
  | {
      kind: 'number'
      from: number
      to: number
      start: number
      style: 'plain' | 'total' | 'words'
      side: 'left' | 'center' | 'right'
      top: boolean
      size: number
      margin: number
    }
/** What to take off a page, as fractions of it before any turn made here. */
export type Edges = { left: number; top: number; right: number; bottom: number }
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
/** Marks and comments on the latest version of a document. */
export type Changes = { marks: PageMark[]; review?: Review }
/** Versions of a document that build on each other, until people save a copy. */
export interface StepTools {
  /** Make marks and comments part of the file, so that other tools can work on it. */
  apply(id: number, changes: Changes, progress: Report): Promise<Output>
  /** Go on from the result of a tool. */
  keep(id: number, result: number): Promise<void>
  /** Go back to the first so many versions, or to the original with none. */
  back(id: number, versions: number): Promise<void>
}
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
/** A black box on an unrotated page, as fractions of its width and height. */
export type Area = Picture & { page: number }
export interface RedactTools {
  run(
    id: number,
    plan: Rotation,
    areas: Area[],
    /** Turn every page into a picture, not only the ones with a box. */
    all: boolean,
    /** Keep the comments on pages without a box. */
    comments: boolean,
    progress: (stage: string) => void,
  ): Promise<Output>
}
export interface Installation {
  version: string
  platform: string
  arch: string
  pdf: boolean
  ocr: boolean
  signatures: boolean
  cache: boolean
}
export type OutlineItem = {
  title: string
  destpageposfrom1: number | null
  /** The explicit PDF destination, for example [page, /XYZ, left, top, zoom]. */
  dest?: unknown
  kids: OutlineItem[]
}
/** A page in points, turned the way the PDF asks and before any turn made here. */
export type PageBox = { width: number; height: number }
/** A picture on an unrotated page, as fractions of its width and height. */
export type Picture = { x: number; y: number; width: number; height: number }
/** A place on an unrotated page, as fractions of its width and height. */
export type Spot = { x: number; y: number; size: PageBox }
export type Point = [number, number]
export type RGB = [number, number, number]
export type Line = [number, number, number, number, number]
export type MarkupStyle = 'highlight' | 'underline' | 'strike'
export type ReviewEdit = { page: number; text: string } & (
  | { kind: 'update'; index: number }
  | { kind: 'note'; color: RGB; at: Point }
  | { kind: 'markup'; color: RGB; style: MarkupStyle; lines: Line[] }
  | { kind: 'ink'; color: RGB; points: Point[] }
)
export type Review = { edits: ReviewEdit[]; flatten: boolean }
export type PdfComment = {
  rect?: number[] | null
  page: number
  index: number
  label: string
  text: string
  author: string
  editable: boolean
}
export type DigitalId = { name: string; issuer: string; expires: string; fingerprint: string }
export type SignatureInfo = Partial<DigitalId> & {
  field: string
  revision?: number
  format?: string
  digest?: string
  isTimestamp?: boolean
  integrity: 'intact' | 'invalid' | 'unknown'
  coverage: 'file' | 'revision' | 'partial' | 'unknown'
  changes: 'none' | 'later' | 'unknown'
  modification?: string
  policy: 'ok' | 'violation' | 'unknown'
  trust: 'unknown' | 'unconfirmed' | 'chained' | 'revoked'
  timestamp: 'absent' | 'unknown' | 'invalid' | 'chained'
  timestampTime?: string
  claimedTime?: string
}
export type SignatureReport = {
  signatures: SignatureInfo[]
  root: DigitalId | null
  restricted: boolean
}
export interface Client {
  signatures?: {
    verify(id: number, chooseRoot: boolean): Promise<SignatureReport | null>
    identities(id: number): Promise<DigitalId[]>
    sign(id: number, fingerprint: string, progress: Report): Promise<Saved | null>
  }
  comments?(id: number): Promise<PdfComment[]>
  /** Without them, a copy holds nothing but turned pages. */
  steps?: StepTools
  saveForm?(id: number, changes: FormChanges, progress: Report): Promise<Saved | null>
  passwords?: {
    unlock(challenge: number, password: string): Promise<DocumentInfo | LockedFile>
    forget(challenge: number): Promise<void>
    lock(id: number): Promise<LockedFile>
    protect(
      id: number,
      plan: Rotation,
      changes: Changes,
      password: string,
      progress: Report,
    ): Promise<Saved | null>
  }
  range?(id: number, offset: number, length: number): Promise<ArrayBuffer>
  outline?(id: number): Promise<OutlineItem[]>
  print?(id: number): Promise<void>
  visit?(id: number, url: string): Promise<void>
  pending?(clear?: boolean): Promise<number>
  /** The window itself. The editor hides its own bars whether or not this works. */
  fullScreen?: { set(on: boolean): Promise<void>; active(): Promise<boolean> }
  checkInstallation?(): Promise<Installation>
  ocr?: OcrTools
  redact?: RedactTools
  organizer?: PageTools
  sizes?: SizeTools
  library?: Library
  open(source: Source, report?: Report): Promise<Opened>
  page(id: number, number: number): Promise<ArrayBuffer>
  save(
    id: number,
    plan: Rotation,
    changes: Changes,
    progress: Report,
    /** Save this result of a tool instead. It has every change in it. */
    resultId?: number,
  ): Promise<Saved | null>
  setDirty?(id: number, dirty: boolean): void
  close(id: number): void
  cancel(): void
  events(
    drop: (action: Drag) => void,
    active: () => void,
    incoming?: () => void,
    /** Picked from the menu of the Mac app. */
    command?: (name: 'open' | 'close') => void,
  ): Promise<() => void>
}

export { blocks, join, lines, sideways, type Block } from './article'
export {
  type PageSize,
  type FormPage,
  Reader,
  paint,
  sharpen,
  renderImage,
  ocrRenderer,
} from './render'
