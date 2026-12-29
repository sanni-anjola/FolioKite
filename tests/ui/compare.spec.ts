import { test, expect, type Page } from '@playwright/test'
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'
import { diff } from '../../packages/ui/src/difference'
import { flaws, use } from './controls'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const view = (page: Page) => page.getByRole('region', { name: 'Compare files' })
const changes = (page: Page) => view(page).locator('aside li button')

test('finds the shortest differences and never loses a word', () => {
  // The same numbers on every run.
  let seed = 7
  const random = (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n)
  }
  for (let round = 0; round < 1500; round++) {
    const vary = 2 + random(9)
    const a = Array.from({ length: random(24) }, () => 'w' + random(vary))
    const b = random(4)
      ? a.flatMap((w) => (random(5) ? [w] : random(2) ? [] : ['w' + random(vary), w]))
      : Array.from({ length: random(24) }, () => 'w' + random(vary))
    const { equal, hunks } = diff(a, b)
    for (const [i, j] of equal) if (a[i] !== b[j]) throw Error('not equal')
    for (let k = 1; k < equal.length; k++) {
      if (equal[k][0] <= equal[k - 1][0] || equal[k][1] <= equal[k - 1][1]) throw Error('order')
    }
    const table = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0))
    for (let i = 1; i <= a.length; i++)
      for (let j = 1; j <= b.length; j++)
        table[i][j] =
          a[i - 1] === b[j - 1]
            ? table[i - 1][j - 1] + 1
            : Math.max(table[i - 1][j], table[i][j - 1])
    expect(equal.length).toBe(table[a.length][b.length])
    // Putting the changes into the first side gives the second one.
    const built: string[] = []
    let i = 0
    for (const h of hunks) {
      built.push(...a.slice(i, h.a[0]), ...b.slice(h.b[0], h.b[1]))
      i = h.a[1]
    }
    expect([...built, ...a.slice(i)]).toEqual(b)
  }
  // A long book with a few edits, and two books with nothing in common.
  const book = Array.from({ length: 120_000 }, () => 'w' + random(4000))
  const edited = [...book]
  edited.splice(90_000, 3, 'new', 'words')
  edited.splice(20_000, 0, ...Array.from({ length: 700 }, () => 'n' + random(300)))
  const began = Date.now()
  expect(diff(book, edited).hunks).toHaveLength(2)
  // The same form over and over, with one long addition.
  const form = Array.from({ length: 30_000 }, (_, i) => 'f' + (i % 90))
  const filled = [...form]
  filled.splice(4000, 0, ...Array.from({ length: 900 }, (_, i) => 'z' + i))
  const kept = diff(form, filled).equal.length
  expect(kept).toBeGreaterThan(form.length * 0.95)
  const strange = diff(
    book,
    Array.from({ length: 120_000 }, () => 'x' + random(4000)),
  )
  expect(strange.hunks).toHaveLength(1)
  diff(
    book,
    Array.from({ length: 120_000 }, () => 'w' + random(4000)),
  )
  expect(Date.now() - began).toBeLessThan(6000)
})

const story = (n: number) =>
  Array.from(
    { length: 60 },
    (_, i) => `Section ${n} sentence ${i} speaks of harbor number ${(i * 37 + n * 11) % 211}.`,
  ).join(' ')

/** The same contract twice. Text flows on, so one new sentence moves the rest. */
async function contract(edit?: 'text' | 'picture' | 'pages') {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  let text = [1, 2, 3].map(story).join(' ')
  if (edit === 'text') {
    text = text
      .replace(
        'sentence 5 speaks',
        'sentence 5 speaks. A brand new paragraph stands right here. It speaks',
      )
      .replace('Section 2 sentence 9 speaks', 'Section 2 sentence 9 whispers')
      .replace('Section 3 sentence 20 speaks of harbor number 140. ', '')
  }
  const words = text.split(' ')
  const pages: string[][] = [[]]
  let line = ''
  for (const word of words) {
    if (font.widthOfTextAtSize(line + ' ' + word, 11) > 330) {
      if (pages.at(-1)!.push(line) === 24) pages.push([])
      line = word
    } else line += (line && ' ') + word
  }
  pages.at(-1)!.push(line)
  pages.forEach((lines, i) => {
    const sheet = doc.addPage([420, 595])
    lines.forEach((words, k) => sheet.drawText(words, { x: 45, y: 510 - k * 16, size: 11, font }))
    sheet.drawText('Harbor contract', { x: 45, y: 565, size: 9, font })
    sheet.drawText(`Page ${i + 1} of ${pages.length}`, { x: 180, y: 22, size: 9, font })
    sheet.drawRectangle({
      x: 330,
      y: 30,
      width: 50,
      height: 60,
      color: edit === 'picture' && i === 1 ? rgb(0.8, 0.2, 0.2) : rgb(0.2, 0.5, 0.8),
    })
  })
  // Scans at the end, without any words.
  const shades = edit === 'pages' ? [0.1, 0.5, 0.9] : [0.1, 0.9]
  for (const shade of shades) {
    const sheet = doc.addPage([420, 595])
    sheet.drawRectangle({
      x: 30,
      y: 30 + shade * 200,
      width: 360,
      height: 300,
      color: rgb(shade, 0.3, 1 - shade),
    })
  }
  return Array.from(await doc.save())
}

async function start(page: Page, edit?: 'text' | 'picture' | 'pages') {
  const files = [await contract(), await contract(edit)]
  const count = await Promise.all(
    files.map(async (f) => (await PDFDocument.load(Uint8Array.from(f))).getPageCount()),
  )
  await page.addInitScript(
    ([files, count]: any) => {
      const host = window as any
      host.isTauri = true
      host.opened = 0
      host.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (cmd: string, args: any) => {
          switch (cmd) {
            case 'plugin:event|listen':
              return 1
            case 'pending_pdfs':
              return 0
            case 'open_pdf': {
              const at = host.opened++
              if (host.cancel) return null
              return [
                {
                  id: at + 1,
                  name: ['Old.pdf', 'New.pdf'][at],
                  reader: true,
                  pages: count[at],
                  bytes: files[at].length,
                },
              ]
            }
            case 'read_range':
              return Uint8Array.from(
                files[args.id - 1].slice(args.offset, args.offset + args.length),
              ).buffer
            case 'set_dirty':
            case 'close_pdf':
              return
            default:
              throw Error(cmd)
          }
        },
      }
    },
    [files, count],
  )
  await page.goto('/')
  await page.getByText('Open PDF').click()
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
  await use(page, 'Compare files')
  await view(page)
    .getByRole('button', { name: /Choose a file/ })
    .click()
  // The other file opens behind, and people stay where they are.
  await expect(page.getByRole('navigation', { name: 'Open files' })).toContainText('New.pdf')
  await expect(view(page)).toBeVisible()
  await expect(view(page).locator('.compareStage')).toHaveCount(0, { timeout: 12_000 })
}

test('lists only what changed, also when the text moves to other pages', async ({ page }) => {
  await start(page, 'text')
  await expect(changes(page)).toHaveCount(3)
  await expect(changes(page).nth(0)).toContainText('Added')
  await expect(changes(page).nth(0).locator('ins')).toContainText(
    'A brand new paragraph stands right here.',
  )
  await expect(changes(page).nth(1).locator('del')).toHaveText('speaks')
  await expect(changes(page).nth(1).locator('ins')).toHaveText('whispers')
  await expect(changes(page).nth(2)).toContainText('Removed')
  await expect(view(page)).toContainText('the text moved, so pictures there are not compared')

  await button(page, 'Next change').click()
  await expect(changes(page).nth(0)).toHaveAttribute('aria-current', 'true')
  await page.keyboard.press('n')
  await expect(changes(page).nth(1)).toHaveAttribute('aria-current', 'true')
  const panes = view(page).locator('.comparePane')
  // The mark covers the changed word on both sides.
  for (const [pane, word] of [
    [0, 'speaks'],
    [1, 'whispers'],
  ] as const) {
    const mark = panes.nth(pane).locator('[data-chosen]')
    await expect(mark).toHaveCount(1)
    await expect(mark).toBeInViewport()
    const width =
      (await mark.boundingBox())!.width /
      (await panes.nth(pane).locator('canvas').boundingBox())!.width
    expect(width).toBeGreaterThan(word === 'speaks' ? 0.06 : 0.07)
    expect(width).toBeLessThan(0.13)
  }
  if (process.env.TOOL_FILES)
    await page.screenshot({ path: process.env.TOOL_FILES + '/compare.png' })
  expect(await flaws(page, '.compareView')).toEqual([])
  await button(page, 'Swap sides').click()
  await expect(changes(page).nth(0)).toContainText('Removed')
  await expect(panes.nth(0)).toContainText('New.pdf')
  await page.keyboard.press('Escape')
  await expect(view(page)).toHaveCount(0)
})

test('finds a changed picture and says when nothing changed', async ({ page }) => {
  await start(page, 'picture')
  await expect(changes(page)).toHaveCount(1)
  await expect(changes(page)).toContainText('Looks different')
  await expect(changes(page)).toContainText('Page 2')
  await changes(page).click()
  const pane = view(page).locator('.comparePane').first()
  const mark = (await pane.locator('[data-chosen]').boundingBox())!
  const canvas = (await pane.locator('canvas').boundingBox())!
  expect((mark.x - canvas.x) / canvas.width).toBeCloseTo(330 / 420, 1)
  expect(mark.width / canvas.width).toBeCloseTo(50 / 420, 1)
})

test('says when two files are the same', async ({ page }) => {
  await start(page)
  await expect(view(page)).toContainText('No differences found')
  await expect(changes(page)).toHaveCount(0)
})

test('finds a page without text that was put in between', async ({ page }) => {
  await start(page, 'pages')
  await expect(changes(page)).toHaveCount(1)
  await expect(changes(page)).toContainText('Added')
  await expect(changes(page)).toContainText('A page without text')
  // Closing the other file ends the comparison and keeps this one.
  await page
    .getByRole('navigation', { name: 'Open files' })
    .getByRole('button', { name: 'Close New.pdf' })
    .click()
  await expect(view(page)).toContainText('The other file was closed.')
})
