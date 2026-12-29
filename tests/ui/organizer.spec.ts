import { expect, test, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { use } from './controls'

async function desktop(page: Page, count = 6) {
  const pdf = Array.from(readFileSync('apps/desktop/public/alpine.pdf'))
  await page.addInitScript(
    ({ pdf, count }) => {
      const host = window as any
      host.isTauri = true
      host.exports = []
      host.pictures = []
      host.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (cmd: string, args: any) => {
          switch (cmd) {
            case 'plugin:event|listen':
              return 1
            case 'open_pdf':
              if (args.append !== undefined)
                return [{ id: 2, pages: 1, name: 'Photo.png', image: true, bytes: 85000 }]
              return [
                {
                  id: 1,
                  pages: count,
                  name: 'Journal.pdf',
                  bytes: 5_000_000_000,
                  repaired: host.damaged,
                },
              ]
            case 'set_dirty':
            case 'close_pdf':
            case 'release_added':
            case 'layout_images':
              return
            case 'image_page':
            case 'page':
              return Uint8Array.from(pdf).buffer
            case 'export_pages':
              host.exports.push(args)
              return 'Saved output.'
            case 'start_images':
              return true
            case 'write_image': {
              const blob = new Blob([args])
              const result = await createImageBitmap(blob)
              host.pictures.push([args[0], result.width, result.height])
              result.close()
              return
            }
            case 'finish_images':
              return 'Saved images.'
            default:
              throw Error(cmd)
          }
        },
      }
    },
    { pdf, count },
  )
  await page.goto('/')
}
const btn = (page: Page, name: string) =>
  page.getByRole('button', {
    name: /^Select page [0-9]+$/.test(name) ? new RegExp('^' + name + ' ') : name,
    exact: true,
  })
test('rearrange, undo, add a file, extract and split by range', async ({ page }) => {
  await desktop(page)
  const click = (name: string) => btn(page, name).click()
  await page.getByText('Open PDF').click()
  await use(page, 'Rotate pages')
  await click('Rotate right')
  await click('Pages')
  await expect(page.locator('.pageGrid canvas').first()).toHaveCSS('opacity', '1')
  await btn(page, 'Select page 2').dragTo(btn(page, 'Select page 4'))
  await expect(btn(page, 'Select page 4')).toHaveAttribute('aria-pressed', 'true')
  await click('Duplicate selected pages')
  await click('Undo')
  await click('Save PDF')
  await expect(page.getByText('Saved output.')).toBeVisible()
  expect(
    await page.evaluate(() =>
      (window as any).exports[0].groups[0].map((p: any) => [p.page, p.turns]),
    ),
  ).toEqual([
    [1, 1],
    [3, 0],
    [4, 0],
    [2, 0],
    [5, 0],
    [6, 0],
  ])
  await click('Add files')
  await page.getByLabel('Margin').selectOption({ label: '10 mm' })
  await click('Move earlier')
  await click('Extract')
  const field = page.getByLabel('Page ranges')
  await field.fill('0,5')
  await expect(page.getByRole('alert')).toContainText('Choose pages')
  await field.fill('6, 2-1, 2')
  await click('Extract 4 pages')
  await click('Split')
  await click('By range')
  await click('Save 3 PDFs')
  expect(
    await page.evaluate(() => (window as any).exports[1].groups[0].map((p: any) => [p.id, p.page])),
  ).toEqual([
    [2, 1],
    [1, 3],
    [1, 1],
    [1, 3],
  ])
  expect(
    await page.evaluate(() => (window as any).exports[2].groups.map((g: any[]) => g.length)),
  ).toEqual([1, 2, 1])
})
test('bounded gallery and long-distance move on 10,000 pages', async ({ page }) => {
  await desktop(page, 10000)
  await btn(page, 'Merge PDFs').click()
  const jump = page.getByLabel('Jump to page')
  await jump.fill('10000')
  await jump.press('Enter')
  const last = btn(page, 'Select page 10000')
  await expect(last).toBeInViewport()
  expect(await page.locator('.pageGrid canvas').count()).toBeLessThan(30)
  await last.click()
  await page.getByLabel('Move to position').fill('1')
  await btn(page, 'Move').click()
  await expect(btn(page, 'Select page 1')).toBeInViewport()
  await expect(btn(page, 'Select page 1')).toContainText('10000')
  if (process.env.M3_SCREENSHOTS) await page.screenshot({ path: 'tmp/m3/grid.png' })
  await page.setViewportSize({ width: 760, height: 560 })
  await btn(page, 'Split').click()
  await page.getByLabel('Pages per PDF').fill('150')
  await expect(btn(page, 'Save 67 PDFs')).toBeVisible()
  if (process.env.M3_SCREENSHOTS) await page.screenshot({ path: 'tmp/m3/small.png' })
})
test('PDF.js exports real PNG and JPEG at requested resolution, including page rotation', async ({
  page,
}) => {
  await desktop(page)
  await btn(page, 'Merge PDFs').click()
  await btn(page, 'To images').click()
  await btn(page, 'Select page 2').click()
  await page.getByLabel('Resolution').selectOption('150')
  await btn(page, 'Export 1 image').click()
  await expect(page.getByText('Saved images.')).toBeVisible()
  await btn(page, 'Rotate selected pages').click()
  await page.getByLabel('Format').selectOption('jpg')
  await page.getByLabel('Resolution').selectOption('300')
  await btn(page, 'Export 1 image').click()
  await expect(page.getByText('Saved images.')).toBeVisible()
  const [a, b] = await page.evaluate(() => (window as any).pictures)
  expect(a[0]).toBe(137)
  expect(b[0]).toBe(255)
  expect(Math.abs(b[1] - 2 * a[2])).toBeLessThan(2)
  expect(Math.abs(b[2] - 2 * a[1])).toBeLessThan(2)
})

test('late native progress cannot block the next job', async ({ page }) => {
  await desktop(page)
  await btn(page, 'Merge PDFs').click()
  await btn(page, 'Save PDF').click()
  await expect(page.getByText('Saved output.')).toBeVisible()
  await page.evaluate(() => {
    ;(window as any).exports[0].progress.onmessage('Late native progress')
  })
  await expect(page.locator('.scrim')).toHaveCount(0)
  await btn(page, 'Split').click()
  await expect(btn(page, 'Save 6 PDFs')).toBeVisible()
})
// The desktop dialog plugin replaces confirm with a function returning a promise.
test('Cancel keeps organizer edits for both the button and Escape', async ({ page }) => {
  await desktop(page)
  await page.evaluate(() => {
    const host = window as any
    host.asked = 0
    host.answer = false
    host.confirm = async () => (host.asked++, host.answer)
  })
  await page.getByText('Open PDF').click()
  await btn(page, 'Pages').click()
  await btn(page, 'Select page 1').click()
  await btn(page, 'Remove selected pages').click()
  await expect(btn(page, 'Select page 6')).toHaveCount(0)
  await btn(page, 'Back to editor').click()
  await expect.poll(() => page.evaluate(() => (window as any).asked)).toBe(1)
  await expect(btn(page, 'Select page 5')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect.poll(() => page.evaluate(() => (window as any).asked)).toBe(2)
  await expect(btn(page, 'Select page 5')).toBeVisible()
  await page.evaluate(() => ((window as any).answer = true))
  await btn(page, 'Back to editor').click()
  await expect(btn(page, 'Pages')).toHaveAttribute('aria-pressed', 'false')
})
test('a recovered file asks people to check its pages', async ({ page }) => {
  await desktop(page)
  await page.evaluate(() => ((window as any).damaged = true))
  await page.getByText('Open PDF').click()
  await expect(page.getByRole('alert')).toContainText('Journal.pdf was damaged')
})

test('the search for tools opens from Pages, ready to type', async ({ page }) => {
  await desktop(page)
  await page.getByText('Open PDF').click()
  await btn(page, 'Pages').click()
  await expect(btn(page, 'Select page 1')).toBeVisible()
  await page.keyboard.press('ControlOrMeta+k')
  await expect(page.getByLabel('Search tools')).toBeFocused()
  await btn(page, 'Pages').click()
  await btn(page, 'Tools').click()
  await expect(page.getByRole('region', { name: 'Tools', exact: true })).toBeVisible()
  await expect(page.getByLabel('Search tools')).not.toBeFocused()
})
