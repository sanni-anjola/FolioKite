import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Eye, EyeOff, FileLock2, LockKeyhole, ShieldCheck, X } from 'lucide-react'
import './password.css'

type Props = {
  mode: 'open' | 'protect'
  name: string
  retry?: boolean
  submit: (password: string) => void
  close: () => void
}

// Uncontrolled fields keep passwords out of React state. Clear the inputs on
// submission, cancellation and unmount, including when a native job fails.
export function PasswordDialog({ mode, name, retry, submit, close }: Props) {
  const creating = mode === 'protect'
  const title = creating ? 'Protect a copy' : 'Open protected PDF'
  const dialog = useRef<HTMLDialogElement>(null)
  const password = useRef<HTMLInputElement>(null)
  const confirm = useRef<HTMLInputElement>(null)
  const [visible, setVisible] = useState(false)
  const [error, setError] = useState(retry ? 'Incorrect password. Try again.' : '')
  useEffect(() => {
    const el = dialog.current!
    const form = el.querySelector('form')!
    el.showModal()
    password.current?.focus()
    const hide = () => setVisible(false)
    window.addEventListener('blur', hide)
    return () => {
      window.removeEventListener('blur', hide)
      form.reset()
      el.close()
    }
  }, [])
  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const input = password.current!
    const text = input.value
    const bytes = new TextEncoder().encode(text)
    const length = bytes.length
    bytes.fill(0)
    if (!text || (creating && !text.trim())) {
      setError(
        creating
          ? 'Choose a password with more than just spaces.'
          : 'Enter the password to open this PDF.',
      )
      input.focus()
    } else if (/[\r\n\0]/.test(text)) {
      setError('Use a single line without control characters.')
      input.focus()
    } else if (length > (creating ? 127 : 1024)) {
      setError(
        creating
          ? 'Use at most 127 UTF-8 bytes. Some characters use more than one byte.'
          : 'This password is too long.',
      )
      input.focus()
    } else if (creating && text !== confirm.current?.value) {
      setError('Passwords don’t match. Enter the same password twice.')
      confirm.current?.select()
    } else {
      event.currentTarget.reset()
      submit(text)
    }
  }
  const field = {
    type: visible ? 'text' : 'password',
    autoComplete: 'off',
    autoCapitalize: 'none',
    autoCorrect: 'off',
    spellCheck: false,
    'data-1p-ignore': 'true',
    'data-lpignore': 'true',
    onChange: () => setError(''),
    'aria-invalid': !!error,
    'aria-describedby': error ? 'passwordError' : 'passwordHint',
  }
  return (
    <dialog
      ref={dialog}
      className="passwordDialog"
      aria-labelledby="passwordTitle"
      onCancel={close}
    >
      <form onSubmit={send} autoComplete="off">
        <div className="row">
          <span className="lockIcon">{creating ? <ShieldCheck /> : <FileLock2 />}</span>
          <button type="button" className="icon" aria-label="Close password dialog" onClick={close}>
            <X />
          </button>
        </div>
        <h2 id="passwordTitle">{title}</h2>
        <p className="protectedName" title={name}>
          {name}
        </p>
        <label htmlFor="pdfPassword">{creating ? 'New password' : 'Password'}</label>
        <div className="secretField">
          <input ref={password} id="pdfPassword" {...field} />
          <button
            type="button"
            className="icon"
            aria-label={visible ? 'Hide password' : 'Show password'}
            aria-pressed={visible}
            onClick={() => setVisible(!visible)}
          >
            {visible ? <EyeOff /> : <Eye />}
          </button>
        </div>
        {creating && (
          <>
            <label htmlFor="confirmPassword">Confirm password</label>
            <div className="secretField">
              <input ref={confirm} id="confirmPassword" {...field} />
            </div>
          </>
        )}
        {error && (
          <p role="alert" id="passwordError">
            {error}
          </p>
        )}
        <p id="passwordHint">
          {creating
            ? 'Choose a long, unique passphrase and keep it somewhere safe. FolioKite can’t recover it. Your original stays unchanged.'
            : 'This PDF will open read-only. FolioKite forgets the password when you lock or close it.'}
        </p>
        <div className="row passwordActions">
          {creating && (
            <span>
              <LockKeyhole />
              AES-256
            </span>
          )}
          <button className="toolBtn" type="button" onClick={close}>
            Cancel
          </button>
          <button className="primary" type="submit">
            {creating ? 'Save protected copy' : 'Open PDF'}
          </button>
        </div>
      </form>
    </dialog>
  )
}
