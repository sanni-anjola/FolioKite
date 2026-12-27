import { useState } from 'react'
import { ArrowDown, Check, CheckCircle2, X } from 'lucide-react'
import type { Analysis, Output, Profile, Task } from '@foliokite/client'
import { size } from './App'

const profiles: Profile[] = ['lossless', 'detail', 'balanced', 'compact']
const labels = { lossless: 'Lossless', detail: 'Detail', balanced: 'Balanced', compact: 'Compact' }
const descriptions = {
  lossless: 'Keep original image quality',
  detail: 'Keep full image resolution',
  balanced: 'Reduce large images to 2,000 px',
  compact: 'Up to 1,320 px. Fine print may soften.',
}
const paper = {
  A4: [210, 297],
  A5: [148, 210],
  Letter: [215.9, 279.4],
}
type Props = {
  original: number
  analysis?: Analysis
  output?: Output
  close: () => void
  reset: () => void
  prepare: (task: Task, smaller?: boolean) => void
  save: () => void
  saved: boolean
}

export function SizePanel({
  original,
  analysis,
  output,
  close,
  reset,
  prepare,
  save,
  saved,
}: Props) {
  const [profile, setProfile] = useState<Profile>(analysis?.recommended ?? 'lossless')
  const [limit, setLimit] = useState(false)
  const [amount, setAmount] = useState('')
  const [unit, setUnit] = useState(1e6)
  const [format, setFormat] = useState<keyof typeof paper | 'Custom'>('A4')
  const [w, setWidth] = useState('210')
  const [h, setHeight] = useState('297')
  const [width, height] = format === 'Custom' ? [Number(w), Number(h)] : paper[format]
  const bytes = Math.floor(Number(amount.replace(',', '.')) * unit + 1e-6)
  const valid = Number.isSafeInteger(bytes) && bytes > 0
  const fits = valid && bytes >= original
  const choices = analysis?.eligible ? profiles : profiles.slice(0, 1)
  const next =
    output?.profile &&
    choices
      .slice(choices.indexOf(output.profile) + 1)
      .find(
        (p) =>
          !analysis?.estimates.length ||
          analysis.estimates.some((e) => e.profile === p && e.bytes < output.bytes),
      )
  const missed = output?.limit != null && output.bytes > output.limit
  const saving = output ? 100 * (1 - output.bytes / original) : 0
  const title = analysis ? 'Compress PDF' : 'Resize pages'
  const suggestion = !analysis?.eligible
    ? analysis?.images
      ? 'Images will stay untouched. Optimize the PDF structure only.'
      : 'No embedded images found. Lossless keeps text and graphics sharp.'
    : analysis.estimates.length
      ? 'Similar images across pages. Estimated sizes use a sample of this PDF.'
      : 'Image sizes or content vary. Check the actual size after processing.'
  return (
    <section className="sizePanel" aria-label={title}>
      <div className="row">
        <h2>{title}</h2>
        <button className="icon" aria-label="Close size tools" onClick={close}>
          <X />
        </button>
      </div>
      {output ? (
        <div className="resultInfo">
          <div className="success">
            <CheckCircle2 />
            {saved ? 'Copy saved' : 'Ready to save'}
          </div>
          <div className="resultSize" title={output.bytes.toLocaleString() + ' bytes'}>
            {size(output.bytes)}
          </div>
          {output.limit != null && <small>{output.bytes.toLocaleString()} bytes</small>}
          {output.profile ? (
            <p>
              <b>
                {saving < 1 ? 'Less than 1' : Math.min(99.9, Math.round(saving * 10) / 10)}% smaller
              </b>{' '}
              than {size(original)} · {labels[output.profile]}
            </p>
          ) : (
            <p>
              {format} · {width} × {height} mm
            </p>
          )}
          {output.profile && (
            <div className="sizeTrack">
              <div style={{ width: Math.min(100, (output.bytes / original) * 100) + '%' }} />
            </div>
          )}
          {output.limit != null && (
            <p className="limitInfo">
              {missed
                ? 'Couldn’t reach ' +
                  amount +
                  ' ' +
                  (unit === 1e6 ? 'MB' : 'KB') +
                  '. This is the smallest checked copy.'
                : 'Fits your size limit.'}
            </p>
          )}
          <p className="compareHelp">
            Switch between Original and Result to check each page. Saving creates a separate copy of
            the result.
          </p>
          {!saved && (
            <button className="primary full" onClick={save}>
              Save result
            </button>
          )}
          {next && !missed && (
            <>
              <button
                className="secondary full"
                onClick={() => prepare({ kind: 'compress', profile: next }, true)}
              >
                <ArrowDown />
                Make smaller
              </button>
              <small>
                Try {labels[next]} from the original. {descriptions[next]}
              </small>
            </>
          )}
          <button className="textBtn" onClick={reset}>
            Change settings
          </button>
        </div>
      ) : analysis ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            prepare(limit ? { kind: 'target', bytes } : { kind: 'compress', profile })
          }}
        >
          <p>{suggestion}</p>
          <div className="mode scope">
            <button type="button" aria-pressed={!limit} onClick={() => setLimit(false)}>
              Quality
            </button>
            <button type="button" aria-pressed={limit} onClick={() => setLimit(true)}>
              Size limit
            </button>
          </div>
          {limit ? (
            <div className="target">
              <label htmlFor="amount">Maximum file size</label>
              <div className="fields">
                <input
                  id="amount"
                  type="text"
                  inputMode="decimal"
                  pattern="[0-9]*[.,]?[0-9]+"
                  required
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                />
                <select
                  aria-label="Size unit"
                  value={unit}
                  onChange={(e) => setUnit(+e.target.value)}
                >
                  <option value={1e6}>MB</option>
                  <option value={1000}>KB</option>
                </select>
              </div>
              <p>
                {fits
                  ? 'Your original already fits this limit.'
                  : amount && !valid
                    ? 'Enter a positive size.'
                    : analysis.eligible
                      ? 'Tries Lossless first, then stronger settings up to Compact. Several passes may be needed. Fine print can soften.'
                      : 'Only lossless optimization is available for this PDF.'}
              </p>
              <small>
                1 MB = 1,000 KB. If the limit is out of reach, you’ll see the smallest improvement.
              </small>
            </div>
          ) : (
            <div className="choices">
              {choices.map((p) => {
                const estimate = analysis.estimates.find((e) => e.profile === p)
                return (
                  <button
                    type="button"
                    key={p}
                    aria-pressed={profile === p}
                    onClick={() => setProfile(p)}
                  >
                    <span className="optionTitle">
                      <span className="dot">{profile === p && <Check />}</span>
                      {labels[p]}
                      {analysis.recommended === p && <span className="rec">Suggested</span>}
                      {estimate && <span className="estimate">≈ {size(estimate.bytes)}</span>}
                    </span>
                    <small>{descriptions[p]}</small>
                  </button>
                )
              })}
            </div>
          )}
          <button className="primary full" disabled={limit && (!valid || fits)}>
            Compress PDF
          </button>
          <small className="hint">
            {!limit && profile !== 'lossless'
              ? 'Eligible images are re-encoded. Text stays selectable.'
              : 'Your original stays unchanged.'}
          </small>
        </form>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            prepare({ kind: 'resize', width, height })
          }}
        >
          <p>
            Fit every page to a paper size. Content is centered and keeps its proportions and
            orientation.
          </p>
          <div className="choices">
            {([...Object.keys(paper), 'Custom'] as (keyof typeof paper | 'Custom')[]).map((f) => (
              <button
                type="button"
                key={f}
                aria-pressed={format === f}
                onClick={() => setFormat(f)}
              >
                <span className="optionTitle">
                  <span className="dot">{format === f && <Check />}</span>
                  {f}
                  {f !== 'Custom' && <small className="estimate">{paper[f].join(' × ')} mm</small>}
                </span>
              </button>
            ))}
          </div>
          {format === 'Custom' && (
            <div className="fields">
              {[w, h].map((val, i) => (
                <label key={i}>
                  {i ? 'Height' : 'Width'} (mm)
                  <input
                    type="number"
                    step="any"
                    min={10}
                    max={5000}
                    required
                    value={val}
                    onChange={(e) => (i ? setHeight : setWidth)(e.target.value)}
                  />
                </label>
              ))}
            </div>
          )}
          <button className="primary full">Resize pages</button>
          <small className="hint">Changes paper size only. Images keep their resolution.</small>
        </form>
      )}
    </section>
  )
}
