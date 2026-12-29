import { test, expect, type Page } from '@playwright/test'
import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib'
import { deflateSync, crc32 } from 'node:zlib'
import { flaws, use } from './controls'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const reader = (page: Page) => page.getByRole('region', { name: 'Reader', exact: true })
const part = (page: Page, n: number) =>
  reader(page).getByRole('region', { name: 'Page ' + n, exact: true })

/** A picture with a gradient, as a PNG. */
function photo(width: number, height: number) {
  const chunk = (name: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(name), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(crc32(body), body.length + 4)
    return out
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head.set([8, 2, 0, 0, 0], 8)
  const rows = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      rows.set([(x * 255) / width, 90, (y * 255) / height], y * (width * 3 + 1) + 1 + x * 3)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

async function book() {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.TimesRoman)
  const image = await doc.embedPng(photo(300, 200))
  for (let n = 1; n <= 8; n++) {
    const sheet = doc.addPage([420, 595])
    const text = (words: string, x: number, y: number, size = 11) =>
      sheet.drawText(words, { x, y, size, font })
    if (n === 5) {
      sheet.drawImage(image, { x: 0, y: 0, width: 420, height: 595 })
      continue
    }
    text('The Lantern Keeper ' + (n % 2 ? '' : '· Part One'), 150, 570, 8)
    text(String(n), 205, 20, 9)
    if (n === 1) {
      text('The Lantern Keeper', 60, 500, 26)
      text('A short beginning', 60, 460, 16)
      text('Mara climbed the tower every evening before the sun went down. The stair-', 40, 430)
      text('case was narrow and the wind sang in the windows. She did not mind it.', 40, 416)
      text('On the third day a letter came. Nobody had written to her for years.', 52, 402)
      text('• One lamp for the harbor', 52, 380)
      text('• One lamp for the rocks', 52, 366)
    } else if (n === 2) {
      // Two columns, the left one first.
      ;[
        'The left column starts here',
        'and it goes on for a while',
        'until it reaches the end of',
      ].forEach((words, i) => text(words, 40, 520 - i * 14))
      ;['the column and moves over.', 'Then the right column ends.'].forEach((words, i) =>
        text(words, 220, 520 - i * 14),
      )
    } else if (n === 3) {
      text('The stores were counted twice.', 40, 520)
      ;[
        ['Oil', '12', 'barrels'],
        ['Wicks', '340', 'pieces'],
        ['Glass', '7', 'panes'],
        ['Rope', '90', 'meters'],
      ].forEach((row, i) => row.forEach((cell, k) => text(cell, 40 + k * 120, 480 - i * 16)))
      text('Nothing else was left in the cellar.', 40, 380)
    } else if (n === 4) {
      text('Before the picture there is this line.', 40, 520)
      sheet.drawImage(image, { x: 60, y: 300, width: 300, height: 200 })
      text('After the picture there is that line.', 40, 270)
    } else {
      for (let i = 0; i < 24; i++)
        text(
          'Page ' + n + ' line ' + (i + 1) + ' tells about the long winter on the coast',
          40,
          520 - i * 14,
        )
    }
    sheet.drawLine({ start: { x: 40, y: 32 }, end: { x: 380, y: 32 }, color: rgb(0.7, 0.7, 0.7) })
  }
  return Array.from(await doc.save())
}

async function start(page: Page, setup: Record<string, unknown> = {}) {
  const data = (setup.file as number[] | undefined) ?? (await book())
  await page.addInitScript(
    ([data, setup]: any) => {
      const host = window as any
      Object.assign(host, { isTauri: true, spoken: [], cancelled: 0, voices: undefined, ...setup })
      // A voice that waits until the test lets it finish.
      const voices = host.voices ?? [
        { name: 'Cloud', lang: 'en-US', voiceURI: 'cloud', localService: false, default: true },
        { name: 'Kari', lang: 'nb-NO', voiceURI: 'kari', localService: true, default: false },
        { name: 'Ada', lang: 'en-US', voiceURI: 'ada', localService: true, default: false },
      ]
      host.SpeechSynthesisUtterance = class {
        constructor(public text: string) {}
      }
      let current: any
      Object.defineProperty(host, 'speechSynthesis', {
        value: Object.assign(new EventTarget(), {
          getVoices: () => voices,
          speak(u: any) {
            current = u
            host.spoken.push({ text: u.text.trim(), voice: u.voice?.voiceURI, rate: u.rate })
          },
          cancel() {
            host.cancelled++
            const u = current
            current = undefined
            // Real engines report the end of a cancelled text later on.
            if (u) setTimeout(() => u.onend?.({}), 5)
          },
        }),
      })
      host.finish = () => {
        const u = current
        current = undefined
        u?.onend?.({})
      }
      host.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (cmd: string, args: any) => {
          switch (cmd) {
            case 'plugin:event|listen':
              return 1
            case 'pending_pdfs':
              return 0
            case 'open_pdf':
              return [
                {
                  id: 1,
                  name: 'Lantern.pdf',
                  reader: true,
                  pages: setup.pages ?? 8,
                  bytes: data.length,
                  permissions: host.permissions,
                },
              ]
            case 'read_range':
              return Uint8Array.from(data.slice(args.offset, args.offset + args.length)).buffer
            case 'set_dirty':
            case 'close_pdf':
              return
            default:
              throw Error(cmd)
          }
        },
      }
    },
    [data, setup],
  )
  await page.goto('/')
  await page.getByText('Open PDF').click()
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
}
const spoken = (page: Page) => page.evaluate(() => (window as any).spoken)
const finish = (page: Page) => page.evaluate(() => (window as any).finish())

test('shows the text without page layout and goes back to the same page', async ({ page }) => {
  await start(page)
  await button(page, 'Reader').click()
  const one = part(page, 1)
  await expect(one.getByRole('heading', { level: 2 })).toHaveText('The Lantern Keeper')
  await expect(one.getByRole('heading', { level: 3 })).toHaveText('A short beginning')
  // Lines are joined, a split word is whole again, and paragraphs stay apart.
  await expect(one.locator('p')).toHaveText([
    'Mara climbed the tower every evening before the sun went down. The staircase was narrow and the wind sang in the windows. She did not mind it.',
    'On the third day a letter came. Nobody had written to her for years.',
    '• One lamp for the harbor',
    '• One lamp for the rocks',
  ])
  // The title at the top and the number at the bottom of every page are gone.
  await expect(part(page, 2).locator('p')).toHaveText([
    'The left column starts here and it goes on for a while until it reaches the end of the column and moves over. Then the right column ends.',
  ])
  // A table keeps its shape as a picture.
  await part(page, 3).scrollIntoViewIfNeeded()
  await expect(part(page, 3).locator('p')).toHaveText([
    'The stores were counted twice.',
    'Nothing else was left in the cellar.',
  ])
  await expect(part(page, 3).locator('figure.printed img')).toHaveCount(1)
  // A photo stands between the lines around it.
  await part(page, 4).scrollIntoViewIfNeeded()
  await expect(part(page, 4).locator('figure img')).toHaveCount(1)
  expect(
    await part(page, 4).evaluate((el) => [...el.children].slice(1).map((c) => c.tagName)),
  ).toEqual(['P', 'FIGURE', 'P'])
  await part(page, 5).scrollIntoViewIfNeeded()
  await expect(part(page, 5)).toContainText('This page is a picture without text.')
  await expect(part(page, 5).locator('figure img')).toHaveCount(1)
  if (process.env.TOOL_FILES) {
    await part(page, 1).evaluate((el) => (el.closest('.readerScroll')!.scrollTop = 0))
    await page.screenshot({ path: process.env.TOOL_FILES + '/reader-light.png' })
  }

  await part(page, 7).evaluate((el: HTMLElement) => {
    el.closest('.readerScroll')!.scrollTop = el.offsetTop
  })
  await expect(reader(page)).toContainText('Page 7 of 8')
  await page.keyboard.press('Escape')
  await expect(reader(page)).toHaveCount(0)
  await expect(page.locator('.openFile:not([data-away])').getByLabel('Page number')).toHaveValue(
    '7',
  )
})

test('keeps the place while the pages above load', async ({ page }) => {
  await start(page)
  const number = page.getByLabel('Page number')
  await number.fill('7')
  await number.press('Enter')
  await button(page, 'Reader').click()
  await expect(part(page, 7)).toContainText('Page 7 line 1')
  await expect(part(page, 5)).toContainText('picture without text')
  await expect(part(page, 5).locator('img')).toHaveCount(1)
  await page.waitForTimeout(400)
  const top = await part(page, 7).evaluate(
    (el) =>
      el.getBoundingClientRect().top - el.closest('.readerScroll')!.getBoundingClientRect().top,
  )
  expect(Math.abs(top - 60)).toBeLessThan(3)
  // The line at the top stays when the letters grow.
  const first = part(page, 7).locator('p').first()
  const before = (await first.boundingBox())!.y
  await button(page, 'Larger text').click()
  await button(page, 'Larger text').click()
  await expect(reader(page).locator('article')).toHaveCSS('font-size', '27px')
  await expect.poll(async () => Math.abs((await first.boundingBox())!.y - before)).toBeLessThan(3)
  await expect(reader(page)).toContainText('Page 7 of 8')
})

test('opens a short document at the page people were on', async ({ page }) => {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.TimesRoman)
  for (let n = 1; n <= 6; n++) {
    const sheet = doc.addPage([420, 595])
    for (let i = 0; i < 6; i++)
      sheet.drawText('Leaf ' + n + ' has a line about the sea and the wind.', {
        ...{ x: 40, y: 500 - i * 40, size: 12, font },
      })
  }
  await start(page, { file: Array.from(await doc.save()), pages: 6 })
  const number = page.getByLabel('Page number')
  await number.fill('4')
  await number.press('Enter')
  await button(page, 'Reader').click()
  for (const n of [1, 4, 6]) await expect(part(page, n)).toContainText('Leaf ' + n)
  await page.waitForTimeout(400)
  await expect(reader(page)).toContainText('Page 4 of 6')
  const top = await part(page, 4).evaluate(
    (el) =>
      el.getBoundingClientRect().top - el.closest('.readerScroll')!.getBoundingClientRect().top,
  )
  expect(Math.abs(top - 60)).toBeLessThan(3)
})

test('text size, letters, width and colors stay for next time', async ({ page }) => {
  await start(page)
  await button(page, 'Reader').click()
  const article = reader(page).locator('article')
  await expect(article).toHaveCSS('font-size', '20px')
  await button(page, 'Larger text').click()
  await button(page, 'Serif letters').click()
  await button(page, 'Wide lines').click()
  await button(page, 'Night background').click()
  await expect(article).toHaveCSS('font-size', '23px')
  await expect(reader(page)).toHaveAttribute('data-paper', 'night')
  for (const paper of ['Night', 'Sepia', 'White', 'Night']) {
    await button(page, paper + ' background').click()
    await page.waitForTimeout(250)
    expect(await flaws(page, '.readerMode')).toEqual([])
  }
  if (process.env.TOOL_FILES)
    await page.screenshot({ path: process.env.TOOL_FILES + '/reader-night.png' })
  await button(page, 'Original pages').click()
  await button(page, 'Reader').click()
  await expect(article).toHaveCSS('font-size', '23px')
  await expect(article).toHaveClass(/serif/)
  await expect(article).toHaveClass(/wide/)
})

test('reads aloud with a voice on this computer', async ({ page }) => {
  await start(page)
  await use(page, 'Read aloud')
  await expect
    .poll(() => spoken(page))
    .toEqual([{ text: 'The Lantern Keeper', voice: 'ada', rate: 1 }])
  await expect(reader(page).locator('.spoken')).toHaveText('The Lantern Keeper')
  // Voices that need a server are not offered.
  await expect(reader(page).getByLabel('Voice').locator('option')).toHaveText([/Kari/, /Ada/])
  await finish(page)
  await finish(page)
  await expect(reader(page).locator('.spoken')).toHaveText(
    'Mara climbed the tower every evening before the sun went down.',
  )
  if (process.env.TOOL_FILES)
    await page.screenshot({ path: process.env.TOOL_FILES + '/reader-aloud.png' })
  await button(page, 'Next sentence').click()
  await expect(reader(page).locator('.spoken')).toHaveText(/^The staircase was narrow/)
  await button(page, 'Previous sentence').click()
  await expect(reader(page).locator('.spoken')).toHaveText(/^Mara climbed/)
  await button(page, 'Pause').click()
  const before = (await spoken(page)).length
  await page.waitForTimeout(60)
  expect(await spoken(page)).toHaveLength(before)
  await button(page, 'Play').click()
  await reader(page).getByLabel('Speed').selectOption('1.5')
  await expect
    .poll(async () => (await spoken(page)).at(-1))
    .toEqual({
      text: 'Mara climbed the tower every evening before the sun went down.',
      voice: 'ada',
      rate: 1.5,
    })
  // It goes on to the next page by itself.
  for (let i = 0; i < 8; i++) {
    await finish(page)
    await page.waitForTimeout(20)
  }
  await expect(part(page, 2).locator('.spoken')).toHaveCount(1)
  const cancelled = await page.evaluate(() => (window as any).cancelled)
  await button(page, 'Original pages').click()
  expect(await page.evaluate(() => (window as any).cancelled)).toBeGreaterThan(cancelled)
  const after = (await spoken(page)).length
  await page.waitForTimeout(60)
  expect(await spoken(page)).toHaveLength(after)
})

test('says why it can’t read aloud', async ({ page }) => {
  await start(page, {
    voices: [
      { name: 'Cloud', lang: 'en-US', voiceURI: 'cloud', localService: false, default: true },
    ],
  })
  await button(page, 'Reader').click()
  await expect(button(page, 'Listen')).toBeDisabled()
  await expect(button(page, 'Listen')).toHaveAttribute('title', /Install a voice/)
})

/** Thousands of pages, each from the same small file. */
async function long(page: Page, words: string, pages: number) {
  const doc = await PDFDocument.create()
  const sheet = doc.addPage([420, 595])
  if (words) sheet.drawText(words, { x: 40, y: 400, size: 12 })
  else sheet.drawRectangle({ x: 40, y: 200, width: 300, height: 200 })
  const data = Array.from(await doc.save())
  await start(page)
  await page.addInitScript(
    ([data, pages]) => {
      const host = window as any
      host.pages = 0
      const before = host.__TAURI_INTERNALS__.invoke
      host.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
        if (cmd === 'open_pdf') return [{ id: 1, name: 'Long.pdf', pages, bytes: 5e9 }]
        if (cmd !== 'page') return before(cmd, args)
        host.pages++
        return Uint8Array.from(data).buffer
      }
    },
    [data, pages] as const,
  )
  await page.reload()
  await page.getByText('Open PDF').click()
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
}

// Looking up roles goes through all these pages, so these tests use classes.
test('reads 10,000 pages without drawing all of them for each sentence', async ({ page }) => {
  await long(page, 'One sentence here. Another sentence there. And a third one.', 10_000)
  await use(page, 'Read aloud')
  await page.waitForFunction(() =>
    document.querySelector('.spoken')?.textContent?.startsWith('One sentence'),
  )
  const took = await page.evaluate(async () => {
    const host = window as any
    const times: number[] = []
    for (let i = 0; i < 12; i++) {
      const count = host.spoken.length
      const began = performance.now()
      host.finish()
      while (host.spoken.length === count) await new Promise((r) => setTimeout(r))
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r)))
      times.push(performance.now() - began)
    }
    return times.sort((a, b) => a - b)[6]
  })
  if (process.env.TOOL_FILES) console.log('a sentence takes', Math.round(took), 'ms')
  expect(took).toBeLessThan(120)
  expect(await page.evaluate(() => (window as any).pages)).toBeLessThan(120)
})

test('stops on a scan instead of going through every page', async ({ page }) => {
  await long(page, '', 2000)
  await use(page, 'Read aloud')
  await page.waitForFunction(() =>
    document.querySelector('.nothingToRead')?.textContent?.includes('There is no text to read'),
  )
  // Pictures that arrive late do not push people to another page.
  await page.waitForFunction(() => document.querySelectorAll('.readerMode img').length > 3)
  await page.waitForTimeout(300)
  expect(await page.locator('.readerScroll').evaluate((el) => el.scrollTop)).toBe(0)
  expect(await spoken(page)).toEqual([])
  expect(await page.locator('.play').getAttribute('aria-label')).toBe('Play')
  expect(await page.evaluate(() => (window as any).pages)).toBeLessThan(120)
  // Pictures of pages far away are let go, and come back.
  const images = (n: number) =>
    page.waitForFunction(
      (n) => document.querySelector(`.readerMode section[data-page="${n}"] img`),
      n,
    )
  const goTo = (n: number) =>
    page.evaluate(
      (n) => document.querySelector(`.readerMode section[data-page="${n}"]`)!.scrollIntoView(),
      n,
    )
  for (let n = 1; n < 90; n += 6) {
    await goTo(n)
    await images(n)
  }
  await page.waitForTimeout(500)
  expect(await page.locator('.readerMode img').count()).toBeLessThan(50)
  await goTo(1)
  await images(1)
})

test('reads pages with sideways text the right way up', async ({ page }) => {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.TimesRoman)
  for (const turn of [90, 180, 270]) {
    // First the whole page is turned, then only its letters.
    const whole = doc.addPage([420, 595])
    whole.setRotation(degrees(turn))
    whole.drawText('The tower stood by the sea.', { x: 60, y: 480, size: 12, font })
    whole.drawText('Its lamp burned all night.', { x: 60, y: 466, size: 12, font })
  }
  const sheet = doc.addPage([420, 595])
  const rows = [
    ['Oil', '12', 'barrels'],
    ['Wicks', '340', 'pieces'],
    ['Glass', '7', 'panes'],
    ['Rope', '90', 'meters'],
  ]
  sheet.drawText('The stores were counted twice.', {
    ...{ x: 100, y: 60, size: 12, font },
    rotate: degrees(90),
  })
  rows.forEach((row, i) =>
    row.forEach((cell, j) =>
      sheet.drawText(cell, {
        ...{ x: 140 + i * 16, y: 60 + j * 120, size: 11, font },
        rotate: degrees(90),
      }),
    ),
  )
  await start(page, { file: Array.from(await doc.save()), pages: 4 })
  await button(page, 'Reader').click()
  for (const n of [1, 2, 3])
    await expect(part(page, n)).toContainText(
      'The tower stood by the sea. Its lamp burned all night.',
    )
  await expect(part(page, 4)).toContainText('The stores were counted twice.')
  // The table is shown as a picture, wider than high.
  const table = part(page, 4).locator('figure img')
  await expect(table).toBeVisible()
  const size = await table.evaluate((el: HTMLImageElement) => [el.naturalWidth, el.naturalHeight])
  expect(size[0]).toBeGreaterThan(size[1] * 2)
  if (process.env.TOOL_FILES)
    await page.screenshot({ path: process.env.TOOL_FILES + '/sideways.png' })
})

test('the window itself never scrolls', async ({ page }) => {
  await start(page)
  await page.evaluate(() => {
    document.body.style.minHeight = '3000px'
    document.documentElement.style.overflow = 'auto'
    window.scrollTo(0, 40)
  })
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0)
})
