import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'

test('sample, rotation scope, undo, reset, navigation and save', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto('/')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.getByText('Try a sample PDF').click()
  const main = page.locator('.mat canvas')
  await expect(main).toHaveCSS('opacity', '1')
  await button('Rotate right').click()
  await expect(main).toHaveCSS('transform', 'matrix(0, 1, -1, 0, 0, 0)')
  await button('Page 2').click()
  await expect(main).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)')
  await button('All pages').click()
  await button('Rotate left').click()
  await expect(main).toHaveCSS('transform', 'matrix(0, -1, 1, 0, 0, 0)')
  await button('Undo').click()
  await button('Reset').click()
  await expect(button('Reset')).toBeDisabled()
  await button('This page').click()
  await page.keyboard.press('r')
  await button('Zoom in').click()
  await expect(page.getByText('125%')).toBeVisible()
  await button('Fit page').click()
  const download = page.waitForEvent('download')
  await button('Save a copy').click()
  const copy = await download
  expect(copy.suggestedFilename()).toBe('Alpine Journal-copy.pdf')
  await expect(page.getByRole('alert')).toContainText('Saved')
  await button('Close document').click()
  const pick = page.waitForEvent('filechooser')
  await page.getByText('Open PDF').click()
  await (
    await pick
  ).setFiles({
    name: copy.suggestedFilename(),
    mimeType: 'application/pdf',
    buffer: readFileSync(await copy.path()),
  })
  await button('Page 2').click()
  await expect(main).toHaveCSS('opacity', '1')
  const box = await main.boundingBox()
  expect(box!.width).toBeGreaterThan(box!.height)
  expect(errors).toEqual([])
})

test('shortcuts, theme, invalid file and compact window', async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 560 })
  await page.goto('/')
  await page.getByLabel('Keyboard shortcuts').click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByLabel('Use dark mode').click()
  await expect(page.getByLabel('Use light mode')).toBeVisible()
  const pick = page.waitForEvent('filechooser')
  await page.getByText('Open PDF').click()
  await (
    await pick
  ).setFiles({ name: 'invalid.pdf', mimeType: 'application/pdf', buffer: Buffer.from('bad') })
  await expect(page.getByRole('alert')).toContainText('readable PDF')
  await page.getByText('Try a sample PDF').click()
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
  await expect(page.getByText('Save a copy')).toBeInViewport()
  expect(await page.locator('.toolbar').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  )
})

test('virtual thumbnails stay bounded when jumping across 10,000 pages', async ({ page }) => {
  // Simulate the Tauri client with a single real rendered preview and large metadata.
  const data = Array.from(readFileSync('apps/desktop/public/alpine.pdf'))
  await page.addInitScript((bytes) => {
    const host = window as any
    host.isTauri = true
    host.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      invoke: async (cmd: string, args: any) => {
        if (cmd === 'set_dirty') return
        if (cmd === 'open_pdf')
          return { id: 123, name: 'Long.pdf', pages: 10000, bytes: 5_000_000_000 }
        if (cmd === 'page') return Uint8Array.from(bytes).buffer
        if (cmd === 'plugin:event|listen') return 1
        throw new Error('Unexpected ' + cmd)
      },
    }
  }, data)
  await page.goto('/')
  await page.getByText('Open PDF').click()
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
  const input = page.getByLabel('Page number')
  await input.fill('9999')
  await input.press('Enter')
  await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('button', { name: 'Page 10000' })).toBeInViewport()
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
  expect(await page.locator('canvas').count()).toBeLessThan(9)
  await page.getByLabel('Toggle thumbnails').click()
  await expect(page.locator('canvas')).toHaveCount(1)
})

test('PDF.js paints first and last pages of the actual large scan', async ({ page }) => {
  test.skip(process.env.FOLIOKITE_LARGE !== '1', 'Opt in with a generated large M0 fixture.')
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const { statSync } = await import('node:fs')
  const file = 'tmp/pdfs/m0/large.pdf'
  const bytes = statSync(file).size
  const requested: number[] = []
  await page.route('**/fixture-page/*', async (route) => {
    const n = Number(route.request().url().split('/').pop())
    requested.push(n)
    const { stdout } = await promisify(execFile)(
      'qpdf',
      ['--empty', '--pages', file, String(n), '--', '-'],
      { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 },
    )
    await route.fulfill({ contentType: 'application/pdf', body: stdout })
  })
  await page.addInitScript((size) => {
    const host = window as any
    host.isTauri = true
    host.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      invoke: async (cmd: string, args: any) => {
        if (cmd === 'open_pdf') return { id: 123, name: 'large.pdf', pages: 320, bytes: size }
        if (cmd === 'page') return (await fetch('/fixture-page/' + args.number)).arrayBuffer()
        if (cmd === 'plugin:event|listen') return 1
        if (cmd === 'set_dirty') return
        throw new Error('Unexpected ' + cmd)
      },
    }
  }, bytes)
  await page.goto('/')
  const start = Date.now()
  await page.getByText('Open PDF').click()
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
  const first = Date.now()
  const input = page.getByLabel('Page number')
  await input.fill('320')
  await input.press('Enter')
  await expect(page.locator('.mat canvas[aria-label="Preview of page 320"]')).toHaveCSS(
    'opacity',
    '1',
  )
  expect(requested).toContain(320)
  expect(requested.filter((n) => n === 1)).toHaveLength(1)
  expect(requested.length).toBeLessThan(17)
  console.log({ firstMs: first - start, jumpMs: Date.now() - first, requested })
})
