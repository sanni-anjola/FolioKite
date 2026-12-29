import { test, expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import widgets from '../../crates/engines/tests/data/application.json' with { type: 'json' }
import { look } from './controls'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
/** Open a six-page document, or a two-page form, in a desktop-like bridge. */
async function start(page: Page, form = false) {
  const data = readFileSync(
    form ? 'crates/engines/tests/data/application.pdf' : 'apps/desktop/public/alpine.pdf',
  ).toString('base64')
  await page.addInitScript(
    ({ data, form, widgets }) => {
      const host = window as any
      const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
      host.isTauri = true
      host.saves = []
      host.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (cmd: string, args: any) => {
          if (cmd === 'plugin:event|listen') return 1
          if (cmd === 'pending_pdfs') return 0
          if (cmd === 'pdf_comments') return []
          if (cmd === 'open_pdf')
            return [
              {
                id: 1,
                reader: true,
                name: 'Spread.pdf',
                pages: form ? 2 : 6,
                bytes: bytes.length,
                ...(form && { readOnly: 'Interactive form', fields: widgets }),
              },
            ]
          if (cmd === 'read_range')
            return bytes.slice(args.offset, args.offset + args.length).buffer
          if (cmd === 'save_review' || cmd === 'save_marks' || cmd === 'save_form') {
            host.saves.push(args.review?.edits ?? args.marks ?? args.changes)
            return { name: 'Copy.pdf', bytes: 1000, printId: 2 }
          }
          if (['set_dirty', 'close_pdf'].includes(cmd)) return
          throw Error('Unexpected ' + cmd)
        },
      }
    },
    { data, form, widgets },
  )
  await page.goto('/')
  await page.getByText('Open PDF').click()
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
}
const sheet = (page: Page, n: number) => page.locator('[data-page="' + n + '"]')
const place = (page: Page) =>
  page.locator('.stage').evaluate((el) => [el.scrollTop, el.scrollLeft].map(Math.round))
const saved = (page: Page) => page.evaluate(() => (window as any).saves.at(-1))

for (const [columns, target] of [
  ['Two pages', 2],
  ['Four pages', 4],
] as const) {
  test(columns + ': comments land on the page that was touched', async ({ page }) => {
    await start(page)
    await button(page, 'Comment').click()
    await look(page, columns, ...(target === 2 ? ['Paired'] : []))
    const word = sheet(page, target)
      .locator('.textLayer span')
      .filter({ hasText: target === 2 ? 'First light' : 'Still water' })
    await expect(word).toBeVisible()
    await expect(page.getByLabel('Page number')).toHaveValue('1')
    const before = await place(page)
    const box = (await word.boundingBox())!
    await page.mouse.move(box.x + 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 8 })
    await page.mouse.up()
    await expect(sheet(page, target).locator('.reviewArt rect')).toHaveCount(1)
    expect(await place(page)).toEqual(before)
    const first = (await sheet(page, 1).boundingBox())!
    await page.mouse.click(first.x + 5, first.y + 5)
    await button(page, 'Draw').click()
    const area = (await sheet(page, target).boundingBox())!
    await page.mouse.move(area.x + area.width * 0.3, area.y + area.height * 0.5)
    await page.mouse.down()
    await page.mouse.move(area.x + area.width * 0.6, area.y + area.height * 0.6, { steps: 8 })
    await page.mouse.up()
    await expect(sheet(page, target).locator('.reviewArt polyline')).toHaveCount(1)
    expect(await place(page)).toEqual(before)
    await button(page, 'Save reviewed copy').click()
    await expect(page.getByText('Copy saved', { exact: true })).toBeVisible()
    const edits = await saved(page)
    expect(edits.map((e: any) => [e.kind, e.page])).toEqual([
      ['markup', target],
      ['ink', target],
    ])
    expect(edits[1].points.length).toBeGreaterThan(4)
  })

  test(columns + ': text is placed with one click on any page', async ({ page }) => {
    await start(page)
    await button(page, 'Fill & Sign').click()
    await look(page, columns, ...(target === 2 ? ['Paired'] : []))
    await button(page, 'Text').click()
    await expect(sheet(page, target).locator('.markLayer')).toBeVisible()
    const before = await place(page)
    const area = (await sheet(page, target).boundingBox())!
    await page.mouse.click(area.x + area.width * 0.3, area.y + area.height * 0.3)
    const input = page.getByLabel('Text on page')
    await expect(input).toBeFocused()
    await page.keyboard.type('Zoë')
    await page.keyboard.press('Enter')
    await expect(sheet(page, target).locator('.pageMark')).toHaveCount(1)
    expect(await place(page)).toEqual(before)
    await button(page, 'Save filled copy').click()
    await expect(page.getByText(/1 mark · Copy saved/)).toBeVisible()
    expect((await saved(page)).map((m: any) => [m.text, m.page])).toEqual([['Zoë', target]])
  })
}

test('a form field on the second page of a row takes focus with one click', async ({ page }) => {
  await start(page, true)
  await look(page, 'Two pages', 'Paired')
  const before = await place(page)
  await sheet(page, 2).getByRole('button', { name: 'Fill Full name' }).click()
  const field = sheet(page, 2).locator('[data-field]').first()
  await expect(field).toBeFocused()
  await page.keyboard.type('Zoë')
  await expect(field).toHaveValue('Zoë')
  expect(await place(page)).toEqual(before)
  await button(page, 'Save fillable copy').click()
  await expect(page.getByText('Copy saved', { exact: true })).toBeVisible()
  expect(await saved(page)).toEqual({ 'Full name': ['Zoë'] })
})
