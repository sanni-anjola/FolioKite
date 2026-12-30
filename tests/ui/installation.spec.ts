import { test, expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { PDFDocument } from 'pdf-lib'
import type { AxeResults } from 'axe-core'

async function audit(page: Page) {
  const violations = await page.evaluate(async () => {
    const result: AxeResults = await (window as any).axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
    })
    return result.violations.map((v) => [
      v.id,
      v.nodes.slice(0, 3).map((n) => [n.target, n.failureSummary]),
    ])
  })
  expect.soft(violations).toEqual([])
}

for (const scheme of ['light', 'dark'] as const) {
  test('Installation, privacy and keyboard access in ' + scheme + ' mode', async ({ page }) => {
    const pdf = await PDFDocument.load(readFileSync('apps/desktop/public/alpine.pdf'))
    const samples: number[][] = []
    for (const n of pdf.getPageIndices()) {
      const part = await PDFDocument.create()
      part.addPage((await part.copyPages(pdf, [n]))[0])
      samples.push(Array.from(await part.save()))
    }
    const external: string[] = []
    page.on('request', (req) => {
      if (/^https?:/.test(req.url()) && new URL(req.url()).hostname !== 'localhost')
        external.push(req.url())
    })
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' })
    await page.addInitScript((samples) => {
      const host = window as any
      let first = true
      host.isTauri = true
      host.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (cmd: string, args: any) => {
          if (cmd === 'check_installation') {
            const ocr = !first
            first = false
            return {
              platform: 'macos',
              arch: 'aarch64',
              version: '0.1.0',
              pdf: true,
              ocr,
              signatures: true,
              cache: true,
              privatePath: 'secret.pdf',
            }
          }
          if (cmd === 'open_pdf')
            return [{ id: 1, name: 'Alpine Journal.pdf', bytes: 12000, pages: 6 }]
          if (cmd === 'page') return Uint8Array.from(samples[args.number - 1]).buffer
          if (cmd === 'plugin:event|listen' || cmd === 'set_dirty' || cmd === 'close_pdf') return 1
          throw Error(cmd)
        },
      }
    }, samples)
    await page.goto('/')
    await page.addScriptTag({ path: 'node_modules/axe-core/axe.min.js' })
    await page.evaluate(() => document.fonts.ready)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    if (process.env.M5_GUIDE && scheme === 'light')
      await page.screenshot({ path: 'docs/images/home.png' })
    await audit(page)
    await button('Check installation').focus()
    await page.keyboard.press('Enter')
    await expect(page.getByText(/Other PDF tools/)).toBeVisible()
    await expect(page.getByRole('dialog')).toBeVisible()
    await button('Recheck').click()
    await expect(page.getByText('Ready', { exact: true })).toHaveCount(4)
    await page.getByText('View diagnostic report').click()
    await expect(page.getByLabel('Diagnostic report')).not.toHaveValue(/secret.pdf/)
    await audit(page)
    await page.keyboard.press('Escape')
    await expect(button('Check installation')).toBeFocused()
    await page.getByText('Try a sample PDF').click()
    await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
    await expect(page.locator('.thumb canvas').last()).toHaveCSS('opacity', '1')
    if (process.env.M5_GUIDE && scheme === 'light') {
      await button('Got it').click()
      await button('Tools').click()
      await page.screenshot({ path: 'docs/images/editor.png' })
      await button('Tools').click()
    }
    await audit(page)
    await page.locator('.percent').click()
    await button('Two pages').click()
    await audit(page)
    await button('Tools').click()
    await audit(page)
    await button('OCR').click()
    await audit(page)
    await button('Close OCR').click()
    await button('Contents').click()
    await button('Find').click()
    await audit(page)
    await button('Close search').click()
    for (const mode of ['Comment', 'Fill & Sign']) {
      const tab = button(mode)
      if (!(await tab.count())) continue
      await tab.click()
      await expect(tab).toHaveAttribute('aria-pressed', 'true')
      await audit(page)
    }
    await button('Pages').click()
    await expect(page.locator('.pageGrid canvas').last()).toHaveCSS('opacity', '1')
    await audit(page)
    expect(external).toEqual([])
  })
}
