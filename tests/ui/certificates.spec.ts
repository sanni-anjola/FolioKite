import { test, expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { use } from './controls'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
async function start(page: Page, mode: 'unsigned' | 'signed' | 'empty' | 'wait' | 'protected') {
  const bytes = readFileSync('apps/desktop/public/alpine.pdf').toString('base64')
  await page.addInitScript(
    ({ mode, bytes }) => {
      const host = window as any
      host.isTauri = true
      host.calls = []
      const data = Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0))
      const identity = {
        name: 'Alpine Research',
        issuer: 'FolioKite TEST authority',
        fingerprint: 'a'.repeat(64),
        expires: '2029-01-03',
      }
      let release: ((value: any) => void) | undefined
      host.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (cmd: string, args: any) => {
          host.calls.push([cmd, args])
          if (cmd === 'plugin:event|listen') return 1
          if (cmd === 'pending_pdfs') return 0
          if (cmd === 'open_pdf')
            return [
              {
                id: 1,
                reader: true,
                name: 'Alpine Journal.pdf',
                pages: 10000,
                bytes: 1053118374,
                readOnly:
                  mode === 'signed'
                    ? 'Signature present · not verified'
                    : mode === 'protected'
                      ? 'Restricted PDF'
                      : null,
                permissions:
                  mode === 'protected' ? { copy: false, print: false, lockable: false } : null,
              },
            ]
          if (cmd === 'page') return data.slice().buffer
          if (cmd === 'read_range') throw Error('Whole large file requested')
          if (cmd === 'verify_signatures') {
            if (mode === 'wait')
              return new Promise((r) => {
                release = r
              })
            return {
              root: args.chooseRoot ? identity : null,
              restricted: mode === 'signed',
              signatures:
                mode === 'signed'
                  ? [
                      {
                        ...identity,
                        field: 'First',
                        revision: 2,
                        integrity: 'intact',
                        coverage: 'revision',
                        changes: 'later',
                        modification: 'FORM_FILLING',
                        trust: args.chooseRoot ? 'chained' : 'unknown',
                        timestamp: 'absent',
                        policy: 'ok',
                      },
                      {
                        field: 'Second',
                        revision: 3,
                        integrity: 'invalid',
                        coverage: 'file',
                        changes: 'none',
                        trust: 'unknown',
                        timestamp: 'invalid',
                        policy: 'violation',
                      },
                    ]
                  : [],
            }
          }
          if (cmd === 'cancel_job') {
            release?.(null)
            return
          }
          if (cmd === 'digital_ids')
            return mode === 'empty'
              ? []
              : [identity, { ...identity, name: 'Second ID', fingerprint: 'b'.repeat(64) }]
          if (cmd === 'sign_pdf')
            return host.calls.filter(([c]: string[]) => c === cmd).length === 1
              ? null
              : { name: 'Alpine-signed.pdf', bytes: 1053120000 }
          if (['close_pdf', 'set_dirty'].includes(cmd)) return
          throw Error('Unexpected ' + cmd)
        },
      }
    },
    { mode, bytes },
  )
  await page.goto('/')
  await page.getByText('Open PDF').click()
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
}
test('signing requires deliberate ID selection, preserves the original and allows cancellation', async ({
  page,
}) => {
  await start(page, 'unsigned')
  await use(page, 'Digital signatures')
  const dialog = page.getByRole('dialog', { name: 'Digital signatures' })
  await expect(dialog).toContainText('No digital signatures found')
  await expect(dialog).toContainText('10000 pages')
  await button(page, 'Sign with a digital ID').click()
  const sign = button(page, 'Sign a copy…')
  await expect(sign).toBeDisabled()
  await page.getByRole('combobox', { name: 'Digital ID' }).selectOption('b'.repeat(64))
  await expect(dialog).toContainText('No page mark')
  await expect(dialog).toContainText('FolioKite TEST authority')
  if (process.env.M11_SHOTS) await page.screenshot({ path: 'tmp/m11/sign.png' })
  await sign.click()
  await expect(sign).toBeEnabled()
  await sign.click()
  await expect(dialog).toContainText('Signed copy checked')
  await expect(dialog).toContainText('Alpine-signed.pdf')
  await button(page, 'Done').click()
  await expect(page.getByText('Alpine Journal.pdf')).toBeVisible()
  const calls = await page.evaluate(() => (window as any).calls as [string, any][])
  expect(calls.filter(([cmd]) => cmd === 'sign_pdf').map(([, args]) => args.fingerprint)).toEqual([
    'b'.repeat(64),
    'b'.repeat(64),
  ])
  expect(calls.some(([cmd]) => cmd === 'read_range')).toBe(false)
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(
    'Second ID',
  )
})
test('verification distinguishes integrity, later changes, local trust and invalid timestamps', async ({
  page,
}) => {
  await start(page, 'signed')
  await expect(button(page, 'Save a copy')).toHaveCount(0)
  // A locked mode says why instead of doing nothing.
  await button(page, 'Comment').click({ force: true })
  await expect(page.getByText(/Editing would break the signature/)).toHaveCount(2)
  await expect(button(page, 'Read')).toHaveAttribute('aria-pressed', 'true')
  await button(page, 'Verify signatures').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('Intact · signed revision only')
  await expect(dialog).toContainText('Later form edits or signatures')
  await expect(dialog).toContainText('Invalid signature or changed bytes')
  await expect(dialog).toContainText('Policy violation')
  await expect(dialog).not.toContainText('Chains to selected CA')
  await expect(button(page, 'Sign with a digital ID')).toHaveCount(0)
  if (process.env.M11_SHOTS) await page.screenshot({ path: 'tmp/m11/verify.png' })
  await button(page, 'Check with local CA…').click()
  await expect(dialog).toContainText('Chains to selected CA')
  await button(page, 'Check again').click()
  await expect(dialog).not.toContainText('Chains to selected CA')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(page.getByText('Alpine Journal.pdf')).toBeVisible()
})
test('missing credentials and pending rotations keep signing unavailable', async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 560 })
  await start(page, 'empty')
  await use(page, 'Digital signatures')
  await button(page, 'Sign with a digital ID').click()
  await expect(page.getByText('No compatible digital ID found')).toBeVisible()
  await expect(button(page, 'Sign a copy…')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await use(page, 'Rotate pages')
  await button(page, 'Rotate right').click()
  await use(page, 'Digital signatures')
  await expect(page.getByRole('dialog')).toContainText('Save your edits')
})
test('cancel an in-progress verification without closing the document', async ({ page }) => {
  await start(page, 'wait')
  await use(page, 'Digital signatures')
  await button(page, 'Cancel').click()
  await expect(button(page, 'Check again')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByText('Alpine Journal.pdf')).toBeVisible()
})
test('protected files never start a certificate job', async ({ page }) => {
  await start(page, 'protected')
  await expect(button(page, 'Digital signatures')).toHaveCount(0)
  await expect(button(page, 'Verify signatures')).toHaveCount(0)
})
