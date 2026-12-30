import { test, expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { flaws, look, saveChanges, use } from './controls'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
async function start(page: Page, large = false) {
  const data = readFileSync(
    large ? 'crates/engines/tests/data/registration.pdf' : 'apps/desktop/public/alpine.pdf',
  ).toString('base64')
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
                name: large ? 'Workshop registration.pdf' : 'Alpine Journal.pdf',
                pages: large ? 10000 : 6,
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
          if (cmd === 'pdf_comments')
            return large
              ? [
                  {
                    page: 10000,
                    index: 2,
                    label: 'Note',
                    rect: [62, 120, 80, 138],
                    text: 'Earlier comment',
                    author: 'Reader',
                    editable: true,
                  },
                ]
              : []
          if (cmd === 'save_copy') {
            host.saves.push(args.changes.review)
            ;(host.copies ??= []).push({ changes: args.changes, plan: args.plan })
            if (host.saves.length === 1) return null
            return { name: 'Registration-reviewed.pdf', bytes: 1000, printId: 42 }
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
  await button(page, 'Comment').click()
  await expect(page.locator('.mat .reviewLayer')).toBeVisible()
}

async function layer(page: Page) {
  return (await page.locator('.mat .reviewLayer').boundingBox())!
}
async function drag(page: Page) {
  const box = await layer(page)
  await page.mouse.move(box.x + 0.23 * box.width, box.y + 0.36 * box.height)
  await page.mouse.down()
  await page.mouse.move(box.x + 0.55 * box.width, box.y + 0.41 * box.height, { steps: 10 })
  await page.mouse.up()
}
test('wrapped highlights, comments, rotation, ink and print from saved copy', async ({ page }) => {
  await start(page)
  const first = page.locator('.mat .textLayer span').filter({ hasText: 'Alpine Journal' }).first()
  const last = page.locator('.mat .textLayer span').filter({ hasText: 'Notes from' }).first()
  await expect(first).toBeVisible()
  const a = (await first.boundingBox())!,
    b = (await last.boundingBox())!
  await page.mouse.move(a.x + 2, a.y + a.height * 0.5)
  await page.mouse.down()
  await page.mouse.move(b.x + b.width * 0.7, b.y + b.height * 0.5, { steps: 15 })
  await page.mouse.up()
  await expect(page.locator('.reviewArt rect')).toHaveCount(2)
  await button(page, 'Add comment').click()
  await page.getByLabel('Comment text').fill('Review the heading')
  await page.keyboard.press('Control+Enter')
  await expect(
    page.getByText('Review the heading', { exact: true }).filter({ visible: true }),
  ).toBeVisible()
  await expect(button(page, 'Print')).toBeDisabled()
  await look(page, 'Rotate view')
  await button(page, 'Blue').click()
  await button(page, 'Draw').click()
  await drag(page)
  await expect(page.locator('.reviewArt polyline')).toHaveCount(1)
  await button(page, 'Note').click()
  const box = await layer(page)
  await page.mouse.click(box.x + box.width * 0.3, box.y + box.height * 0.2)
  await page.getByLabel('Comment text').fill('Check details ✓')
  await button(page, 'Apply comment').click()
  await expect(page.locator('.commentList article')).toHaveCount(3)
  if (process.env.M10_SHOTS) await page.screenshot({ path: 'tmp/m10/review.png' })
  await button(page, 'Delete annotation').last().click()
  await page.keyboard.press('Control+z')
  await expect(page.locator('.commentList article')).toHaveCount(3)
  await button(page, 'Read').click()
  await saveChanges(page, 1)
  await expect(page.getByText('Unsaved', { exact: true })).toBeVisible()
  await saveChanges(page, 1)
  await expect(page.getByText('Copy saved', { exact: true })).toBeVisible()
  const [review, second] = await page.evaluate(() => (window as any).saves)
  expect(review).toEqual(second)
  expect(review.edits.map((e: any) => e.kind)).toEqual(['markup', 'ink', 'note'])
  expect(review.edits[0].lines).toHaveLength(2)
  expect(review.edits[1].points.length).toBeGreaterThan(5)
  expect(review.edits[2].text).toBe('Check details ✓')
  await button(page, 'Print').click()
  await page.getByLabel('Include annotation artwork').uncheck()
  await button(page, 'Continue to print').click()
  await expect.poll(() => page.evaluate(() => (window as any).printed)).toBe(true)
  expect(await page.evaluate(() => (window as any).pages)).toContainEqual([42, 2])
})

test('area marks on a large scan, keyboard navigation to previous notes and bounded page loading', async ({
  page,
}) => {
  await page.setViewportSize({ width: 760, height: 640 })
  await start(page, true)
  await button(page, 'Area').click()
  await drag(page)
  await expect(page.locator('.reviewArt')).toHaveCount(1)
  await page.getByLabel('Flatten new marks').check()
  if (process.env.M10_SHOTS) await page.screenshot({ path: 'tmp/m10/compact.png' })
  await saveChanges(page, 1)
  expect(await page.evaluate(() => (window as any).saves[0].flatten)).toBe(true)
  await page.locator('.commentList').focus()
  await page.keyboard.press('ArrowDown')
  await expect(page.getByLabel('Page number')).toHaveValue('10000')
  await expect(page.locator('.mat .reviewLayer > rect.chosen')).toBeVisible()
  await button(page, 'Edit comment').click()
  await page.getByLabel('Comment text').fill('Revised')
  await button(page, 'Apply comment').click()
  await expect(page.getByLabel('Flatten new marks')).toHaveCount(0)
  await button(page, 'Previous comment').click()
  await expect(page.getByLabel('Page number')).toHaveValue('1')
  await expect(page.locator('.mat .reviewArt')).toHaveCount(1)
  await saveChanges(page, 1)
  const review = await page.evaluate(() => (window as any).saves[1])
  expect(review.flatten).toBe(false)
  expect(review.edits[1]).toEqual({ kind: 'update', page: 10000, text: 'Revised', index: 2 })
  expect(await page.evaluate(() => (window as any).pages.length)).toBeLessThan(35)
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(
    'Revised',
  )
})

test('rotated text selection maps back to the same words after zooming and turning upright', async ({
  page,
}) => {
  await start(page)
  await look(page, 'Rotate view')
  const selectWords = async (text: string) => {
    const target = page.locator('.mat .textLayer span').filter({ hasText: text }).first()
    await expect(target).toBeVisible()
    const b = (await target.boundingBox())!
    await page.mouse.move(b.x + b.width * 0.5, b.y + 1)
    await page.mouse.down()
    await page.mouse.move(b.x + b.width * 0.5, b.y + b.height * 0.95, { steps: 10 })
    await page.mouse.up()
  }
  await button(page, 'Underline').click()
  await button(page, 'Blue').click()
  await selectWords('Alpine Journal')
  await expect(page.locator('.reviewArt line')).toHaveCount(1)
  await button(page, 'Strike-through').click()
  await button(page, 'Rose').click()
  await selectWords('Notes from')
  await expect(page.locator('.reviewArt line')).toHaveCount(2)
  for (let i = 0; i < 3; i++) await look(page, 'Rotate view')
  await button(page, 'Zoom in').click()
  const heading = (await page
    .locator('.mat .textLayer span')
    .filter({ hasText: 'Alpine Journal' })
    .first()
    .boundingBox())!
  const underline = (await page.locator('.reviewArt line').first().boundingBox())!
  expect(underline.width).toBeGreaterThan(heading.width * 0.8)
  expect(underline.y).toBeGreaterThan(heading.y + heading.height * 0.7)
  expect(underline.y).toBeLessThan(heading.y + heading.height * 1.1)
  await button(page, 'Add comment').first().click()
  await page.getByLabel('Comment text').fill('Keep this title')
  await button(page, 'Apply comment').click()
  await button(page, 'Note').click()
  await button(page, 'Gold').click()
  const box = await layer(page)
  await page.mouse.click(box.x + box.width * 0.84, box.y + box.height * 0.22)
  await page.getByLabel('Comment text').fill('Can we add the date here?')
  await button(page, 'Apply comment').click()
  if (process.env.M10_SHOTS) await page.screenshot({ path: 'tmp/m10/upright.png' })
  await saveChanges(page, 1)
  const result = await page.evaluate(() => (window as any).saves[0])
  expect(result.edits[0].lines[0][4]).toEqual(0)
  expect(result.edits[1].style).toEqual('strike')
})

test('choosing a tool never marks text that was already selected', async ({ page }) => {
  await start(page)
  await button(page, 'Read').click()
  const title = page.locator('.mat .textLayer span').filter({ hasText: 'Alpine Journal' }).first()
  await title.dblclick()
  expect(await page.evaluate(() => getSelection()!.toString().trim())).not.toBe('')
  await button(page, 'Comment').click()
  await button(page, 'Underline').click()
  await button(page, 'Strike-through').click()
  await page.waitForTimeout(150)
  await expect(page.locator('.reviewArt rect, .reviewArt line, .reviewArt path')).toHaveCount(0)
  await expect(page.locator('.unsavedDot')).toHaveCount(0)
})

test('comments, marks and turned pages go into one copy without a question', async ({ page }) => {
  await start(page)
  page.on('dialog', () => {
    throw Error('Nothing is lost, so nothing needs to be asked')
  })
  await button(page, 'Area').click()
  await drag(page)
  await expect(page.locator('.reviewArt')).toHaveCount(1)
  await button(page, 'Fill & Sign').click()
  await button(page, 'Tick').click()
  const mark = (await page.locator('.mat .markLayer').boundingBox())!
  await page.mouse.click(mark.x + mark.width / 2, mark.y + mark.height / 3)
  await expect(page.locator('.pageMark')).toHaveCount(1)
  await expect(page.locator('.reviewArt')).toHaveCount(1)
  await use(page, 'Rotate pages')
  await button(page, 'Rotate right').click()
  const sheet = (await page.locator('.mat .sheet').boundingBox())!
  expect(sheet.width).toBeGreaterThan(sheet.height)
  await expect(page.locator('.pageMark')).toHaveCount(1)
  // The first save is canceled by the test bridge.
  await saveChanges(page, 3)
  await expect(page.getByText('Unsaved', { exact: true })).toBeVisible()
  await saveChanges(page, 3)
  await expect(page.getByText('Copy saved', { exact: true })).toBeVisible()
  const saved = await page.evaluate(() => (window as any).copies.at(-1))
  expect(saved.changes.review.edits).toHaveLength(1)
  expect(saved.changes.marks).toMatchObject([{ kind: 'tick', turns: 0 }])
  expect(saved.plan.overrides).toEqual({ 1: 1 })
  // Everything can still be changed, and then it needs saving again.
  await page.getByRole('button', { name: /^Comment/ }).click()
  await button(page, 'Delete annotation').click()
  await expect(button(page, 'Save 2 changes')).toBeVisible()
  await expect(button(page, 'Print')).toBeDisabled()
})

test('letters choose a comment tool, also with filled-in marks on the page', async ({ page }) => {
  await start(page)
  await button(page, 'Read').click()
  await page.keyboard.press('u')
  await expect(button(page, 'Underline')).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('n')
  await expect(button(page, 'Note')).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('s')
  await expect(button(page, 'Fill & Sign')).toHaveAttribute('aria-pressed', 'true')
  await button(page, 'Tick').click()
  const mark = (await page.locator('.mat .markLayer').boundingBox())!
  await page.mouse.click(mark.x + mark.width / 2, mark.y + mark.height / 3)
  await expect(page.locator('.pageMark')).toHaveCount(1)
  await page.keyboard.press('h')
  await expect(button(page, 'Highlight')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.pageMark')).toHaveCount(1)
})

for (const theme of ['light', 'dark'])
  test(`the panels for comments and marks are accessible in ${theme}`, async ({ page }) => {
    await page.addInitScript((theme) => (localStorage.theme = theme), theme)
    await start(page)
    await button(page, 'Area').click()
    await drag(page)
    await page.waitForTimeout(250)
    expect(await flaws(page, '.sizePanel')).toEqual([])
    await button(page, 'All tools').click()
    await page.waitForTimeout(250)
    expect(await flaws(page, '.sizePanel')).toEqual([])
    // Reading the comments needs no tools for making more.
    await page.getByRole('button', { name: 'Show comments', exact: true }).click()
    await expect(page.locator('.commentList article')).toHaveCount(1)
    await expect(button(page, 'Underline')).toHaveCount(0)
    await button(page, 'Fill & Sign').click()
    await expect(button(page, 'Tick')).toBeVisible()
    await page.waitForTimeout(250)
    expect(await flaws(page, '.sizePanel')).toEqual([])
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await page.keyboard.press('?')
    await page.waitForTimeout(250)
    expect(await flaws(page, '.shortcuts')).toEqual([])
  })
