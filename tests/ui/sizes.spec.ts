import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'

test.beforeEach(async ({ page }) => {
  const data = Array.from(readFileSync('apps/desktop/public/alpine.pdf'))
  await page.addInitScript((bytes) => {
    const host = window as any
    host.isTauri = true
    host.calls = []
    let id = 1
    host.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      invoke: async (cmd: string, args: any) => {
        host.calls.push([cmd, args])
        switch (cmd) {
          case 'plugin:event|listen':
            return 1
          case 'open_pdf':
            return { id: 1, name: 'Receiving log.pdf', pages: 320, bytes: 1053118374 }
          case 'page':
            return Uint8Array.from(bytes).buffer
          case 'set_dirty':
          case 'discard_result':
            return
          case 'analyze_pdf':
            return {
              images: 320,
              eligible: 320,
              recommended: 'balanced',
              estimates: [
                { profile: 'detail', bytes: 446884829 },
                { profile: 'balanced', bytes: 122547829 },
                { profile: 'compact', bytes: 30626670 },
              ],
            }
          case 'prepare_pdf':
            return {
              id: ++id,
              bytes: args.task.profile === 'balanced' ? 122403499 : 30600000,
              profile: args.task.kind === 'resize' ? null : (args.task.profile ?? 'compact'),
              limit: args.task.bytes ?? null,
            }
          case 'save_copy':
            return { name: 'Receiving log-copy.pdf', bytes: 30600000 }
          default:
            throw Error(cmd)
        }
      },
    }
  }, data)
  await page.goto('/')
  await page.getByText('Open PDF').click()
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
})
test('recommended profile, compare, smaller from original, save the staged result', async ({
  page,
}) => {
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('Rotate right').click()
  await button('Compress').click()
  await expect(page.getByRole('button', { name: /Balanced/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(page.getByText('≈ 122.5 MB')).toBeVisible()
  await expect(page.getByText('Size limit')).toHaveAttribute('aria-pressed', 'false')
  if (process.env.M2_SCREENSHOTS) await page.screenshot({ path: 'tmp/m2/choices.png' })
  await button('Compress PDF').click()
  await expect(page.getByText('122.4 MB')).toBeVisible()
  const main = page.locator('.mat canvas')
  await expect(main).toHaveCSS('opacity', '1')
  await expect(main).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)')
  await button('Original').click()
  await expect(main).toHaveCSS('transform', 'matrix(0, 1, -1, 0, 0, 0)')
  await button('Result').click()
  await button('Make smaller').click()
  await expect(button('Make smaller')).toHaveCount(0)
  await button('Save result').click()
  await expect(page.getByText('Copy saved')).toBeVisible()
  const calls = await page.evaluate(() => (window as any).calls)
  expect(
    calls
      .filter(([cmd]: any) => cmd === 'prepare_pdf')
      .map(([, args]: any) => [args.id, args.task.profile, args.smallerThan]),
  ).toEqual([
    [1, 'balanced', undefined],
    [1, 'compact', 2],
  ])
  expect(calls.find(([cmd]: any) => cmd === 'save_copy')[1].resultId).toBe(3)
})
test('size limit, missed target and custom paper in a compact window', async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 560 })
  await page.getByLabel('Use dark mode').click()
  await page.getByText('Compress', { exact: true }).click()
  expect(await page.locator('.toolbar').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  )
  await page.getByText('Size limit').click()
  const input = page.getByLabel('Maximum file size')
  await input.fill('1100')
  await expect(page.getByText('Your original already fits this limit.')).toBeVisible()
  await input.fill('0.5')
  await page.getByLabel('Size unit').selectOption({ label: 'KB' })
  await page.getByRole('button', { name: 'Compress PDF' }).click()
  await expect(page.getByText(/Couldn’t reach 0.5 KB/)).toBeVisible()
  await page.getByText('Change settings').click()
  await page.getByRole('button', { name: 'Resize', exact: true }).click()
  await page.getByRole('button', { name: 'Custom' }).click()
  await page.getByLabel('Width (mm)').fill('160')
  await page.getByLabel('Height (mm)').fill('208')
  await page.getByRole('button', { name: 'Resize pages' }).click()
  await expect(page.getByText('Custom · 160 × 208 mm')).toBeVisible()
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
  if (process.env.M2_SCREENSHOTS) await page.screenshot({ path: 'tmp/m2/compact.png' })
})
// The desktop dialog plugin replaces confirm with a function returning a promise.
test('Cancel keeps an unsaved result and OK discards it', async ({ page }) => {
  await page.evaluate(() => {
    const host = window as any
    host.asked = 0
    host.confirm = () => new Promise((done) => (host.asked++, (host.answer = done)))
  })
  const answer = (value: boolean) => page.evaluate((v) => (window as any).answer(v), value)
  const discarded = () =>
    page.evaluate(
      () => (window as any).calls.filter(([cmd]: any) => cmd === 'discard_result').length,
    )
  await page.getByRole('button', { name: 'Compress', exact: true }).click()
  await page.getByRole('button', { name: 'Compress PDF', exact: true }).click()
  await expect(page.getByText('Ready to save')).toBeVisible()
  const close = page.getByRole('button', { name: 'Close size tools' })
  await close.click()
  await close.click()
  expect(await page.evaluate(() => (window as any).asked)).toBe(1)
  await answer(false)
  await close.click()
  await expect.poll(() => page.evaluate(() => (window as any).asked)).toBe(2)
  await expect(page.getByText('Ready to save')).toBeVisible()
  expect(await discarded()).toBe(0)
  await answer(true)
  await expect(page.getByText('Ready to save')).toHaveCount(0)
  expect(await discarded()).toBe(1)
})
