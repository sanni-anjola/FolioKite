import { useEffect, useRef, useState } from 'react'

/** Part of a text: one sentence, to read out and to show. */
export type Said = { page: number; block: number; from: number; to: number }
type Part = Said & { text: string }

export function sentences(text: string): { from: number; to: number }[] {
  const list: { from: number; to: number }[] = []
  const add = (from: number, to: number) => {
    // Some voices stop in the middle of very long sentences.
    while (to - from > 260) {
      const space = text.lastIndexOf(' ', from + 260)
      const cut = space > from ? space + 1 : from + 260
      list.push({ from, to: cut })
      from = cut
    }
    if (text.slice(from, to).trim()) list.push({ from, to })
  }
  if ('Segmenter' in Intl) {
    for (const { index, segment } of new Intl.Segmenter(undefined, {
      granularity: 'sentence',
    }).segment(text))
      add(index, index + segment.length)
  } else add(0, (text as string).length)
  return list
}

/** Only voices on this computer. Others send the text to a server. */
const local = () => speechSynthesis.getVoices().filter((voice) => voice.localService)
export const canSpeak = () =>
  typeof speechSynthesis !== 'undefined' && typeof SpeechSynthesisUtterance !== 'undefined'

export function useVoices() {
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>(() => (canSpeak() ? local() : []))
  useEffect(() => {
    if (!canSpeak()) return
    const update = () => setVoices(local())
    update()
    speechSynthesis.addEventListener?.('voiceschanged', update)
    return () => speechSynthesis.removeEventListener?.('voiceschanged', update)
  }, [])
  return voices
}

/** Pages without text to pass before giving up. */
const patience = 20

/** The voice people picked, or the first one that speaks their language. */
export function pickVoice(voices: SpeechSynthesisVoice[], uri: string) {
  const language = navigator.language.toLowerCase()
  const same = (length: number) =>
    voices.filter((v) =>
      v.lang.toLowerCase().replace('_', '-').startsWith(language.slice(0, length)),
    )
  const close = same(5)
  return (
    voices.find((v) => v.voiceURI === uri) ??
    close.find((v) => v.default) ??
    close[0] ??
    same(2)[0] ??
    voices[0]
  )
}

/**
 * Read parts of a document out, one after the other. A pause keeps the place
 * and starts its sentence again, since engines differ in how well they go on.
 */
export function useSpeech({
  parts,
  pages,
  voice,
  rate,
}: {
  /** What a page says. It can take a moment to read. */
  parts: (page: number) => Promise<Part[]>
  pages: number
  voice?: SpeechSynthesisVoice
  rate: number
}) {
  const [said, show] = useState<Said>()
  const [playing, setPlaying] = useState(false)
  const [ended, setEnded] = useState(false)
  /** No text on many pages in a row, as in a scan. */
  const [silent, setSilent] = useState(false)
  const turn = useRef(0)
  const at = useRef<{ page: number; index: number }>(undefined)
  const latest = useRef({ parts, voice, rate })
  latest.current = { parts, voice, rate }

  const silence = () => {
    turn.current++
    if (canSpeak()) speechSynthesis.cancel()
  }
  const speak = async (page: number, index: number, back = false) => {
    silence()
    const mine = turn.current
    setPlaying(true)
    setEnded(false)
    setSilent(false)
    let empty = 0
    while (page >= 1 && page <= pages && empty < patience) {
      const list = await latest.current.parts(page).catch((): Part[] => [])
      if (mine !== turn.current) return
      const part = list[index < 0 ? list.length + index : index]
      if (part) {
        const position = list.indexOf(part)
        at.current = { page, index: position }
        show(part)
        const words = new SpeechSynthesisUtterance(part.text)
        const { voice, rate } = latest.current
        if (voice) {
          words.voice = voice
          words.lang = voice.lang
        }
        words.rate = rate
        const next = () => mine === turn.current && void speak(page, position + 1)
        words.onend = next
        words.onerror = (e) => {
          if (e.error !== 'canceled' && e.error !== 'interrupted') stop()
        }
        speechSynthesis.speak(words)
        return
      }
      if (!list.length) empty++
      page += back ? -1 : 1
      index = back ? -1 : 0
    }
    setPlaying(false)
    if (empty === patience || (empty && !at.current)) setSilent(true)
    else if (!back) setEnded(true)
  }
  const pause = () => {
    silence()
    setPlaying(false)
  }
  const stop = () => {
    pause()
    setSilent(false)
    at.current = undefined
    show(undefined)
  }
  const step = (by: 1 | -1) => {
    if (!at.current) return
    const { page, index } = at.current
    if (index + by < 0) void speak(page - 1 || 1, page > 1 ? -1 : 0, page > 1)
    else void speak(page, index + by)
  }
  // A new voice or speed takes over at the current sentence.
  useEffect(() => {
    if (playing && at.current) void speak(at.current.page, at.current.index)
  }, [voice?.voiceURI, rate])
  useEffect(() => {
    window.addEventListener('pagehide', silence)
    return () => {
      window.removeEventListener('pagehide', silence)
      silence()
    }
  }, [])
  return {
    said,
    playing,
    ended,
    silent,
    start: (page: number, index = 0) => void speak(page, index),
    toggle(page: number) {
      if (playing) pause()
      else void speak(at.current?.page ?? page, at.current?.index ?? 0)
    },
    pause,
    stop,
    step,
  }
}
