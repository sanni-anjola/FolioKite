import { test, expect, type Page } from '@playwright/test'
import { PDFDocument } from 'pdf-lib'
import { look, use } from './controls'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const portrait: [number, number] = [612, 792]
const sizes: [number, number][] = [
  portrait,
  [820, 500],
  portrait,
  [300, 400],
  portrait,
  [500, 1400],
  [820, 500],
  portrait,
  portrait,
]
async function open(page: Page, pages = sizes) {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const doc = await PDFDocument.create()
  pages.forEach((size, i) => {
    const sheet = doc.addPage(size)
    sheet.drawText('Part ' + (i + 1), { x: 40, y: size[1] - 80, size: 30 })
  })
  const buffer = Buffer.from(await doc.save())
  await page.goto('/')
  const pick = page.waitForEvent('filechooser')
  await page.getByText('Open PDF').click()
  await (await pick).setFiles({ name: 'Mixed.pdf', mimeType: 'application/pdf', buffer })
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
  return errors
}
const sheet = (page: Page, n: number) => page.locator('[data-page="' + n + '"]')
const box = async (page: Page, n: number) => (await sheet(page, n).boundingBox())!
const stage = async (page: Page) => (await page.locator('.stage').boundingBox())!
async function goTo(page: Page, n: number) {
  const input = page.getByLabel('Page number')
  await input.fill(String(n))
  await input.press('Enter')
  await expect(sheet(page, n).locator('canvas')).toHaveCSS('opacity', '1')
}

test('the current page stays in place through every change of view', async ({ page }) => {
  const errors = await open(page)
  const number = page.getByLabel('Page number')
  await goTo(page, 5)
  const here = async (what: string) => {
    // Late scroll events are what used to move the reader away.
    await page.waitForTimeout(120)
    await expect(number, what).toHaveValue('5')
    await expect(sheet(page, 5), what).toBeInViewport()
  }
  for (const name of [
    'Fit width',
    'Fit height',
    'Actual size',
    'Two pages',
    'Paired',
    'On its own',
    'Fit page',
    'Four pages',
    'Page by page',
    'Two pages',
    'One page',
    'Fit width',
    'Continuous',
    'Rotate view',
    'Fit page',
  ]) {
    await look(page, name)
    await here(name)
  }
  await button(page, 'Page thumbnails').click()
  await here('closing the panel')
  await page.setViewportSize({ width: 800, height: 600 })
  await here('a smaller window')
  await page.setViewportSize({ width: 1500, height: 950 })
  await here('a larger window')
  for (let i = 0; i < 4; i++) await button(page, 'Zoom in').click()
  await here('zooming in')
  for (let i = 0; i < 9; i++) await button(page, 'Zoom out').click()
  await here('zooming out')
  expect(errors).toEqual([])
})

test('zoom is a real size, stays centred and redraws the page sharply', async ({ page }) => {
  await open(page)
  await look(page, 'Actual size')
  // 612 points are 8.5 inches, or 816 CSS pixels.
  await expect.poll(async () => (await box(page, 1)).width).toBeCloseTo(816, 0)
  await expect(page.locator('.percent')).toHaveText('100%')
  await page.keyboard.press('Control+=')
  await expect(page.locator('.percent')).toHaveText('110%')
  await page.keyboard.press('Control+-')
  await page.keyboard.press('Control+-')
  await expect(page.locator('.percent')).toHaveText('90%')
  await page.locator('.percent').click()
  const percent = page.getByLabel('Zoom percent')
  await percent.fill('200')
  await percent.press('Enter')
  await expect(page.locator('.percent')).toHaveText('200%')
  const area = await stage(page)
  const large = await box(page, 1)
  expect(large.x + large.width / 2).toBeCloseTo(area.x + area.width / 2, -1)
  const drawn = () =>
    sheet(page, 1)
      .locator('canvas')
      .evaluate((el: HTMLCanvasElement) => el.width)
  await expect.poll(drawn).toBeGreaterThanOrEqual(1632)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: 'View' })).toHaveCount(0)
  await page.keyboard.press('Control+0')
  await expect.poll(async () => (await box(page, 1)).height).toBeLessThan(area.height)
})

test('a pinch keeps the point under the pointer', async ({ page }) => {
  await open(page)
  await look(page, 'Fit width')
  const word = page.locator('.textLayer span').filter({ hasText: 'Part 1' })
  await expect(word).toBeVisible()
  const before = (await word.boundingBox())!
  await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2)
  await page.keyboard.down('Control')
  for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -8)
  await page.keyboard.up('Control')
  await expect
    .poll(async () => (await word.boundingBox())!.width)
    .toBeGreaterThan(before.width * 1.4)
  const after = (await word.boundingBox())!
  expect(Math.abs(after.x + after.width / 2 - before.x - before.width / 2)).toBeLessThan(4)
  expect(Math.abs(after.y + after.height / 2 - before.y - before.height / 2)).toBeLessThan(4)
})

test('two pages face each other like a book and four sit in a row', async ({ page }) => {
  await open(page)
  await look(page, 'Two pages')
  const [cover, left, right] = [await box(page, 1), await box(page, 2), await box(page, 3)]
  const area = await stage(page)
  expect(cover.x).toBeGreaterThan(area.x + area.width / 2 - 1)
  expect(left.x + left.width).toBeLessThan(right.x)
  expect(right.x - left.x - left.width).toBeLessThan(20)
  await button(page, 'Next page').click()
  await expect(page.getByLabel('Page number')).toHaveValue('2')
  await button(page, 'Next page').click()
  await expect(page.getByLabel('Page number')).toHaveValue('4')
  await look(page, 'Paired')
  expect((await box(page, 3)).x).toBeLessThan((await box(page, 4)).x)
  await look(page, 'Four pages')
  await goTo(page, 1)
  const row = await Promise.all([1, 2, 3, 4].map((n) => box(page, n)))
  for (let i = 1; i < 4; i++) expect(row[i].x).toBeGreaterThan(row[i - 1].x + row[i - 1].width)
  // Small rows at the end of the document can still become current.
  await page.locator('.stage').hover()
  await page.mouse.wheel(0, 9000)
  await expect(page.getByLabel('Page number')).toHaveValue('9')
  await expect(button(page, 'Next page')).toBeDisabled()
  // Rotating names the page that was clicked, not just the first of the row.
  await goTo(page, 5)
  await use(page, 'Rotate pages')
  await sheet(page, 7).click()
  await button(page, 'Rotate right').click()
  await expect(sheet(page, 7).locator('canvas')).toHaveCSS('transform', 'matrix(0, 1, -1, 0, 0, 0)')
  await expect(sheet(page, 5).locator('canvas')).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)')
})

test('page by page turns with keys, buttons and the wheel at an edge', async ({ page }) => {
  await open(page)
  await look(page, 'Page by page')
  const number = page.getByLabel('Page number')
  await expect(page.locator('.pageSlot')).toHaveCount(1)
  await page.keyboard.press('Space')
  await expect(number).toHaveValue('2')
  await page.keyboard.press('ArrowRight')
  await expect(number).toHaveValue('3')
  await look(page, 'Fit width')
  await page.locator('.stage').hover()
  const top = () => page.locator('.stage').evaluate((el) => el.scrollTop)
  await page.mouse.wheel(0, 5000)
  await expect.poll(top).toBeGreaterThan(100)
  await expect(number).toHaveValue('3')
  await page.waitForTimeout(250)
  await page.mouse.wheel(0, 100)
  await expect(number).toHaveValue('4')
  await expect(page.locator('.pageSlot')).toHaveCount(1)
  // Going back arrives at the end of the page before.
  await page.waitForTimeout(250)
  await page.mouse.wheel(0, -5000)
  await page.waitForTimeout(250)
  await page.mouse.wheel(0, -100)
  await expect(number).toHaveValue('3')
  expect(await top()).toBeGreaterThan(100)
})

test('keys scroll from the start, small pages sit close together, Escape never closes', async ({
  page,
}) => {
  await open(page)
  const top = () => page.locator('.stage').evaluate((el) => el.scrollTop)
  await page.keyboard.press('ArrowDown')
  await expect.poll(top).toBeGreaterThan(50)
  await look(page, 'Fit width')
  await goTo(page, 2)
  await expect(sheet(page, 3)).toBeInViewport()
  const [wide, next] = [await box(page, 2), await box(page, 3)]
  expect(next.y - wide.y - wide.height).toBeCloseTo(20, 0)
  await use(page, 'Rotate pages')
  await page.keyboard.press('Escape')
  await expect(button(page, 'Rotate right')).toHaveCount(0)
  await button(page, 'Tools').click()
  await page.getByLabel('Search tools').fill('nothing like this')
  await expect(page.getByText(/No tool matches/)).toBeVisible()
  for (let i = 0; i < 4; i++) await page.keyboard.press('Escape')
  await page.keyboard.press('r')
  await expect(page.locator('.mat canvas')).toHaveCSS('transform', 'matrix(0, 1, -1, 0, 0, 0)')
  await expect(page.getByText('Mixed.pdf')).toBeVisible()
  await expect(page.locator('.unsavedDot')).toHaveCount(0)
})

test('full screen hides the frame and gives it back', async ({ page }) => {
  await open(page)
  await goTo(page, 3)
  const before = await stage(page)
  await page.locator('.percent').click()
  await button(page, 'Full screen').click()
  await expect(page.locator('.readerHeader')).toHaveCount(0)
  await expect(page.locator('.rail')).toHaveCount(0)
  await expect.poll(async () => (await stage(page)).width).toBeGreaterThan(before.width + 200)
  await expect(page.getByLabel('Page number')).toHaveValue('3')
  await button(page, 'Next page').click()
  await button(page, 'Exit full screen').click()
  await expect(page.locator('.readerHeader')).toBeVisible()
  await expect(page.getByLabel('Page number')).toHaveValue('4')
})
