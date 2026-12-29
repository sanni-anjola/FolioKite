import { useEffect, useRef, useState } from 'react'
import {
  FileBadge,
  KeyRound,
  LoaderCircle,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
  X,
} from 'lucide-react'
import type {
  Client,
  DigitalId,
  DocumentInfo,
  Saved,
  SignatureInfo,
  SignatureReport,
} from '@foliokite/client'
import './certificates.css'

const when = (iso: string) => new Date(iso).toLocaleString()
function Certificate({ id }: { id: Partial<DigitalId> }) {
  return (
    <dl>
      <dt>Issued by</dt>
      <dd>{id.issuer || 'Unknown'}</dd>
      <dt>Expires</dt>
      <dd>{id.expires || 'Unknown'}</dd>
      <dt>SHA-256</dt>
      <dd>
        <code>
          {id.fingerprint
            ?.toUpperCase()
            .match(/.{1,4}/g)
            ?.join(' ') || 'Unknown'}
        </code>
      </dd>
    </dl>
  )
}
function Result({ sig: s }: { sig: SignatureInfo }) {
  const bad =
    s.integrity === 'invalid' ||
    s.policy === 'violation' ||
    s.trust === 'revoked' ||
    s.timestamp === 'invalid'
  const Icon = bad
    ? ShieldAlert
    : s.trust === 'chained' && s.coverage === 'file' && s.integrity === 'intact'
      ? ShieldCheck
      : ShieldQuestion
  const changes =
    s.changes === 'none'
      ? 'None'
      : s.changes === 'later'
        ? s.modification === 'FORM_FILLING'
          ? 'Later form edits or signatures'
          : s.modification === 'LTA_UPDATES'
            ? 'Later validation information'
            : s.modification === 'OTHER'
              ? 'Unexpected later changes'
              : 'Later bytes present'
        : 'Unknown'
  return (
    <article className={bad ? 'warning' : ''}>
      <h3>
        <Icon />
        <bdi>{s.name || s.field || 'Unknown signer'}</bdi>
      </h3>
      <small>
        {s.isTimestamp ? 'Document timestamp' : 'Digital signature'}
        {s.revision ? ' · Revision ' + s.revision : ''}
      </small>
      <dl>
        <dt>Integrity</dt>
        <dd>
          {s.integrity === 'invalid'
            ? 'Invalid signature or changed bytes'
            : s.integrity === 'intact'
              ? s.coverage === 'file'
                ? 'Intact · entire file'
                : 'Intact · signed revision only'
              : s.coverage === 'partial'
                ? 'Incomplete coverage · unknown'
                : 'Unknown · unsupported or unreadable'}
        </dd>
        <dt>Signer trust</dt>
        <dd>
          {
            {
              chained: 'Chains to selected CA',
              unconfirmed: 'Could not establish trust',
              revoked: 'Revoked',
              unknown: 'Unknown',
            }[s.trust]
          }
        </dd>
        <dt>Later changes</dt>
        <dd>{changes}</dd>
        <dt>Restrictions</dt>
        <dd>
          {s.policy === 'violation'
            ? 'Policy violation or unexpected edits'
            : s.policy === 'ok'
              ? 'No violation detected'
              : 'Unknown'}
        </dd>
        <dt>Timestamp</dt>
        <dd>
          {
            {
              absent: 'None embedded',
              unknown: 'Unknown',
              invalid: 'Invalid',
              chained: 'Chains to selected CA',
            }[s.timestamp]
          }
          {s.timestampTime && ' · ' + when(s.timestampTime)}
        </dd>
      </dl>
      <details>
        <summary>Certificate details</summary>
        <Certificate id={s} />
        <dl>
          <dt>Field</dt>
          <dd>{s.field}</dd>
          <dt>Format</dt>
          <dd>
            {s.format?.replace(/^\//, '') || 'Unknown'} {s.digest}
          </dd>
          {s.claimedTime && (
            <>
              <dt>Claimed time</dt>
              <dd>{when(s.claimedTime)} · signer’s clock</dd>
            </>
          )}
        </dl>
      </details>
    </article>
  )
}
export function Certificates({
  client,
  doc,
  canSign,
  close,
}: {
  client: Client
  doc: DocumentInfo
  canSign: boolean
  close: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const engine = client.signatures!
  const [report, setReport] = useState<SignatureReport>()
  const [ids, setIds] = useState<DigitalId[]>()
  const [selected, select] = useState('')
  const [busy, stage] = useState('')
  const [error, warn] = useState('')
  const [saved, finish] = useState<Saved>()
  const working = useRef(false)
  const id = ids?.find((i) => i.fingerprint === selected)
  const run = async (label: string, action: () => Promise<void>) => {
    if (working.current) return
    working.current = true
    stage(label)
    warn('')
    try {
      await action()
    } catch (e) {
      if (String(e) !== 'Cancelled') warn(e instanceof Error ? e.message : String(e))
    } finally {
      stage('')
      working.current = false
    }
  }
  const verify = (chooseRoot: boolean) =>
    run(chooseRoot ? 'Checking against a local CA…' : 'Checking signed revisions…', async () => {
      const result = await engine.verify(doc.id, chooseRoot)
      if (result) setReport(result)
    })
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    void verify(false)
    return () => el.close()
  }, [])
  const choose = () =>
    run('Looking for digital IDs and checking the file…', async () => {
      const options = await engine.identities(doc.id)
      setIds(options)
      select(options.length === 1 ? options[0].fingerprint : '')
    })
  const sign = () =>
    id &&
    run('Choose where to save the signed copy…', async () => {
      const result = await engine.sign(doc.id, id.fingerprint, stage)
      if (result) finish(result)
    })
  const cancel = () => {
    if (busy) client.cancel()
    else close()
  }
  return (
    <dialog
      className="certificates"
      aria-label="Digital signatures"
      ref={ref}
      onCancel={(e) => {
        e.preventDefault()
        cancel()
      }}
    >
      <section>
        <div className="row">
          <h2>
            <FileBadge />
            Digital signatures
          </h2>
          <button
            className="icon"
            aria-label={busy ? 'Cancel check' : 'Close signatures'}
            onClick={cancel}
          >
            <X />
          </button>
        </div>
        <div className="certFile">
          <bdi>{doc.name}</bdi>
          <span>
            {doc.pages} {doc.pages === 1 ? 'page' : 'pages'}
          </span>
        </div>
        {busy ? (
          <div className="certBusy" role="status">
            <LoaderCircle className="spin" />
            {busy}
            <button className="toolBtn" onClick={() => client.cancel()}>
              Cancel
            </button>
          </div>
        ) : saved ? (
          <>
            <h3>
              <ShieldCheck />
              Signed copy checked
            </h3>
            <p role="status">
              <bdi>{saved.name}</bdi> was signed with {id?.name}. The signature covers the entire
              saved file.
            </p>
            <p>
              The original remains open. Open the signed copy to check certificate trust. No trusted
              timestamp was added.
            </p>
            <div className="certActions">
              <button className="primary" onClick={close}>
                Done
              </button>
            </div>
          </>
        ) : !report ? (
          <button className="toolBtn" onClick={() => verify(false)}>
            Check again
          </button>
        ) : report.signatures.length ? (
          <>
            <p>
              Checked offline. Certificate trust requires a CA you independently trust. Revocation
              status may be unknown.
            </p>
            {report.root && (
              <details>
                <summary>Selected CA · {report.root.name}</summary>
                <Certificate id={report.root} />
              </details>
            )}
            {report.signatures.map((s, i) => (
              <Result key={i} sig={s} />
            ))}
            <p>
              Use a public root certificate from a trusted source. It applies only to this check.
            </p>
            <div className="certActions">
              <button className="toolBtn" onClick={() => verify(false)}>
                Check again
              </button>
              <button className="primary" onClick={() => verify(true)}>
                Check with local CA…
              </button>
            </div>
          </>
        ) : !canSign || report.restricted ? (
          <>
            <h3>No digital signatures found</h3>
            <p>
              {doc.readOnly || doc.repaired || report.restricted
                ? 'Signing is unavailable for this document.'
                : 'Save your edits and open the saved copy before signing.'}
            </p>
          </>
        ) : !ids ? (
          <>
            <h3>No digital signatures found</h3>
            <p>
              Sign the entire PDF with a certificate from your device or a supported token. The
              signature appears in this panel and leaves the page layout unchanged.
            </p>
            <p>For a handwritten or typed mark on a page, use Fill &amp; Sign.</p>
            <div className="certActions">
              <button className="toolBtn" onClick={close}>
                Close
              </button>
              <button className="primary" onClick={choose}>
                <KeyRound />
                Sign with a digital ID
              </button>
            </div>
          </>
        ) : !ids.length ? (
          <>
            <h3>No compatible digital ID found</h3>
            <p>
              Use a current document signing certificate with a private key in macOS Keychain or
              Windows Personal (CNG), or an OpenSC token with a PIN pad on Linux.
            </p>
            <div className="certActions">
              <button className="primary" onClick={choose}>
                Try again
              </button>
            </div>
          </>
        ) : (
          <>
            <label>
              Digital ID
              <select value={selected} onChange={(e) => select(e.target.value)}>
                <option value="">Choose an identity</option>
                {ids.map((i) => (
                  <option key={i.fingerprint} value={i.fingerprint}>
                    {i.name} · {i.fingerprint.slice(0, 10)}
                  </option>
                ))}
              </select>
            </label>
            {id && <Certificate id={id} />}
            <p>
              Review every page before signing. Your name and public certificate will be included in
              the new PDF.
            </p>
            <p>Entire document · No page mark · No trusted timestamp</p>
            <div className="certActions">
              <button className="toolBtn" onClick={close}>
                Back to PDF
              </button>
              <button className="primary" disabled={!id} onClick={sign}>
                Sign a copy…
              </button>
            </div>
          </>
        )}
        {!busy && error && <p role="alert">{error}</p>}
      </section>
    </dialog>
  )
}
