/** An earlier state, and when people moved on from it. */
export type Past<T> = { at: number; was: T }

let last = 0
/**
 * Comments, marks and turned pages each remember their own past. One clock for
 * all of them tells which change was the last, also after a tool is undone and
 * brings its drafts back.
 */
export const past = <T>(was: T): Past<T> => ({ at: ++last, was })
