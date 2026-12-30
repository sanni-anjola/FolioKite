import { test, expect, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib'
import { matches } from '../../packages/ui/src/Reading'
import { flaws, look, use } from './controls'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const calls = (page: Page, cmd: string) =>
  page.evaluate((cmd) => (window as any).calls.filter((c: any) => c[0] === cmd), cmd)
const boxes = (page: Page) => page.locator('button.blackBox')

/** Letters with a name to hide. Page 2 is turned and cropped, page 3 has no text. */
async function letters() {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.TimesRoman)
  for (let n = 1; n <= 4; n++) {
    const sheet = doc.addPage([420, 560])
    if (n === 3) {
      sheet.drawRectangle({ x: 60, y: 200, width: 300, height: 200, color: rgb(0.2, 0.4, 0.7) })
      continue
    }
    const text = (words: string, x: number, y: number) =>
      sheet.drawText(words, { x, y, size: 15, font })
    text('Letter ' + n, 60, 470)
    text('Dear Margaret Willow, we write about', 60, 420)
    text('your visit. Call Margaret Willow soon.', 60, 396)
    if (n === 2) {
      sheet.setRotation(degrees(90))
      sheet.setCropBox(30, 40, 370, 500)
    }
  }
  return Array.from(await doc.save())
}
/** Two pages, the second one turned, where lines end inside a name and a number. */
async function splitName() {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.TimesRoman)
  for (let n = 1; n <= 2; n++) {
    const sheet = doc.addPage([420, 560])
    const lines = [
      'Later on Mar-',
      'garet wrote a letter to us. Call 555-',
      '0142 or ask Margaret.',
    ]
    lines.forEach((line, i) => sheet.drawText(line, { x: 60, y: 470 - i * 24, size: 15, font }))
    if (n === 2) sheet.setRotation(degrees(90))
  }
  // Where the two halves of the name are, as parts of the page.
  const before = font.widthOfTextAtSize('Later on ', 15)
  const place = (x: number, y: number, text: string) => ({
    left: x / 420,
    right: (x + font.widthOfTextAtSize(text, 15)) / 420,
    top: (560 - y - 9) / 560,
    bottom: (560 - y) / 560,
  })
  const halves = [place(60 + before, 470, 'Mar-'), place(60, 446, 'garet')]
  return { data: Array.from(await doc.save()), halves }
}
async function start(page: Page, file?: number[], pages = 4) {
  const data = file ?? (await letters())
  await page.addInitScript(
    ({ data, pages }) => {
      const host = window as any
      let id = 1
      Object.assign(host, { isTauri: true, calls: [], fed: [] })
      host.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (cmd: string, args: any) => {
          if (cmd === 'plugin:event|listen') return 1
          // A result can be another file than the one that people opened.
          const result: number[] = host.result ?? data
          if (cmd === 'read_range') {
            const from = args.id === 1 ? data : result
            return Uint8Array.from(from.slice(args.offset, args.offset + args.length)).buffer
          }
          if (cmd === 'redact_feed') {
            host.fed.push(Array.from(args))
            return
          }
          host.calls.push([cmd, { ...args, progress: undefined }])
          switch (cmd) {
            case 'pending_pdfs':
              return 0
            case 'open_pdf':
              return [{ id: 1, name: 'Letters.pdf', reader: true, pages, bytes: data.length }]
            case 'page':
              return Uint8Array.from(host.single ?? data).buffer
            case 'redact_begin':
              return [...new Set(args.redaction.areas.map((a: any) => a.page))].sort()
            case 'redact_page':
              // Each picture comes from a file with one page.
              return Uint8Array.from(await host.extract(args.number)).buffer
            case 'redact_finish':
              if (host.refuse) throw 'FolioKite couldn’t prove that the hidden content is gone.'
              return { id: ++id, bytes: result.length, profile: null, limit: null }
            case 'pdf_comments':
              return host.notes ?? []
            case 'prepare_pdf':
              return { id: ++id, bytes: data.length, profile: null, limit: null }
            case 'apply_changes':
              return { id: ++id, bytes: data.length, profile: null, limit: null }
            case 'save_copy':
              return { name: 'Letters-copy.pdf', bytes: 40000 }
            case 'keep_result':
            case 'print_reader':
            case 'undo_changes':
            case 'set_dirty':
            case 'close_pdf':
            case 'discard_result':
            case 'redact_abort':
              return
            default:
              throw Error(cmd)
          }
        },
      }
    },
    { data, pages },
  )
  await page.exposeFunction('extract', async (n: number) => {
    const one = await PDFDocument.create()
    const [sheet] = await one.copyPages(await PDFDocument.load(Uint8Array.from(data)), [n - 1])
    one.addPage(sheet)
    return Array.from(await one.save())
  })
  await page.goto('/')
  await page.getByText('Open PDF').click()
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
  if (process.env.TOOL_FILES)
    writeFileSync(process.env.TOOL_FILES + '/letters.pdf', Uint8Array.from(data))
  return data
}

test('marks a name everywhere, redacts it and saves the checked copy', async ({ page }) => {
  await start(page)
  await use(page, 'Redact')
  const panel = page.getByRole('region', { name: 'Redact' })
  await expect(panel.getByRole('button', { name: 'Redact', exact: true })).toBeDisabled()
  await panel.getByLabel('Mark a word everywhere').fill('margaret  willow')
  await button(page, 'Mark').click()
  await expect(panel).toContainText('Marked 6 places. 1 page has no searchable text')
  await expect(panel).toContainText('on 3 pages')
  await expect(boxes(page).first()).toBeVisible()
  // The boxes cover the dark letters of the name on the page, and not the line.
  const covered = await page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('[data-page="1"] canvas')!
    const c = canvas.getContext('2d')!
    const list = [...document.querySelectorAll<HTMLElement>('[data-page="1"] button.blackBox')]
    const at = list.map((el) =>
      ['left', 'top', 'width', 'height'].map((k) => parseFloat((el.style as any)[k]) / 100),
    )
    const inside = (x: number, y: number) =>
      at.some(([l, t, w, h]) => x > l && x < l + w && y > t && y < t + h)
    // "Margaret Willow" in Times at 15 points, where pdf-lib put it.
    const dark = (x: number, y: number, w: number, h: number) => {
      const s = canvas.width / 420
      const { data, width } = c.getImageData(x * s, (560 - y) * s, w * s, h * s)
      let out = 0,
        all = 0
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] > 120) continue
        all++
        const px = x + ((i / 4) % width) / s,
          py = 560 - y + Math.floor(i / 4 / width) / s
        if (!inside(px / 420, py / 560)) out++
      }
      return { out, all }
    }
    return [dark(94, 434, 100, 20), dark(60, 434, 23, 20)]
  })
  expect(covered[0].all).toBeGreaterThan(200)
  expect(covered[0].out).toBe(0)
  expect(covered[1].out).toBe(covered[1].all)

  // One more by hand, one taken away, and one back.
  await panel.getByRole('button', { name: 'Draw a box' }).click()
  const sheet = (await page.locator('[data-page="1"] .sheet').boundingBox())!
  await page.mouse.move(sheet.x + sheet.width * 0.12, sheet.y + sheet.height * 0.13)
  await page.mouse.down()
  await page.mouse.move(sheet.x + sheet.width * 0.4, sheet.y + sheet.height * 0.18, { steps: 4 })
  await page.mouse.up()
  const first = page.locator('[data-page="1"] button.blackBox')
  await expect(first).toHaveCount(3)
  await first.last().click()
  await expect(first).toHaveCount(2)
  await page.keyboard.press('ControlOrMeta+z')
  await expect(first).toHaveCount(3)
  if (process.env.TOOL_FILES)
    await page.screenshot({ path: process.env.TOOL_FILES + '/redact.png' })

  await panel.getByRole('button', { name: 'Redact', exact: true }).click()
  await expect(panel).toContainText('What was under the black boxes is gone.')
  const [[, begin]] = (await calls(page, 'redact_begin')) as any
  expect(begin.redaction.all).toBe(false)
  expect(begin.redaction.areas.every((a: any) => a.x >= 0 && a.x + a.width <= 1)).toBe(true)
  expect((await calls(page, 'redact_page')).map((c: any) => c[1].number)).toEqual([1, 2, 4])
  const fed: number[][] = await page.evaluate(() => (window as any).fed)
  expect(fed.map((f) => f.slice(1, 4))).toEqual([1, 2, 4].map(() => [80, 78, 71]))
  if (process.env.TOOL_FILES) {
    writeFileSync(process.env.TOOL_FILES + '/areas.json', JSON.stringify(begin.redaction))
    fed.forEach((f, i) =>
      writeFileSync(process.env.TOOL_FILES + '/' + [1, 2, 4][i] + '.png', Uint8Array.from(f)),
    )
  }
  await expect(boxes(page)).toHaveCount(0)
  await panel.getByRole('button', { name: 'Save a copy' }).click()
  await expect(panel).toContainText('Copy saved')
  expect(((await calls(page, 'save_copy')) as any)[0][1].resultId).toBe(2)
})

test('a word split at the end of a line still counts', () => {
  const found = (text: string, query: string) =>
    matches(text, query).map(({ start, end }) => text.slice(start, end))
  expect(found('on Mar- garet and Margaret', 'margaret')).toEqual(['Mar- garet', 'Margaret'])
  expect(found('Mar\u00ad garet, Mar\u2010 garet, Mar\u00adgaret', 'Margaret')).toHaveLength(3)
  expect(found('Margaret Wil- low', 'margaret  willow')).toEqual(['Margaret Wil- low'])
  expect(found('Call 555- 0142 or 555-0142', '555-0142')).toEqual(['555- 0142', '555-0142'])
  expect(found('Smith- Jones', 'smith-jones')).toEqual(['Smith- Jones'])
  // Neither other words nor signs with a meaning in patterns.
  expect(found('Mar garet, Mar-garet, Mar - garet', 'margaret')).toEqual([])
  expect(found('cost (a+b)* now. costs', 'cost (a+b)*')).toEqual(['cost (a+b)*'])
  expect(found('1.5 and 125', '1.5')).toEqual(['1.5'])
})

test('marks both halves of a split name, and Find shows them', async ({ page }) => {
  const { data, halves } = await splitName()
  await start(page, data, 2)
  await use(page, 'Redact')
  const panel = page.getByRole('region', { name: 'Redact', exact: true })
  await panel.getByLabel('Mark a word everywhere').fill('margaret')
  await button(page, 'Mark').click()
  await expect(panel).toContainText('Marked 4 places.')
  await expect(panel).toContainText('6 boxes on 2 pages')
  await panel.getByLabel('Mark a word everywhere').fill('555-0142')
  await button(page, 'Mark').click()
  await expect(panel).toContainText('Marked 2 places.')
  await expect(panel).toContainText('10 boxes on 2 pages')
  await panel.getByRole('button', { name: 'Redact', exact: true }).click()
  await expect(panel).toContainText('is gone')
  const [[, begin]] = (await calls(page, 'redact_begin')) as any
  const slack = 0.002
  for (const n of [1, 2])
    for (const half of halves) {
      // The second page is turned to the right.
      const at =
        n === 1
          ? half
          : { left: 1 - half.bottom, right: 1 - half.top, top: half.left, bottom: half.right }
      const covered = begin.redaction.areas.some(
        (a: any) =>
          a.page === n &&
          a.x <= at.left + slack &&
          a.y <= at.top + slack &&
          a.x + a.width >= at.right - slack &&
          a.y + a.height >= at.bottom - slack,
      )
      expect(covered, 'page ' + n + ' ' + JSON.stringify(at)).toBe(true)
    }
  await button(page, 'Close redact').click()
  await page.keyboard.press('ControlOrMeta+f')
  await page.getByLabel('Find in document').fill('margaret')
  await expect(page.getByRole('search').getByRole('status')).toContainText('1 of 4')
  await expect(page.locator('[data-page="1"] mark.currentHit')).toHaveText(['Mar-', 'garet'])
})

test('redacting goes on while the window is covered', async ({ page }) => {
  await start(page)
  await use(page, 'Redact')
  const panel = page.getByRole('region', { name: 'Redact', exact: true })
  // A covered window gets no more frames. The page starts to draw again, and
  // must not hold up the search.
  await page.evaluate(() => {
    const host = window as any
    host.asked = 0
    window.requestAnimationFrame = () => ((host.asked += 1), 0)
  })
  await button(page, 'Zoom in').evaluate((el: HTMLElement) => el.click())
  await page.waitForFunction(() => (window as any).asked > 0, undefined, { polling: 50 })
  await panel.getByLabel('Mark a word everywhere').fill('Letter 1')
  await panel.getByLabel('Mark a word everywhere').press('Enter')
  await expect(panel).toContainText('Marked 1 place', { timeout: 10_000 })
  await button(page, 'Redact').evaluate((el: HTMLElement) => el.click())
  await expect(page.getByText('Private details removed')).toBeAttached({ timeout: 10_000 })
  expect(await page.evaluate(() => (window as any).fed.length)).toBe(1)
})

test('selected words get a box, and nothing is lost or saved by accident', async ({ page }) => {
  await start(page)
  await use(page, 'Redact')
  const line = page.locator('[data-page="1"] .textLayer span', { hasText: 'Dear Margaret' })
  const at = (await line.boundingBox())!
  await page.mouse.move(at.x + 1, at.y + at.height / 2)
  await page.mouse.down()
  await page.mouse.move(at.x + at.width * 0.45, at.y + at.height / 2, { steps: 5 })
  await page.mouse.up()
  await expect(boxes(page)).toHaveCount(1)
  const box = (await boxes(page).boundingBox())!
  expect(box.x).toBeLessThan(at.x + 1)
  expect(box.width).toBeGreaterThan(at.width * 0.4)
  expect(box.height).toBeGreaterThan(at.height)
  // Boxes alone are no copy: there is nothing to save yet.
  await expect(page.getByRole('button', { name: /^Save a copy/ })).toBeDisabled()
  page.once('dialog', (d) => {
    expect(d.message()).toContain('Nothing is redacted yet')
    void d.dismiss()
  })
  await button(page, 'Close redact').click()
  await expect(boxes(page)).toHaveCount(1)

  // A copy that fails its check is never offered.
  await page.evaluate(() => ((window as any).refuse = true))
  await page
    .getByRole('region', { name: 'Redact' })
    .getByRole('button', { name: 'Redact', exact: true })
    .click()
  await expect(page.getByText('couldn’t prove that the hidden content is gone')).toBeVisible()
  await expect(button(page, 'Next tool')).toHaveCount(0)
  await expect(boxes(page)).toHaveCount(1)
})

test('a finished redaction can’t be changed, and only the result is printed', async ({ page }) => {
  await start(page)
  // The result has nothing on it, so words on paper come from the original.
  const empty = await PDFDocument.create()
  for (let n = 1; n <= 4; n++) empty.addPage([420, 560]).drawText('')
  await page.evaluate((bytes) => ((window as any).result = bytes), Array.from(await empty.save()))
  await use(page, 'Redact')
  const panel = page.getByRole('region', { name: 'Redact', exact: true })
  await button(page, 'Draw a box').click()
  const drag = async (y: number) => {
    const sheet = (await page.locator('[data-page="1"] .sheet').boundingBox())!
    await page.mouse.move(sheet.x + sheet.width * 0.12, sheet.y + sheet.height * y)
    await page.mouse.down()
    await page.mouse.move(sheet.x + sheet.width * 0.84, sheet.y + sheet.height * (y + 0.07), {
      steps: 4,
    })
    await page.mouse.up()
  }
  await drag(0.23)
  await expect(boxes(page)).toHaveCount(1)

  // Nothing is hidden yet, so nothing goes to a printer.
  const dialog = page.getByRole('dialog', { name: 'Print PDF' })
  await page.keyboard.press('ControlOrMeta+p')
  await expect(page.getByText('the black boxes hide nothing on paper').first()).toBeVisible()
  await expect(dialog).toHaveCount(0)
  await expect(button(page, 'Print')).toBeDisabled()
  await page.keyboard.press('ControlOrMeta+f')
  await page.getByRole('textbox', { name: 'Find in document' }).fill('print')
  // Find lists only tools that work now.
  await expect(page.getByRole('search').getByRole('status')).toBeVisible()
  await expect(page.getByRole('search').getByRole('button', { name: /^Print/ })).toHaveCount(0)
  await button(page, 'Close search').click()

  await panel.getByRole('button', { name: 'Redact', exact: true }).click()
  await button(page, 'Before').click()
  const shown = page.locator('.blackBox')
  await expect(shown).toHaveCount(1)
  await drag(0.4)
  await shown.click({ force: true })
  await expect(shown).toHaveCount(1)
  await expect(boxes(page)).toHaveCount(0)

  await page.keyboard.press('ControlOrMeta+p')
  await expect(button(page, 'After')).toHaveAttribute('aria-pressed', 'true')
  await dialog.getByRole('combobox').first().selectOption('Current page')
  await button(page, 'Continue to print').click()
  await expect.poll(async () => (await calls(page, 'print_reader')).length).toBe(1)
  const ink = await page.locator('.printSheets canvas').evaluate((el) => {
    const canvas = el as HTMLCanvasElement
    const all = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data
    return all.filter((v, i) => i % 4 === 0 && v < 200).length
  })
  expect(ink).toBe(0)
  await button(page, 'Close print').click()

  // The settings bring the boxes back to change them.
  await button(page, 'Change settings').click()
  await expect(boxes(page)).toHaveCount(1)
  await drag(0.4)
  await expect(boxes(page)).toHaveCount(2)
})

test('Redact waits until the search has read every page', async ({ page }) => {
  await start(page)
  await use(page, 'Redact')
  const panel = page.getByRole('region', { name: 'Redact', exact: true })
  const apply = panel.getByRole('button', { name: 'Redact', exact: true })
  await panel.getByRole('button', { name: /^Cover all of page/ }).click()
  await expect(boxes(page)).toHaveCount(1)
  await expect(apply).toBeEnabled()
  await panel.getByLabel('Mark a word everywhere').fill('Letter')
  // Press Redact again and again while the search still reads.
  const early = await page.evaluate(async () => {
    const host = window as any
    const panel = document.querySelector('.sizePanel')!
    const press = (name: string) =>
      [...panel.querySelectorAll('button')].find((b) => b.textContent!.trim() === name)
    press('Mark')!.click()
    let tries = 0
    while (!panel.textContent!.includes('Marked')) {
      press('Redact')?.click()
      tries++
      if (host.calls.some(([cmd]: any) => cmd === 'redact_begin')) return { tries, sent: true }
      await new Promise((done) => setTimeout(done))
    }
    return { tries, sent: false }
  })
  expect(early.tries).toBeGreaterThan(0)
  expect(early.sent).toBe(false)
  await expect(apply).toBeEnabled()
  await apply.click()
  await expect(panel).toContainText('Private details removed')
  const [begin] = (await calls(page, 'redact_begin')) as any
  const covered = new Set(begin[1].redaction.areas.map((a: any) => a.page))
  // Page 3 is a picture without any text.
  expect([...covered].sort()).toEqual([1, 2, 4])
})

test('nothing changes the boxes while a copy is being made', async ({ page }) => {
  await start(page)
  await page.evaluate(() => {
    const host = window as any
    const invoke = host.__TAURI_INTERNALS__.invoke
    host.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      if (cmd === 'redact_begin') await new Promise((done) => (host.go = done))
      return invoke(cmd, args)
    }
  })
  await use(page, 'Redact')
  const panel = page.getByRole('region', { name: 'Redact', exact: true })
  await panel.getByRole('button', { name: /^Cover all of page/ }).click()
  await button(page, 'Redact').click()
  await page.waitForFunction(() => (window as any).go)
  // Neither the keyboard nor a late event may change what Before shows.
  await page.evaluate(() => {
    const all = [...document.querySelectorAll<HTMLElement>('.sizePanel button')]
    all.find((b) => b.textContent!.trim() === 'Clear')!.click()
    document.querySelector<HTMLElement>('button.blackBox')!.click()
  })
  await page.keyboard.press('ControlOrMeta+z')
  await page.evaluate(() => (window as any).go())
  await expect(panel).toContainText('Private details removed')
  await button(page, 'Before').click()
  await expect(page.locator('.blackBox')).toHaveCount(1)
})

test('comments on other pages go too, unless people keep them', async ({ page }) => {
  await start(page)
  await page.evaluate(() => {
    const note = (page: number, text: string, author = 'Reader') => ({
      page,
      index: 0,
      label: 'Note',
      text,
      author,
      editable: true,
    })
    ;(window as any).notes = [
      note(1, 'On a page with a box'),
      note(3, 'Fine', 'Margaret Willow'),
      note(3, 'Nothing special'),
    ]
  })
  await use(page, 'Redact')
  const panel = page.getByRole('region', { name: 'Redact', exact: true })
  const keep = panel.getByLabel('Keep comments on other pages')
  await panel.getByLabel('Mark a word everywhere').fill('margaret willow')
  await button(page, 'Mark').click()
  await expect(panel).toContainText('Also in 1 comment.')
  await expect(panel).toContainText('There are 2.')
  await expect(keep).not.toBeChecked()
  const warning = panel.getByRole('alert')
  await expect(warning).toHaveCount(0)
  expect(await flaws(page, '.sizePanel')).toEqual([])
  if (process.env.TOOL_FILES)
    await page.screenshot({ path: process.env.TOOL_FILES + '/comments.png' })
  await panel.getByRole('button', { name: 'Redact', exact: true }).click()
  await expect(panel).toContainText('3 comments left out as well.')
  await button(page, 'Save 1 change').click()
  await expect(page.getByRole('listitem').first()).toContainText(
    'Private details and comments removed',
  )
  await page.keyboard.press('Escape')

  await button(page, 'Change settings').click()
  await keep.check()
  await expect(warning).toHaveText('1 comment you keep would still show a word you marked.')
  await panel.getByRole('button', { name: 'Redact', exact: true }).click()
  await expect(panel).toContainText('2 comments on other pages stayed in the copy.')
  const sent = (await calls(page, 'redact_begin')) as any
  expect(sent.map((c: any) => c[1].redaction.comments)).toEqual([false, true])
})

test('crops with handles, numbers and by trimming', async ({ page }) => {
  await start(page)
  await use(page, 'Crop pages')
  const panel = page.getByRole('region', { name: 'Crop pages', exact: true })
  await expect(panel.getByRole('button', { name: 'Crop pages', exact: true })).toBeDisabled()
  const frame = page.locator('[data-page="1"] .cropFrame')
  const sheet = (await page.locator('[data-page="1"] .sheet').boundingBox())!
  const corner = (await page.locator('[data-page="1"] [data-sides="left top"]').boundingBox())!
  await page.mouse.move(corner.x + 3, corner.y + 3)
  await page.mouse.down()
  await page.mouse.move(sheet.x + sheet.width * 0.2, sheet.y + sheet.height * 0.1, { steps: 4 })
  await page.mouse.up()
  // 20% of 420 points and 10% of 560 points in millimeters.
  await expect(panel.getByLabel('Left (mm)')).toHaveValue(/^29\.[4-9]$|^29\.\d$|^30/)
  await expect(panel.getByLabel('Top (mm)')).toHaveValue(/^19\.\d$|^20/)
  await panel.getByLabel('Right (mm)').fill('14.8167')
  await panel.getByLabel('Right (mm)').blur()
  const shown = (await frame.boundingBox())!
  expect(shown.width / sheet.width).toBeCloseTo(0.7, 1)
  // Moving the frame keeps its size, and it stops at the edge.
  await page.mouse.move(shown.x + shown.width / 2, shown.y + shown.height / 2)
  await page.mouse.down()
  await page.mouse.move(sheet.x + sheet.width * 1.5, shown.y + shown.height / 2, { steps: 4 })
  await page.mouse.up()
  const moved = (await frame.boundingBox())!
  expect(moved.width).toBeCloseTo(shown.width, 0)
  expect(moved.x + moved.width).toBeCloseTo(sheet.x + sheet.width, 0)
  if (process.env.TOOL_FILES) await page.screenshot({ path: process.env.TOOL_FILES + '/crop.png' })

  // Trimming all pages keeps what each of them has, not just this one.
  await button(page, 'Trim empty edges').click()
  await expect(panel.getByLabel('Bottom (mm)')).not.toHaveValue('0')
  await expect(button(page, 'Trim empty edges')).toBeVisible()
  await panel.getByRole('button', { name: 'Crop pages', exact: true }).click()
  await expect(panel).toContainText('Pages cropped')
  const [[, { task: all }]] = (await calls(page, 'prepare_pdf')) as any
  expect(all).toMatchObject({ kind: 'crop', from: 1, to: 4 })
  // Page 3 has a picture 200 of 560 points from the bottom, and page 2 is turned.
  expect(all.bottom).toBeGreaterThan(0.1)
  expect(all.bottom).toBeLessThan(200 / 560)
  expect(all.right).toBeLessThan(60 / 420)
  await button(page, 'Change settings').click()

  await panel.getByRole('button', { name: 'This page' }).click()
  await button(page, 'Trim empty edges').click()
  await expect
    .poll(async () => Number(await panel.getByLabel('Bottom (mm)').inputValue()))
    .toBeGreaterThan(100)
  await panel.getByRole('button', { name: 'Range' }).click()
  await panel.getByLabel('To page').fill('9')
  await expect(panel.getByRole('alert')).toHaveText('Choose pages from 1 to 4.')
  await panel.getByLabel('To page').fill('2')
  await panel.getByRole('button', { name: 'Crop pages', exact: true }).click()
  await expect(panel).toContainText('Pages cropped')
  const { task } = ((await calls(page, 'prepare_pdf')) as any)[1][1]
  expect(task).toMatchObject({ kind: 'crop', from: 1, to: 2 })
  // The text starts at 60 of 420 points, less a little air.
  expect(task.left).toBeCloseTo(60 / 420 - 0.02, 1)
  expect(task.bottom).toBeGreaterThan(0.6)
})

test('page numbers show on the page before they are added', async ({ page }) => {
  await start(page)
  await use(page, 'Page numbers')
  const panel = page.getByRole('region', { name: 'Page numbers' })
  const number = page.locator('[data-page="1"] .pageNumber')
  await expect(number).toHaveText('1')
  const middle = (await number.boundingBox())!
  const paper = (await page.locator('[data-page="1"] .sheet').boundingBox())!
  expect(middle.width).toBeLessThan(20)
  expect(middle.x + middle.width / 2).toBeCloseTo(paper.x + paper.width / 2, 0)
  await button(page, 'Top right').click()
  await button(page, 'Page 1 of 9').click()
  await panel.getByLabel('Start at').fill('5')
  await expect(number).toHaveText('Page 5 of 8')
  const sheet = (await page.locator('[data-page="1"] .sheet').boundingBox())!
  const at = (await number.boundingBox())!
  expect(at.x).toBeGreaterThan(sheet.x + sheet.width / 2)
  expect(at.y).toBeLessThan(sheet.y + sheet.height / 6)
  if (process.env.TOOL_FILES)
    await page.screenshot({ path: process.env.TOOL_FILES + '/numbers.png' })
  await panel.getByRole('button', { name: 'Add page numbers' }).click()
  await expect(panel).toContainText('Page numbers added')
  const [[, { task }]] = (await calls(page, 'prepare_pdf')) as any
  expect(task).toEqual({
    kind: 'number',
    from: 1,
    to: 4,
    start: 5,
    style: 'words',
    side: 'right',
    top: true,
    size: 10,
    margin: 28,
  })
})

test('Enter in the tool search opens the tool and nothing more', async ({ page }) => {
  await start(page)
  await button(page, 'Tools').click()
  const search = page.getByRole('textbox', { name: 'Search tools' })
  await search.fill('stamp')
  await search.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Stamp' })
  await expect(dialog).toBeVisible()
  await page.waitForTimeout(200)
  await expect(dialog).toBeVisible()
})

test('a stamp is chosen, placed and saved', async ({ page }) => {
  await start(page)
  await use(page, 'Stamp')
  const dialog = page.getByRole('dialog', { name: 'Stamp' })
  await dialog.getByText('Add today’s date').click()
  if (process.env.TOOL_FILES)
    await page.screenshot({ path: process.env.TOOL_FILES + '/stamps.png' })
  await dialog.getByRole('button', { name: 'Stamp APPROVED' }).click()
  await page.locator('[data-page="1"] .markLayer').click({ position: { x: 200, y: 60 } })
  await expect(page.getByRole('group', { name: 'Stamp APPROVED' })).toBeVisible()
  await button(page, 'Place again').click()
  await page.locator('[data-page="1"] .markLayer').click({ position: { x: 200, y: 330 } })
  await expect(page.getByRole('group', { name: 'Stamp APPROVED' })).toHaveCount(2)
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(() => calls(page, 'save_copy')).toHaveLength(1)
  const [[, { changes }]] = (await calls(page, 'save_copy')) as any
  const { marks } = changes
  expect(marks[0]).toMatchObject({ kind: 'stamp', text: 'APPROVED', color: [20, 120, 80], page: 1 })
  expect(marks[0].note).toContain(String(new Date().getFullYear()))
})

for (const how of ['saved', 'view'] as const)
  test(`marks and crops land right on pages turned by the ${how} turn`, async ({ page }) => {
    await start(page)
    if (how === 'saved') {
      await use(page, 'Rotate pages')
      await button(page, 'Rotate right').click()
    } else await look(page, 'Rotate view')
    await use(page, 'Redact')
    const panel = page.getByRole('region', { name: 'Redact' })
    await panel.getByLabel('Mark a word everywhere').fill('margaret willow')
    await button(page, 'Mark').click()
    await expect(panel).toContainText('Marked 6 places')
    // On the turned page the lines run down from the top right.
    const sheet = (await page.locator('[data-page="1"] .sheet').boundingBox())!
    expect(sheet.width).toBeGreaterThan(sheet.height)
    const drawn = (await page.locator('[data-page="1"] button.blackBox').first().boundingBox())!
    expect(drawn.height).toBeGreaterThan(drawn.width * 2)
    await panel.getByRole('button', { name: 'Draw a box' }).click()
    // The upper right corner on screen is the upper left one of the page itself.
    await page.mouse.move(sheet.x + sheet.width * 0.98, sheet.y + sheet.height * 0.02)
    await page.mouse.down()
    await page.mouse.move(sheet.x + sheet.width * 0.9, sheet.y + sheet.height * 0.3, { steps: 4 })
    await page.mouse.up()
    await panel.getByRole('button', { name: 'Redact', exact: true }).click()
    await expect(panel).toContainText('is gone')
    const [[, begin]] = (await calls(page, 'redact_begin')) as any
    expect(begin.plan.overrides).toEqual(how === 'saved' ? { 1: 1 } : {})
    const last = begin.redaction.areas.at(-1)
    for (const [key, value] of [
      ['x', 0.02],
      ['y', 0.02],
      ['width', 0.28],
      ['height', 0.08],
    ] as const)
      expect(last[key]).toBeCloseTo(value, 1.5)
    if (process.env.TOOL_FILES) {
      const dir = process.env.TOOL_FILES + '/' + how
      mkdirSync(dir, { recursive: true })
      writeFileSync(dir + '/letters.pdf', Uint8Array.from(await letters()))
      writeFileSync(dir + '/areas.json', JSON.stringify(begin.redaction))
      writeFileSync(dir + '/plan.json', JSON.stringify(begin.plan))
      const fed: number[][] = await page.evaluate(() => (window as any).fed)
      fed.forEach((f, i) => writeFileSync(dir + '/' + [1, 2, 4][i] + '.png', Uint8Array.from(f)))
    }
    await button(page, 'Change settings').click()
    page.once('dialog', (d) => void d.accept())
    await button(page, 'Close redact').click()

    await use(page, 'Crop pages')
    const crop = page.getByRole('region', { name: 'Crop pages' })
    await expect(page.locator('[data-page="1"] .cropFrame')).toBeVisible()
    const box = (await page.locator('[data-page="1"] .cropLayer').boundingBox())!
    // Pull in the edge at the right of the screen, which is the top of the page.
    await page.mouse.move(box.x + box.width - 4, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * 0.8, box.y + box.height / 2, { steps: 4 })
    await page.mouse.up()
    await expect(crop.getByLabel('Right (mm)')).toHaveValue(/^(39|40)/)
    await expect(crop.getByLabel('Top (mm)')).toHaveValue('0')
    await crop.getByRole('button', { name: 'Crop pages', exact: true }).click()
    await expect(crop).toContainText('Pages cropped')
    const [[, made]] = (await calls(page, 'prepare_pdf')) as any
    expect(made.task.top).toBeCloseTo(0.2, 1.5)
    expect([made.task.left, made.task.right, made.task.bottom]).toEqual([0, 0, 0])
    if (process.env.TOOL_FILES)
      writeFileSync(process.env.TOOL_FILES + '/' + how + '/crop.json', JSON.stringify(made.task))
  })

for (const theme of ['light', 'dark'])
  test(`the tool panels are accessible in ${theme}`, async ({ page }) => {
    await page.addInitScript((theme) => (localStorage.theme = theme), theme)
    await start(page)
    for (const tool of ['Redact', 'Crop pages', 'Page numbers', 'Stamp']) {
      await use(page, tool)
      const place = tool === 'Stamp' ? '.stampDialog' : '.sizePanel'
      await expect(page.locator(place)).toBeVisible()
      if (tool === 'Redact') await page.getByRole('button', { name: 'Cover all of page 1' }).click()
      await page.waitForTimeout(250)
      expect(await flaws(page, place)).toEqual([])
      if (tool === 'Redact') page.once('dialog', (d) => void d.accept())
      if (tool !== 'Stamp')
        await page.getByRole('button', { name: /^Close (redact|crop|page)/ }).click()
    }
  })
