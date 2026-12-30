import { useEffect, useRef, useState } from 'react'
import { CheckCircle2, CircleAlert, LoaderCircle, RefreshCw, X } from 'lucide-react'
import type { Installation } from '@foliokite/client'

export function InstallationCheck({
  run,
  close,
}: {
  run: () => Promise<Installation>
  close: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [report, setReport] = useState<Installation>()
  const [error, setError] = useState(false)
  const [attempt, retry] = useState(0)
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  useEffect(() => {
    let active = true
    setError(false)
    setReport(undefined)
    run().then(
      (result) => {
        if (active) setReport(result)
      },
      () => {
        if (active) setError(true)
      },
    )
    return () => {
      active = false
    }
  }, [run, attempt])
  const items = [
    ['pdf', 'PDF preview and export'],
    ['signatures', 'Digital signatures'],
    ['ocr', 'English text recognition'],
    ['cache', 'Temporary file recovery'],
  ] as const
  const platform =
    report &&
    ({ macos: 'macOS', windows: 'Windows', linux: 'Linux' }[report.platform] ?? report.platform)
  return (
    <dialog ref={ref} aria-label="Check installation" onClose={close}>
      <section className="installReport">
        <div className="row">
          <h2>Check installation</h2>
          <button
            className="icon"
            aria-label="Close installation check"
            onClick={() => ref.current?.close()}
          >
            <X />
          </button>
        </div>
        <div role="status" aria-live="polite">
          {report ? (
            <>
              <p>
                FolioKite {report.version} · {platform} · {report.arch}
              </p>
              <ul>
                {items.map(([id, label]) => (
                  <li key={id}>
                    {report[id] ? <CheckCircle2 /> : <CircleAlert className="attention" />}
                    <span>{label}</span>
                    <strong>
                      {report[id] ? 'Ready' : id === 'ocr' && !report.pdf ? 'Skipped' : 'Check'}
                    </strong>
                  </li>
                ))}
              </ul>
              {!report.pdf ? (
                <p>Reinstall FolioKite to restore PDF tools. On Linux, check the qpdf package.</p>
              ) : !report.ocr ? (
                <p>
                  Other PDF tools still work. Reinstall the English OCR files or repair FolioKite.
                </p>
              ) : null}
              {report.pdf && !report.signatures && (
                <p>Reinstall FolioKite to restore the signature engine.</p>
              )}
              {!report.cache && (
                <p>
                  Check available space and access to your application cache. Temporary files may
                  remain after a crash.
                </p>
              )}
              <details>
                <summary>View diagnostic report</summary>
                <p>Only these details are included. Nothing is sent.</p>
                <textarea
                  aria-label="Diagnostic report"
                  readOnly
                  rows={4}
                  onFocus={(e) => e.target.select()}
                  value={[
                    'FolioKite ' + report.version + ' · ' + platform + ' ' + report.arch,
                    ...items.map(
                      ([id, label]) =>
                        label +
                        ' — ' +
                        (report[id] ? 'ready' : id === 'ocr' && !report.pdf ? 'skipped' : 'check'),
                    ),
                  ].join('\n')}
                />
              </details>
            </>
          ) : error ? (
            <p>Couldn’t run the checks. Try again after restarting FolioKite.</p>
          ) : (
            <p className="checking">
              <LoaderCircle className="spin" />
              Testing the built-in sample…
            </p>
          )}
        </div>
        <div className="row">
          <small>Runs entirely on this device.</small>
          {(report || error) && (
            <button className="checkLink" onClick={() => retry((i) => i + 1)}>
              <RefreshCw />
              Recheck
            </button>
          )}
        </div>
      </section>
    </dialog>
  )
}
