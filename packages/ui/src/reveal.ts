type Place = 'nearest' | 'center'

/** How far to move so that from..to fits into 0..size, with room on both sides. */
function shift(from: number, to: number, size: number, before: number, after: number) {
  if (from < before && to > size - after) return 0
  // Start with the beginning when it doesn't fit.
  if (from < before || to - from > size - before - after) return from - before
  return Math.max(0, to - (size - after))
}

/** Scroll an element into view inside its own list. scrollIntoView() may push
 * the whole window as well, which hides the top bar on a Mac. */
export function reveal(el: Element | null | undefined, block: Place = 'nearest') {
  let box = el?.parentElement
  while (box && !/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement
  if (!el || !box) return
  const style = getComputedStyle(box)
  const margin = parseFloat(getComputedStyle(el).scrollMarginTop) || 0
  const room = (side: 'Top' | 'Bottom' | 'Left' | 'Right') =>
    (parseFloat(style[`scrollPadding${side}`]) || 0) + margin
  const at = el.getBoundingClientRect()
  const frame = box.getBoundingClientRect()
  const top = frame.top + box.clientTop
  const left = frame.left + box.clientLeft
  box.scrollTop +=
    block === 'center'
      ? (at.top + at.bottom) / 2 - top - box.clientHeight / 2
      : shift(at.top - top, at.bottom - top, box.clientHeight, room('Top'), room('Bottom'))
  box.scrollLeft += shift(
    at.left - left,
    at.right - left,
    box.clientWidth,
    room('Left'),
    room('Right'),
  )
}

/** Nothing outside the lists should ever scroll, whatever moves the focus. */
export function keepWindowStill() {
  const back = () => {
    if (window.scrollX || window.scrollY) window.scrollTo(0, 0)
  }
  window.addEventListener('scroll', back)
  return () => window.removeEventListener('scroll', back)
}
