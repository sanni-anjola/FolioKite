import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { look, saveChanges, use } from './controls'

test('sample, rotation scope, undo, reset, navigation and save', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto('/')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.getByText('Try a sample PDF').click()
  const main = page.locator('.mat canvas')
  await expect(main).toHaveCSS('opacity', '1')
  await use(page, 'Rotate pages')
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
  await button('Rotate right').click()
  // R turns the view alone, so four of them change nothing in the copy.
  for (let i = 0; i < 4; i++) await page.keyboard.press('r')
  await look(page, 'Actual size')
  await button('Zoom in').click()
  await expect(page.locator('.percent')).toHaveText('110%')
  await look(page, 'Fit page')
  const download = page.waitForEvent('download')
  await saveChanges(page, 1)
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
  expect(
    await page.locator('.readerHeader').evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).toBe(true)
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
  await page.getByRole('button', { name: 'Page thumbnails', exact: true }).click()
  await expect(page.locator('canvas')).toHaveCount(1)
  await page.getByRole('button', { name: 'Find', exact: true }).click()
  await expect(page.getByLabel('Find in document')).toBeFocused()
  await expect(page.locator('.mat canvas[aria-label="Preview of page 10000"]')).toBeInViewport()
  await page.getByLabel('Find in document').fill('glaciers')
  await expect(page.getByRole('status')).toContainText('/ 10000')
  await page.getByLabel('Close search').click()
  await expect(page.getByRole('search')).toHaveCount(0)
  await expect(input).toHaveValue('10000')
  await look(page, 'Fit width')
  const closer = page.getByLabel('Zoom in')
  while (await closer.isEnabled()) await closer.click()
  await expect(page.locator('.percent')).toHaveText('400%')
  await page.keyboard.press('Home')
  await expect(input).toHaveValue('1')
  await page.keyboard.press('End')
  await expect(page.locator('.mat canvas[aria-label="Preview of page 10000"]')).toHaveCSS(
    'opacity',
    '1',
  )
  expect(await page.locator('.stage').evaluate((el) => el.scrollHeight)).toBeLessThan(16000000)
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
        if (cmd === 'open_pdf')
          return { id: 123, reader: true, name: 'large.pdf', pages: 320, bytes: size }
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
  console.log({ firstMs: first - start, jumpMs: Date.now() - first, requested: requested.slice() })
  const cdp = await page.context().newCDPSession(page)
  const heap = async () => {
    await cdp.send('HeapProfiler.collectGarbage')
    const { usedSize, backingStorageSize } = await cdp.send('Runtime.getHeapUsage')
    return Math.round((usedSize + backingStorageSize) / 1024)
  }
  await page.getByRole('button', { name: 'Page thumbnails', exact: true }).click()
  const samples = [await heap()]
  for (const n of [180, 15, 295, 65, 161]) {
    await input.fill(String(n))
    await input.press('Enter')
    await expect(page.locator('.mat canvas[aria-label="Preview of page ' + n + '"]')).toHaveCSS(
      'opacity',
      '1',
    )
    // Only pages people can see are drawn. The next one may show below this one.
    const slots = page.locator('.pageSlot').filter({ has: page.locator('canvas') })
    expect(await slots.count()).toBeLessThanOrEqual(2)
    for (const slot of await slots.all()) await expect(slot).toBeInViewport()
    samples.push(await heap())
  }
  expect(samples.at(-1)! - samples[0]).toBeLessThan(32768)
  console.log({ mainThreadHeapKiB: samples })
})
