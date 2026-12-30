import { test, expect, type Page } from '@playwright/test'
import { PDFDocument, PDFName, PDFString } from 'pdf-lib'
import { readFileSync } from 'node:fs'
import { look, use } from './controls'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
async function documentFile(form = false) {
  const doc = await PDFDocument.create()
  const first = doc.addPage([612, 792])
  const last = doc.addPage([820, 500])
  first.drawText('First chapter', { x: 40, y: 640 })
  first.drawText('Jump to page two', { x: 40, y: 595 })
  last.drawText('Finish the chapter', { x: 40, y: 320 })
  if (form) doc.getForm().createTextField('firstName').addToPage(first, { x: 40, y: 150 })
  const link = doc.context.obj({
    Type: 'Annot',
    Subtype: 'Link',
    Rect: [40, 590, 225, 620],
    Dest: [last.ref, 'Fit'],
  })
  first.node.addAnnot(doc.context.register(link))
  const tree = doc.context.obj({ Type: 'Outlines' })
  const parent = doc.context.register(tree)
  const entry = doc.context.register(
    doc.context.obj({
      Title: PDFString.of('Final chapter'),
      Parent: parent,
      Dest: [last.ref, 'Fit'],
    }),
  )
  tree.set(PDFName.of('First'), entry)
  tree.set(PDFName.of('Last'), entry)
  doc.catalog.set(PDFName.of('Outlines'), parent)
  return Buffer.from(await doc.save())
}
async function pick(page: Page, buffer: Buffer) {
  await page.goto('/')
  const pick = page.waitForEvent('filechooser')
  await page.getByText('Open PDF').click()
  await (await pick).setFiles({ name: 'Field guide.pdf', mimeType: 'application/pdf', buffer })
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
}
test('read, select, search across pages, follow a link, navigate back and open the outline', async ({
  page,
}) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await pick(page, await documentFile())
  const number = page.getByLabel('Page number')
  const line = page.locator('.mat .textLayer span').filter({ hasText: 'First chapter' })
  await expect(line).toBeVisible()
  expect(
    await line.evaluate((el) => {
      const s = window.getSelection()!
      s.selectAllChildren(el)
      return s.toString()
    }),
  ).toBe('First chapter')
  await button(page, 'Go to linked page').click()
  await expect(number).toHaveValue('2')
  await button(page, 'Back to previous location').click()
  await expect(number).toHaveValue('1')
  await page.keyboard.press('Control+f')
  await page.getByLabel('Find in document').fill('chapter')
  await expect(page.getByRole('status')).toContainText('1 of 2')
  await expect(page.locator('mark.currentHit')).toHaveText('chapter')
  await button(page, 'Next match').click()
  await expect(number).toHaveValue('2')
  await expect(page.locator('mark.currentHit')).toHaveText('chapter')
  await page.keyboard.press('Escape')
  await expect(number).toHaveValue('2')
  await page.keyboard.press('Home')
  await button(page, 'Contents').click()
  await page.getByRole('button', { name: /Final chapter/ }).click()
  await expect(number).toHaveValue('2')
  await look(page, 'Fit width', 'Page by page')
  await expect(page.locator('.pageSlot')).toHaveCount(1)
  await look(page, 'Continuous')
  await expect(number).toHaveValue('2')
  expect(errors).toEqual([])
})

test('find joins split words and starts from the current page', async ({ page }) => {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont('Helvetica')
  const bold = await doc.embedFont('Helvetica-Bold')
  for (let n = 1; n <= 4; n++) {
    const sheet = doc.addPage([612, 792])
    // One visible word, stored as two pieces of text.
    sheet.drawText('W', { x: 40, y: 640, size: 24, font: bold })
    sheet.drawText('elcome', { x: 40 + bold.widthOfTextAtSize('W', 24), y: 640, size: 24, font })
    sheet.drawText('back to part ' + n, { x: 40, y: 600, size: 24, font })
  }
  await pick(page, Buffer.from(await doc.save()))
  const number = page.getByLabel('Page number')
  await number.fill('3')
  await number.press('Enter')
  await page.keyboard.press('Control+f')
  await page.getByLabel('Find in document').fill('welcome back')
  await expect(page.getByRole('status')).toContainText('3 of 4')
  await expect(number).toHaveValue('3')
  await expect(page.locator('mark.currentHit').first()).toHaveText('W')
  await expect(page.locator('.mat mark.currentHit')).toHaveCount(3)
  await button(page, 'Next match').click()
  await expect(page.getByRole('status')).toContainText('4 of 4')
  await button(page, 'Next match').click()
  await expect(page.getByRole('status')).toContainText('1 of 4')
  await expect(number).toHaveValue('1')
})

test('bookmarks and links land on their place in the page', async ({ page }) => {
  const doc = await PDFDocument.create()
  const first = doc.addPage([612, 792])
  const last = doc.addPage([612, 792])
  doc.addPage([612, 792])
  last.drawText('Target heading', { x: 40, y: 200, size: 20 })
  const dest = [last.ref, 'XYZ', 0, 220, null]
  first.node.addAnnot(
    doc.context.register(
      doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [40, 700, 225, 740], Dest: dest }),
    ),
  )
  const tree = doc.context.obj({ Type: 'Outlines' })
  const parent = doc.context.register(tree)
  const entry = doc.context.register(
    doc.context.obj({ Title: PDFString.of('Target'), Parent: parent, Dest: dest }),
  )
  tree.set(PDFName.of('First'), entry)
  tree.set(PDFName.of('Last'), entry)
  doc.catalog.set(PDFName.of('Outlines'), parent)
  await pick(page, Buffer.from(await doc.save()))
  await look(page, 'Fit width')
  const heading = page.locator('.textLayer span').filter({ hasText: 'Target heading' })
  const fromTop = async () => {
    const stage = (await page.locator('.stage').boundingBox())!
    return (await heading.boundingBox())!.y - stage.y
  }
  const landed = async () => {
    await expect(heading).toBeInViewport()
    await expect.poll(fromTop).toBeGreaterThan(0)
    await expect.poll(fromTop).toBeLessThan(90)
  }
  await button(page, 'Go to linked page').click()
  await landed()
  await button(page, 'Back to previous location').click()
  await expect(page.getByLabel('Page number')).toHaveValue('1')
  await button(page, 'Contents').click()
  await page.getByRole('button', { name: /Target/ }).click()
  await landed()
})

test('forms stay read only while view rotation and continuous scroll work', async ({ page }) => {
  await pick(page, await documentFile(true))
  await expect(page.getByText(/Read only/)).toBeVisible()
  await expect(button(page, 'Save a copy')).toHaveCount(0)
  await look(page, 'Rotate view')
  await expect(page.locator('.mat canvas')).toHaveCSS('transform', 'matrix(0, 1, -1, 0, 0, 0)')
  await page.locator('.stage').evaluate((el) => {
    el.scrollTop = el.clientHeight * 0.75
  })
  await expect(page.getByLabel('Page number')).toHaveValue('2')
  await expect(page.locator('.pageSlot')).toHaveCount(2)
  await page.keyboard.press('Control+s')
  await button(page, 'Close document').click()
  await expect(page.getByText('Open PDF')).toBeVisible()
})

test('print selection prepares only the requested pages and hides the reader chrome', async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.print = () => {
      document.body.dataset.printed = 'yes'
    }
  })
  await pick(page, await documentFile())
  await button(page, 'Print').click()
  await page.getByRole('combobox', { name: 'Pages', exact: true }).selectOption('Range')
  await page.getByLabel('Print range').fill('2')
  await button(page, 'Continue to print').click()
  await expect(page.locator('body')).toHaveAttribute('data-printed', 'yes')
  await page.emulateMedia({ media: 'print' })
  await expect(page.locator('.printSheets canvas')).toBeVisible()
  await expect(page.locator('.readerHeader')).toBeHidden()
  await expect(page.locator('.printSheets canvas')).toHaveCount(1)
  const pdf = await PDFDocument.load(
    await page.pdf({
      preferCSSPageSize: true,
      printBackground: true,
      ...(process.env.M6_SHOTS ? { path: 'tmp/m6/print.pdf' } : {}),
    }),
  )
  expect(pdf.getPageCount()).toBe(1)
  await page.emulateMedia({ media: null })
  await button(page, 'Close print').click()
  await expect(page.locator('.printSheets')).toHaveCount(0)
  await button(page, 'Print').click()
  await page.getByLabel('Paper orientation').selectOption('landscape')
  await button(page, 'Continue to print').click()
  await expect(page.locator('.printSheets canvas')).toHaveCount(2)
  const both = await PDFDocument.load(
    await page.pdf({
      preferCSSPageSize: true,
      printBackground: true,
      ...(process.env.M6_SHOTS ? { path: 'tmp/m6/both.pdf' } : {}),
    }),
  )
  expect(both.getPageCount()).toBe(2)
  expect(both.getPage(0).getWidth()).toBeGreaterThan(both.getPage(0).getHeight())
})

test('files from the system open one after the other in their own tabs, with bounded reads', async ({
  page,
}) => {
  const bytes = Array.from(readFileSync('apps/desktop/public/alpine.pdf'))
  await page.addInitScript((data) => {
    const host = window as any
    host.isTauri = true
    host.reads = []
    let count = 2
    host.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      invoke: async (cmd: string, args: any) => {
        if (cmd === 'plugin:event|listen') return 1
        if (cmd === 'pending_pdfs') return count
        if (cmd === 'save_copy') {
          host.saves = (host.saves ?? 0) + 1
          return host.saves === 1 ? null : { name: 'Copy.pdf', bytes: data.length }
        }
        if (cmd === 'open_pdf' && args.source === 'system') {
          count--
          return [
            {
              id: 2 - count,
              name: 'Issue ' + (2 - count) + '.pdf',
              reader: true,
              pages: 6,
              bytes: data.length,
            },
          ]
        }
        if (cmd === 'read_range') {
          host.reads.push([args.id, args.offset, args.length])
          return Uint8Array.from(data.slice(args.offset, args.offset + args.length)).buffer
        }
        if (cmd === 'set_dirty' || cmd === 'close_pdf') return
        throw new Error(cmd)
      },
    }
  }, bytes)
  await page.goto('/')
  const tab = (name: string) =>
    page.getByRole('navigation', { name: 'Open files' }).getByRole('button', { name, exact: true })
  await expect(tab('Issue 2.pdf')).toHaveAttribute('aria-current', 'page')
  await tab('Issue 1.pdf').click()
  await expect(page.locator('.mat canvas')).toHaveCount(1)
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
  await expect(page.locator('.thumb canvas').last()).toHaveCSS('opacity', '1')
  if (process.env.M6_SHOTS) await page.screenshot({ path: 'tmp/m6/reading.png' })
  await use(page, 'Rotate pages')
  await button(page, 'Rotate left').click()
  const confirm = page.getByRole('dialog', { name: 'Unsaved changes' })
  await button(page, 'Close Issue 1.pdf').click()
  await confirm.getByText('Cancel').click()
  await expect(page.locator('.mat canvas')).toHaveCSS('transform', 'matrix(0, -1, 1, 0, 0, 0)')
  // Choosing no destination keeps the file and its changes.
  await button(page, 'Close Issue 1.pdf').click()
  await confirm.getByRole('button', { name: 'Save a copy' }).click()
  await expect(page.locator('.mat canvas')).toHaveCSS('transform', 'matrix(0, -1, 1, 0, 0, 0)')
  await button(page, 'Close Issue 1.pdf').click()
  await confirm.getByRole('button', { name: 'Save a copy' }).click()
  await expect(page.getByRole('navigation', { name: 'Open files' })).toHaveCount(0)
  await expect(page.getByText('Issue 2.pdf')).toBeVisible()
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
  const reads: number[][] = await page.evaluate(() => (window as any).reads)
  expect(reads.length).toBeGreaterThan(1)
  expect(
    reads.every(
      ([, offset, length]) => length > 0 && length <= 1048576 && offset + length <= bytes.length,
    ),
  ).toBeTruthy()
  if (process.env.M6_SHOTS) {
    await page.screenshot({ path: 'tmp/m6/normal.png' })
    await button(page, 'Use dark mode').click()
    await page.setViewportSize({ width: 760, height: 560 })
    await button(page, 'Find').click()
    await page.getByLabel('Find in document').fill('Alpine')
    await expect(page.locator('.currentHit')).toBeVisible()
    await page.screenshot({ path: 'tmp/m6/compact.png' })
  }
})

test('a failed source read releases the renderer for the next document', async ({ page }) => {
  const bytes = Array.from(readFileSync('apps/desktop/public/alpine.pdf'))
  await page.addInitScript((data) => {
    const host = window as any
    host.isTauri = true
    let id = 0
    host.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      invoke: async (cmd: string, args: any) => {
        if (cmd === 'plugin:event|listen') return 1
        if (cmd === 'pending_pdfs') return 0
        if (cmd === 'open_pdf')
          return [{ id: ++id, name: 'Alpine.pdf', reader: true, pages: 6, bytes: data.length }]
        if (cmd === 'read_range') {
          if (args.id === 1) throw Error('File changed')
          return Uint8Array.from(data.slice(args.offset, args.offset + args.length)).buffer
        }
        if (cmd === 'close_pdf' || cmd === 'set_dirty') return
        throw new Error(cmd)
      },
    }
  }, bytes)
  await page.goto('/')
  await page.getByText('Open PDF').click()
  await expect(page.locator('.mat .previewError')).toContainText('Reopen')
  await button(page, 'Close document').click()
  await page.getByText('Open PDF').click()
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
})

test('range transport reads just the visible scans in the 50 MB fixture', async ({ page }) => {
  test.skip(process.env.FOLIOKITE_LARGE !== '1', 'Opt in with generated M0 fixtures.')
  const source = readFileSync('tmp/pdfs/m0/jpeg.pdf')
  const lengths: number[] = []
  await page.setViewportSize({ width: 860, height: 700 })
  await page.route('**/fixture-range/*/*', async (route) => {
    const [start, length] = route.request().url().split('/').slice(-2).map(Number)
    lengths.push(length)
    await route.fulfill({
      contentType: 'application/octet-stream',
      body: source.subarray(start, start + length),
    })
  })
  await page.addInitScript((size) => {
    const host = window as any
    host.isTauri = true
    host.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      invoke: async (cmd: string, args: any) => {
        if (cmd === 'plugin:event|listen') return 1
        if (cmd === 'pending_pdfs') return 0
        if (cmd === 'open_pdf')
          return [{ id: 1, reader: true, name: 'Scans.pdf', bytes: size, pages: 16 }]
        if (cmd === 'read_range')
          return (await fetch('/fixture-range/' + args.offset + '/' + args.length)).arrayBuffer()
        if (cmd === 'set_dirty') return
        throw Error(cmd)
      },
    }
  }, source.length)
  await page.goto('/')
  await page.getByText('Open PDF').click()
  const transferred = () => lengths.reduce((sum, n) => sum + n, 0)
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
  const firstPageBytes = transferred()
  await page.keyboard.press('End')
  await expect(page.locator('.mat canvas[aria-label="Preview of page 16"]')).toHaveCSS(
    'opacity',
    '1',
  )
  expect(Math.max(...lengths)).toBeLessThanOrEqual(1048576)
  expect(transferred()).toBeLessThan(source.length / 2)
  console.log({ firstPageBytes, firstAndLastBytes: transferred(), transfers: lengths.length })
})
