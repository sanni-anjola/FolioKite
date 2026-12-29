import type { Artwork } from '@foliokite/client'

let context: CanvasRenderingContext2D | null
/** The width in the font that saved text and stamps use. */
export function measureText(text: string, size: number) {
  context ??= document.createElement('canvas').getContext('2d')
  if (!context) return text.length * size * 0.6
  context.font = size + 'px FolioText, Arial, sans-serif'
  return context.measureText(text).width
}

/** The same drawing as Art::Stamp in the engine. */
export function StampArt({
  m,
}: {
  m: Extract<Artwork, { kind: 'stamp' }> & { width: number; height: number }
}) {
  const { width: w, height: h } = m
  const line = h * 0.06
  const color = 'rgb(' + m.color.join() + ')'
  const rows = m.note
    ? [
        { words: m.text, size: 0.4, base: 0.475, bold: 0.045 },
        { words: m.note, size: 0.2, base: 0.18, bold: 0.012 },
      ]
    : [{ words: m.text, size: 0.5, base: 0.325, bold: 0.045 }]
  return (
    <svg viewBox={'0 0 ' + w + ' ' + h} fill={color} stroke={color}>
      <rect
        x={line / 2}
        y={line / 2}
        width={w - line}
        height={h - line}
        rx={h * 0.16}
        fill="none"
        strokeWidth={line}
      />
      {rows.map(({ words, size, base, bold }) => {
        const full = size * h
        const fitted = Math.min(full, ((w - h * 0.5) / measureText(words, full)) * full)
        return (
          <text
            key={base}
            x={w / 2}
            y={h - base * h}
            textAnchor="middle"
            fontSize={fitted}
            strokeWidth={fitted * bold}
            fontFamily="FolioText, Arial, sans-serif"
          >
            {words}
          </text>
        )
      })}
    </svg>
  )
}
