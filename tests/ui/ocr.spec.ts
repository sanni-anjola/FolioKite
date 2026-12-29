import { expect, test, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { PDFDocument } from 'pdf-lib'
import { use } from './controls'

async function open(page: Page, pause = false) {
  const pdf = Array.from(readFileSync('apps/desktop/public/alpine.pdf'))
  const blank = await PDFDocument.create()
  blank.addPage([72, 144]).drawRectangle({ x: 15, y: 25, width: 20, height: 30 })
  const image = Array.from(await blank.save())
  await page.addInitScript(
    ({ pdf, image, pause }) => {
      const host = window as any
      host.isTauri = true
      host.calls = []
      host.feeds = []
      host.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (cmd: string, args: any) => {
          switch (cmd) {
            case 'plugin:event|listen':
              return 1
            case 'open_pdf':
              return [{ id: 1, pages: 320, name: 'Records.pdf', bytes: 1053118374 }]
            case 'page':
              return Uint8Array.from(pdf).buffer
            case 'ocr_begin':
              host.calls = []
              return
            case 'ocr_page':
              host.calls.push(args.number)
              if (pause)
                await new Promise((resolve) => {
                  host.resume = resolve
                })
              return Uint8Array.from(args.number === 2 ? pdf : args.number === 3 ? image : [])
                .buffer
            case 'ocr_feed':
              host.feeds.push([args[0], args.length])
              return
            case 'ocr_finish': {
              const allText = host.calls.length === 1 && host.calls[0] === 2
              return {
                output: allText ? null : { id: 5, bytes: 1054118374 },
                summary: {
                  added: allText ? 0 : 2,
                  words: allText ? 0 : 168,
                  existing: [2],
                  empty: [],
                  uncertain: allText ? [] : (host.uncertain ?? [3, 1]),
                  unclear: allText ? 0 : (host.unclear ?? 1),
                },
              }
            }
            case 'ocr_words':
              return [
                {
                  text: 'Archive',
                  line: 1,
                  confidence: 67,
                  x: 0.13,
                  y: 0.2,
                  width: 0.15,
                  height: 0.04,
                },
              ]
            case 'cancel_job':
              pause = false
              host.resume()
              return
            case 'ocr_abort':
              host.aborted = true
              return
            case 'save_copy':
              host.saved = args.resultId
              return { name: 'Records-searchable.pdf', bytes: 1054118374 }
            case 'set_dirty':
            case 'keep_result':
            case 'discard_result':
              return
            default:
              throw Error(cmd)
          }
        },
      }
    },
    { pdf, image, pause },
  )
  await page.goto('/')
  await page.getByText('Open PDF').click()
  await use(page, 'OCR')
}
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
test('OCR sorts and deduplicates ranges, skips text, renders only fallback pages and reviews before saving', async ({
  page,
}) => {
  await open(page)
  const panel = page.locator('.ocrPanel')
  await panel.getByText('Range').click()
  const range = page.getByLabel('OCR page range')
  await range.fill('321')
  await expect(button(page, 'Run OCR')).toBeDisabled()
  await range.fill('3, 2-1, 3')
  await button(page, 'Run OCR').click()
  await expect(button(page, 'Archive')).toBeVisible()
  expect(await page.evaluate(() => (window as any).calls)).toEqual([1, 2, 3])
  const feeds = await page.evaluate(() => (window as any).feeds)
  expect(feeds[0]).toEqual([0, 1])
  expect(feeds[1][0]).toBe(137)
  await button(page, 'Archive').click()
  await expect(page.locator('.ocrMark')).toBeVisible()
  await button(page, 'Before').click()
  await expect(page.locator('.ocrMark')).toHaveCount(0)
  await button(page, 'After').click()
  await button(page, 'Next page').click()
  await expect(panel.getByText(/Existing text preserved/)).toBeVisible()
  await expect(panel.getByText('1 page hard to read.')).toBeVisible()
  await expect(panel.getByText('2 pages with less certain words, marked in gold.')).toBeVisible()
  await button(page, 'Next page to check').click()
  await expect(page.getByLabel('Page number')).toHaveValue('3')
  await panel.getByRole('button', { name: 'Save a copy' }).click()
  await expect(page.getByText(/Saved Records-searchable/)).toBeVisible()
  expect(await page.evaluate(() => (window as any).saved)).toBe(5)
})
test('OCR permits navigation while running and releases the job on cancel', async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 560 })
  await open(page, true)
  await expect(button(page, 'Next page')).toBeInViewport({ ratio: 1 })
  if (process.env.M4_SCREENSHOTS) await page.screenshot({ path: 'tmp/m4/compact.png' })
  await button(page, 'Run OCR').click()
  await expect(page.getByText('Reading page 1')).toBeVisible()
  await button(page, 'Next page').click()
  await button(page, 'Zoom in').click()
  await expect(page.getByLabel('Page number')).toHaveValue('2')
  await expect(button(page, 'Close document')).toBeDisabled()
  // Home stays within reach, and opening another file says what it waits for.
  await button(page, 'Home').click()
  await page.getByText('Open PDF').click()
  await expect(page.getByRole('alert')).toContainText('Wait for the current task')
  await page
    .getByRole('navigation', { name: 'Open files' })
    .getByRole('button', { name: 'Records.pdf', exact: true })
    .click()
  await expect(page.getByLabel('Page number')).toHaveValue('2')
  await button(page, 'Cancel OCR').click()
  await expect(button(page, 'Run OCR')).toBeEnabled()
  expect(await page.evaluate(() => (window as any).aborted)).toBeTruthy()
  await page.locator('.ocrPanel').getByText('This page').click()
  await button(page, 'Run OCR').click()
  await expect(page.getByText('Already searchable')).toBeVisible()
  await expect(button(page, 'Next tool')).toHaveCount(0)
})
test('OCR review visits the least certain pages first and always reaches marked words', async ({
  page,
}) => {
  await open(page)
  await page.evaluate(() => Object.assign(window, { uncertain: [9, 4, 7], unclear: 0 }))
  await button(page, 'Run OCR').click()
  await expect(page.getByText('3 pages with less certain words, marked in gold.')).toBeVisible()
  await expect(page.getByText(/hard to read/)).toHaveCount(0)
  for (const n of ['9', '4', '7', '9']) {
    await button(page, 'Next page to check').click()
    await expect(page.getByLabel('Page number')).toHaveValue(n)
  }
})
