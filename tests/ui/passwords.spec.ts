import { test, expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { use } from './controls'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
async function start(page: Page, mode: 'locked' | 'restricted' | 'plain') {
  const bytes = Array.from(readFileSync('apps/desktop/public/alpine.pdf'))
  await page.addInitScript(
    ({ bytes, mode }) => {
      const host = window as any
      host.isTauri = true
      host.calls = [] as string[]
      let sequence = 1
      const locked = { name: 'Board minutes.pdf', challenge: 52, retry: false }
      const permissions = {
        copy: mode !== 'restricted',
        print: mode !== 'restricted',
        lockable: mode === 'locked',
      }
      const protectedFile = {
        id: 5,
        name: locked.name,
        pages: 6,
        bytes: bytes.length,
        reader: true,
        readOnly: 'Password protected',
        permissions,
      }
      host.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (cmd: string, args: any) => {
          host.calls.push(cmd)
          if (cmd === 'plugin:event|listen') return 1
          if (cmd === 'pending_pdfs') return 0
          if (cmd === 'open_pdf') {
            if (mode === 'locked' || sequence++ > 1) return locked
            if (mode === 'restricted') return [{ ...protectedFile, readOnly: 'Restricted PDF' }]
            return [
              { id: 12, name: 'Alpine Journal.pdf', reader: true, pages: 6, bytes: bytes.length },
            ]
          }
          if (cmd === 'unlock_pdf') {
            if (args.challenge !== locked.challenge) throw Error('Expired')
            if (args.password !== 'Élan 水 trail') return { ...locked, retry: true }
            return [protectedFile]
          }
          if (cmd === 'lock_pdf') return locked
          if (cmd === 'protect_copy') {
            host.protectValid =
              args.plan.overrides[1] === 1 && args.password === 'Élan 水 trail' && args.id === 12
            return { name: 'Alpine-protected.pdf', bytes: 15000 }
          }
          if (cmd === 'read_range')
            return Uint8Array.from(bytes.slice(args.offset, args.offset + args.length)).buffer
          if (cmd === 'page') return Uint8Array.from(bytes).buffer
          if (['close_pdf', 'set_dirty', 'forget_challenge'].includes(cmd)) return
          throw Error('Unexpected ' + cmd)
        },
      }
    },
    { bytes, mode },
  )
  await page.goto('/')
  await page.getByText('Open PDF').click()
}
test('open with retry, lock now, cancel and clear all password fields', async ({ page }) => {
  await start(page, 'locked')
  const dialog = page.getByRole('dialog', { name: 'Open protected PDF' })
  await expect(dialog).toBeVisible()
  await expect(page.locator('canvas')).toHaveCount(0)
  const input = dialog.getByLabel('Password', { exact: true })
  await expect(input).toBeFocused()
  await expect(input).toHaveAttribute('type', 'password')
  await input.fill('wrong')
  await input.press('Enter')
  await expect(dialog.getByRole('alert')).toContainText('Incorrect')
  await expect(input).toHaveValue('')
  await expect(page.locator('canvas')).toHaveCount(0)
  if (process.env.M7_SHOTS) await page.screenshot({ path: 'tmp/m7/retry.png' })
  await input.fill('Élan 水 trail')
  await dialog.getByRole('button', { name: 'Open PDF' }).click()
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
  await expect(page.getByText(/Read only/)).toBeVisible()
  await expect(button(page, 'Save a copy')).toHaveCount(0)
  await expect(button(page, 'Print')).toBeVisible()
  await expect(page.locator('.mat .textLayer')).toBeVisible()
  await expect(page.locator('#pdfPassword')).toHaveCount(0)
  await page.keyboard.press('Control+s')
  expect(await page.evaluate(() => (window as any).calls)).not.toContain('save_copy')
  expect(await page.evaluate(() => (window as any).calls)).not.toContain('read_range')
  if (process.env.M7_SHOTS) await page.screenshot({ path: 'tmp/m7/locked.png' })
  await button(page, 'Lock now').click()
  await expect(input).toHaveValue('')
  await expect(page.locator('canvas')).toHaveCount(0)
  await button(page, 'Cancel').click()
  await expect(page.getByText('Open PDF')).toBeVisible()
  expect(await page.evaluate(() => (window as any).calls)).toContain('forget_challenge')
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(
    'Élan',
  )
})
test('protect confirms, validates, keeps page edits and uses the protected save command', async ({
  page,
}) => {
  await start(page, 'plain')
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
  await use(page, 'Rotate pages')
  await button(page, 'Rotate right').click()
  await use(page, 'Protect')
  const dialog = page.getByRole('dialog', { name: 'Protect a copy' })
  const input = dialog.getByLabel('New password')
  const again = dialog.getByLabel('Confirm password')
  await expect(input).toBeFocused()
  if (process.env.M7_SHOTS) await page.screenshot({ path: 'tmp/m7/protect.png' })
  await input.fill('    ')
  await button(page, 'Save protected copy').click()
  await expect(dialog.getByRole('alert')).toContainText('spaces')
  await input.fill('é'.repeat(64))
  await button(page, 'Save protected copy').click()
  await expect(dialog.getByRole('alert')).toContainText('127')
  await input.fill('Élan 水 trail')
  await button(page, 'Show password').click()
  await expect(input).toHaveAttribute('type', 'text')
  await button(page, 'Hide password').click()
  await again.fill('different')
  await button(page, 'Save protected copy').click()
  await expect(dialog.getByRole('alert')).toContainText('match')
  await page.setViewportSize({ width: 760, height: 560 })
  await expect(button(page, 'Save protected copy')).toBeInViewport()
  expect(await page.evaluate(() => (window as any).calls)).not.toContain('protect_copy')
  await again.fill('Élan 水 trail')
  await again.press('Enter')
  await expect(page.getByRole('alert')).toContainText('Protected copy saved')
  expect(await page.evaluate(() => (window as any).protectValid)).toBeTruthy()
  expect(await page.evaluate(() => (window as any).calls)).not.toContain('save_copy')
  await expect(page.getByText('Alpine Journal.pdf')).toBeVisible()
  await expect(page.locator('.mat canvas')).toHaveCSS('transform', 'matrix(0, 1, -1, 0, 0, 0)')
  await expect(page.locator('#pdfPassword')).toHaveCount(0)
})
test('a canceled password prompt leaves the current document open', async ({ page }) => {
  await start(page, 'plain')
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
  await page.keyboard.press('Control+o')
  await page.getByLabel('Password', { exact: true }).fill('not submitted')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByText('Alpine Journal.pdf')).toBeVisible()
  expect(await page.evaluate(() => (window as any).calls)).not.toContain('unlock_pdf')
})
test('permission-only documents have no password prompt, copy layer, print or editing paths', async ({
  page,
}) => {
  await start(page, 'restricted')
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
  await expect(page.getByText(/Copying disabled/)).toBeVisible()
  await expect(page.locator('.textLayer')).toHaveCount(0)
  for (const name of ['Lock now', 'Protect', 'Save a copy', 'Organize', 'OCR', 'Print'])
    await expect(button(page, name)).toHaveCount(0)
  await page.keyboard.press('Control+p')
  await page.keyboard.press('Control+s')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).calls)).not.toContain('print_reader')
})
