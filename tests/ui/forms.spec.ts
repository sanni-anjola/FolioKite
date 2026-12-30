import { test, expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import widgets from '../../crates/engines/tests/data/application.json'
import { PDFDocument } from 'pdf-lib'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
async function start(page: Page, large = false) {
  const bytes = readFileSync('crates/engines/tests/data/application.pdf')
  const parts = []
  for (let i = 0; i < 2; i++) {
    const doc = await PDFDocument.load(bytes)
    doc.removePage(1 - i)
    parts.push(Array.from(await doc.save()))
  }
  await page.addInitScript(
    ({ data, widgets, large, parts }) => {
      const host = window as any
      host.isTauri = true
      host.saves = []
      host.pages = []
      const pages = large ? 10000 : 2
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
                readOnly: 'Interactive form',
                fields: widgets.map((w) => ({ ...w, page: w.page === 1 ? 1 : pages })),
                name: 'Membership application.pdf',
                pages,
                bytes: large ? 1_053_132_225 : data.length,
              },
            ]
          if (cmd === 'read_range') {
            if (large) throw Error('Large document sent to the renderer')
            return Uint8Array.from(data.slice(args.offset, args.offset + args.length)).buffer
          }
          if (cmd === 'page') {
            host.pages.push([args.id, args.number])
            return Uint8Array.from(parts[args.number === pages ? 1 : 0]).buffer
          }
          if (cmd === 'save_form') {
            host.saves.push(args.changes)
            if (host.saves.length === 1) return null
            return { name: 'Application-filled.pdf', bytes: 1000, printId: 42 }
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
    { data: Array.from(bytes), widgets, large, parts },
  )
  await page.goto('/')
  await page.getByText('Open PDF').click()
  await button(page, 'Fill form').click()
}

test('fill, navigate, undo, cancel save and print the correct copy', async ({ page }) => {
  await start(page)
  const name = page.locator('[data-field="0"]')
  await expect(name).toBeFocused()
  await expect(page.getByLabel('Member code')).toBeDisabled()
  await name.fill('Zoë García')
  await name.press('Tab')
  await expect(page.locator('[data-field="1"]')).toBeFocused()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Space')
  await expect(page.getByRole('radio', { name: 'Plan · Monthly' })).toBeChecked()
  await page.getByLabel('Region').selectOption('South')
  await page.getByLabel('Interests').selectOption(['Reading', 'Outdoors'])
  const about = page.getByLabel('About', { exact: true })
  await about.fill('Line one\nLine two')
  await about.press('Shift+Tab')
  await expect(page.getByLabel('Interests')).toBeFocused()
  if (process.env.M8_SHOTS) await page.screenshot({ path: 'tmp/m8/fields.png' })
  await page.getByRole('button', { name: /Next required field/ }).click()
  await expect(page.getByLabel('Agreement')).toBeFocused()
  await page.keyboard.press('Space')
  await expect(page.getByText('No required fields left')).toBeVisible()
  const repeated = page.locator('[data-field="7"]')
  await expect(repeated).toHaveValue('Zoë García')
  await repeated.fill('new value')
  await button(page, 'Undo').click()
  await expect(repeated).toHaveValue('Zoë García')
  await expect(button(page, 'Print')).toBeDisabled()
  await repeated.press('Control+s')
  await expect(page.getByText('Unsaved changes')).toBeVisible()
  await button(page, 'Save fillable copy').click()
  await expect(page.getByText('Copy saved', { exact: true })).toBeVisible()
  const edits = {
    'Full name': ['Zoë García'],
    Plan: ['/1'],
    Region: ['South'],
    Interests: ['Reading', 'Outdoors'],
    About: ['Line one\nLine two'],
    Agreement: ['/Yes'],
  }
  expect(await page.evaluate(() => (window as any).saves)).toEqual([edits, edits])
  await button(page, 'Print').click()
  await button(page, 'Continue to print').click()
  await expect.poll(() => page.evaluate(() => (window as any).printed)).toBe(true)
  expect(await page.evaluate(() => (window as any).pages)).toContainEqual([42, 2])
})
test('fields survive distant jumps, single page recycling and compact windows', async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 640 })
  await start(page, true)
  const first = page.locator('[data-field="0"]')
  await first.fill('Original')
  await page.getByRole('button', { name: /Next required field/ }).click()
  await expect(page.getByLabel('Agreement')).toBeFocused()
  await expect(first).toHaveCount(0)
  const second = page.locator('[data-field="7"]')
  await expect(second).toHaveValue('Original')
  await second.fill('Updated')
  if (process.env.M8_SHOTS) await page.screenshot({ path: 'tmp/m8/compact.png' })
  await second.press('Shift+Tab')
  await expect(page.getByLabel('About', { exact: true })).toBeFocused()
  await expect(first).toHaveValue('Updated')
  await page.keyboard.press('Control+z')
  await expect(second).toHaveValue('Original')
  expect(await page.evaluate(() => (window as any).pages.length)).toBeLessThan(35)
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(
    'Updated',
  )
})

test('the fields stand beside the form and lead to their place on the page', async ({ page }) => {
  await start(page)
  const panel = page.getByRole('region', { name: 'Fill in the form' })
  const left = page.getByRole('button', { name: /required left/ })
  const count = Number((await left.innerText()).split(' ')[0])
  await expect(panel).toContainText(count + ' still to do')
  const first = panel.getByRole('button', { name: /Required$/ }).first()
  await first.click()
  const field = page.locator('.pdfField:focus')
  await expect(field).toHaveCount(1)
  await page.keyboard.type('Ada')
  await expect(panel).toContainText(count - 1 + ' still to do')
  await expect(panel.locator('.done').first()).toBeVisible()
})
