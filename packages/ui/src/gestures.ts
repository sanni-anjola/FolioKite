import { useEffect, useRef, type RefObject } from 'react'
import type { Hold } from './layout'

type Actions = {
  paged: boolean
  zoom: number
  zoomTo: (zoom: number, at: Hold) => void
  /** Move to the next or previous row of pages. */
  turn: (direction: 1 | -1) => void
}
// WebKit reports a trackpad pinch with its own events.
type GestureEvent = UIEvent & { scale: number; clientX: number; clientY: number }

/** Pinch to zoom, and in page-by-page view scroll past an edge to turn the page. */
export function useGestures(stage: RefObject<HTMLElement | null>, actions: Actions) {
  const latest = useRef(actions)
  latest.current = actions
  useEffect(() => {
    const el = stage.current!
    const place = (e: { clientX: number; clientY: number }) => {
      const box = el.getBoundingClientRect()
      return { x: e.clientX - box.left, y: e.clientY - box.top }
    }
    let last = -1000, // when the wheel last moved
      size = 0, // how hard
      moved = 0, // how far this push has gone
      ready = false, // whether this push began at the edge
      since = 0 // when the page last turned, or the edge was reached
    const wheel = (e: WheelEvent) => {
      const { paged, zoom, zoomTo, turn } = latest.current
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        // A mouse wheel moves in far larger steps than a pinch.
        const by = Math.max(-25, Math.min(25, e.deltaY))
        zoomTo(zoom * Math.exp(-by / 100), place(e))
        return
      }
      if (!paged || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return
      const down = e.deltaY > 0
      const force = Math.abs(e.deltaY)
      const edge = down ? el.scrollTop + el.clientHeight >= el.scrollHeight - 2 : el.scrollTop <= 1
      if (e.timeStamp - last > 150) {
        ready = edge
        moved = 0
      }
      if (!edge) since = e.timeStamp
      moved += force
      // A trackpad keeps sending weaker and weaker steps after the fingers
      // lift. Those must not turn page after page. A steady wheel may.
      const steady = force >= 40 && force >= size && e.timeStamp - since > 350
      if (edge && ((ready && moved > 30) || steady)) {
        ready = false
        since = e.timeStamp
        turn(down ? 1 : -1)
      }
      last = e.timeStamp
      size = force
    }
    let from = 1
    const begin = (e: Event) => {
      e.preventDefault()
      from = latest.current.zoom
    }
    const pinch = (e: Event) => {
      e.preventDefault()
      const gesture = e as GestureEvent
      latest.current.zoomTo(from * gesture.scale, place(gesture))
    }
    el.addEventListener('wheel', wheel, { passive: false })
    el.addEventListener('gesturestart', begin)
    el.addEventListener('gesturechange', pinch)
    return () => {
      el.removeEventListener('wheel', wheel)
      el.removeEventListener('gesturestart', begin)
      el.removeEventListener('gesturechange', pinch)
    }
  }, [stage])
}
