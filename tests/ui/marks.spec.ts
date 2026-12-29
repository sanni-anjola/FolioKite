import { test, expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { look } from './controls'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
async function start(page: Page, large = false) {
  const data = readFileSync('crates/engines/tests/data/registration.pdf').toString('base64')
  await page.addInitScript(
    ({ data, large }) => {
      const host = window as any
      host.isTauri = true
      host.saves = []
      host.pages = []
      const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
      host.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (cmd: string, args: any) => {
          if (cmd === 'plugin:event|listen') return 1
          if (cmd === 'pending_pdfs') return 0
          if (cmd === 'open_pdf')
            return [
              {
                id: 15,
                reader: true,
                name: 'Workshop registration.pdf',
                pages: large ? 10000 : 2,
                bytes: large ? 1_053_132_225 : bytes.length,
              },
            ]
          if (cmd === 'read_range') {
            if (large) throw Error('Large document sent to the renderer')
            return bytes.slice(args.offset, args.offset + args.length).buffer
          }
          if (cmd === 'page') {
            host.pages.push([args.id, args.number])
            return bytes.slice().buffer
          }
          if (cmd === 'save_marks') {
            host.saves.push(args.marks)
            if (host.saves.length === 1) return null
            return { name: 'Registration-filled.pdf', bytes: 1000, printId: 42 }
          }
          if (cmd === 'print_reader') {
            host.printed = true
            return
          }
          if (['set_dirty', 'close_pdf'].includes(cmd)) return
          throw Error('Unexpected ' + cmd)
        },
      }
    },
    { data, large },
  )
  await page.goto('/')
  await page.getByText('Open PDF').click()
  await button(page, 'Fill & Sign').click()
  await expect(page.locator('.mat .markLayer')).toBeVisible()
}

async function place(page: Page, x: number, y: number) {
  const b = (await page.locator('.mat .markLayer').boundingBox())!
  await page.mouse.click(b.x + (x * b.width) / 540, b.y + (y * b.height) / 680)
}

test('type on a scan, draw and move a signature, save and print the correct copy', async ({
  page,
}) => {
  await start(page)
  await place(page, 42, 242)
  const input = page.getByLabel('Text on page')
  await expect(input).toBeFocused()
  await input.fill('Zoë River')
  await input.press('Enter')
  await button(page, 'Tick').click()
  await place(page, 46, 394)
  await button(page, 'Date').click()
  await place(page, 42, 601)
  await button(page, 'Signature').click()
  const dialog = page.getByRole('dialog', { name: 'Add visible signature' })
  await expect(dialog).toContainText('doesn’t verify')
  const pad = (await dialog.locator('svg[aria-label="Draw signature"]').boundingBox())!
  await page.mouse.move(pad.x + 50, pad.y + 110)
  await page.mouse.down()
  for (const [x, y] of [
    [150, 32],
    [77, 118],
    [167, 76],
    [155, 104],
    [232, 51],
    [172, 113],
    [292, 70],
    [272, 99],
    [357, 73],
  ])
    await page.mouse.move(pad.x + x, pad.y + y, { steps: 5 })
  await page.mouse.up()
  if (process.env.M9_SHOTS) await page.screenshot({ path: 'tmp/m9/draw.png' })
  await button(page, 'Place signature').click()
  await place(page, 119, 490)
  const signature = page.locator('.pageMark[aria-label="Visible signature"]')
  await expect(signature).toHaveCount(1)
  const b = (await signature.boundingBox())!
  await page.mouse.move(b.x + 5, b.y + 5)
  await page.mouse.down()
  await page.mouse.move(b.x + 25, b.y + 5, { steps: 6 })
  await page.mouse.up()
  await expect.poll(async () => (await signature.boundingBox())!.x).toBeCloseTo(b.x + 20, 0)
  await button(page, 'Make larger').click()
  expect((await signature.boundingBox())!.width).toBeGreaterThan(b.width)
  await button(page, 'Duplicate').click()
  await expect(signature).toHaveCount(2)
  await button(page, 'Delete').click()
  await button(page, 'Undo mark').click()
  await expect(signature).toHaveCount(2)
  await button(page, 'Undo mark').click()
  await expect(signature).toHaveCount(1)
  await button(page, 'Zoom in').click()
  await expect(page.locator('.pageMark')).toHaveCount(4)
  if (process.env.M9_SHOTS) await page.screenshot({ path: 'tmp/m9/filled.png' })
  await button(page, 'Read').click()
  await expect(button(page, 'Print')).toBeDisabled()
  await button(page, 'Save filled copy').click()
  await expect(page.getByText(/4 marks · Unsaved/)).toBeVisible()
  await button(page, 'Save filled copy').click()
  await expect(page.getByText(/4 marks · Copy saved/)).toBeVisible()
  const [a, bis] = await page.evaluate(() => (window as any).saves)
  expect(a).toEqual(bis)
  expect(a[0].text).toBe('Zoë River')
  expect(a[0].x).toBeCloseTo(42, -1)
  expect(a[3].kind).toBe('ink')
  await button(page, 'Print').click()
  await button(page, 'Continue to print').click()
  await expect.poll(() => page.evaluate(() => (window as any).printed)).toBe(true)
  expect(await page.evaluate(() => (window as any).pages)).toContainEqual([42, 2])
})

test('type initials, import an image and jump between distant pages without storing artwork', async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 640 })
  await start(page, true)
  await button(page, 'Initials').click()
  await page.getByLabel('Your initials').fill('ZX')
  await button(page, 'Place initials').click()
  await place(page, 119, 480)
  await button(page, 'Place again').click()
  await page.keyboard.press('End')
  await expect(page.getByLabel('Page number')).toHaveValue('10000')
  await expect(page.locator('.pageMark')).toHaveCount(0)
  await place(page, 180, 290)
  await expect(page.locator('.pageMark')).toHaveCount(1)
  await button(page, 'Signature').click()
  await button(page, 'Import').click()
  await page
    .getByLabel('Choose signature image')
    .setInputFiles('apps/desktop/src-tauri/ocr-test.png')
  await expect(page.getByAltText('Signature preview')).toBeVisible()
  await button(page, 'Place signature').click()
  await place(page, 120, 489)
  await button(page, 'Cross').click()
  await place(page, 46, 394)
  await page.keyboard.press('Home')
  await expect(page.locator('.pageMark img')).toHaveCount(1)
  await button(page, 'Save filled copy').click()
  const [marks] = await page.evaluate(() => (window as any).saves)
  expect(marks.map((m: any) => m.page)).toEqual([1, 10000, 10000, 10000])
  expect(marks[0].png).toBeTruthy()
  expect(marks[1].png).toBe(marks[0].png)
  expect(await page.evaluate(() => (window as any).pages.length)).toBeLessThan(40)
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(
    'iVBOR',
  )
})

test('view rotation and zoom keep marks attached to their page and text stays editable', async ({
  page,
}) => {
  await start(page)
  await look(page, 'Rotate view')
  await button(page, 'Text').click()
  const layer = page.locator('.mat .markLayer')
  const box = (await layer.boundingBox())!
  await page.mouse.click(box.x + box.width * 0.3, box.y + box.height * 0.4)
  const input = page.getByLabel('Text on page')
  await input.fill('Sample')
  await input.press('Enter')
  const mark = page.locator('.pageMark')
  const before = (await mark.boundingBox())!
  await look(page, 'Rotate view')
  const after = (await mark.boundingBox())!
  expect(after.height).toBeGreaterThan(after.width)
  for (let i = 0; i < 3; i++) await look(page, 'Rotate view')
  const restored = (await mark.boundingBox())!
  expect(restored.x).toBeCloseTo(before.x)
  expect(restored.y).toBeCloseTo(before.y)
  await button(page, 'Edit text').click()
  await input.fill('Updated')
  await input.press('Enter')
  await page.keyboard.press('Control+z')
  await expect(mark).toHaveText('Sample')
  await button(page, 'Save filled copy').click()
  const [[entry]] = await page.evaluate(() => (window as any).saves)
  expect(entry.turns).toEqual(1)
  expect(entry.x).toBeCloseTo(204, -1)
})
