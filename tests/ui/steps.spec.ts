// Several changes in one saved copy. The fake engine keeps real versions, and
// refuses to read one that is gone or was never made.
import { test, expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { flaws, look, saveChanges, use } from './controls'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const calls = (page: Page, ...names: string[]): Promise<any[]> =>
  page.evaluate((names) => (window as any).calls.filter(([cmd]: any) => names.includes(cmd)), names)
const mode = (page: Page, name: string) => page.locator('.modeSwitch').getByRole('button', { name })
const list = (page: Page) => page.getByRole('dialog', { name: 'Changes to Journal' })
const ready = (page: Page) => expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')

async function start(page: Page) {
  const data = readFileSync('apps/desktop/public/alpine.pdf').toString('base64')
  await page.addInitScript((data) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
    const host = window as any
    let id = 10
    let result: number | undefined
    const versions: { id: number; notes: number }[] = []
    Object.assign(host, { isTauri: true, calls: [], bad: [], versions })
    const exists = (n: number) => n === 1 || n === result || versions.some((v) => v.id === n)
    const output = () => ({ id: result, bytes: bytes.length, profile: null, limit: null })
    const run = async (cmd: string, args: any) => {
      switch (cmd) {
        case 'plugin:event|listen':
          return 1
        case 'pending_pdfs':
          return 0
        case 'library_list':
          return { keep: true, items: [] }
        case 'library_enter':
          return { page: 1, bookmarks: [] }
        case 'library_page':
          return
        case 'open_pdf':
          return [{ id: 1, name: 'Journal.pdf', reader: true, pages: 6, bytes: bytes.length }]
        case 'read_range':
        case 'pdf_outline':
        case 'page':
          if (!exists(args.id)) throw Error('Closed file ' + args.id)
          return cmd === 'pdf_outline'
            ? []
            : cmd === 'page'
              ? bytes.slice().buffer
              : bytes.slice(args.offset, args.offset + args.length).buffer
        case 'pdf_comments':
          return Array.from({ length: versions.at(-1)?.notes ?? 0 }, (_, index) => ({
            page: 1,
            index,
            label: 'Highlight',
            text: 'In the file',
            author: 'Reader',
            editable: true,
          }))
        case 'apply_changes':
          if (host.fail === cmd) throw 'There isn’t enough disk space.'
          versions.push({
            id: ++id,
            notes: (versions.at(-1)?.notes ?? 0) + (args.changes.review?.edits.length ?? 0),
          })
          result = undefined
          return { ...output(), id }
        case 'analyze_pdf':
          return { images: 0, eligible: 0, recommended: 'lossless', estimates: [] }
        case 'prepare_pdf':
          if (host.fail === cmd) throw 'This tool didn’t work.'
          result = ++id
          return output()
        case 'keep_result':
          if (args.result !== result) throw Error('This result has closed.')
          versions.push({ id: result!, notes: versions.at(-1)?.notes ?? 0 })
          result = undefined
          return
        case 'discard_result':
          if (args.id === result) result = undefined
          return
        case 'undo_changes':
          if (args.versions > versions.length) throw Error('No such version')
          versions.length = args.versions
          result = undefined
          return
        case 'save_copy':
        case 'protect_copy':
          if (args.resultId !== undefined && args.resultId !== result) throw Error('Wrong result')
          const edits = args.changes.marks.length + (args.changes.review?.edits.length ?? 0)
          if (args.resultId !== undefined && edits) throw Error('Close the tool before saving.')
          return {
            name: 'Journal-edited.pdf',
            bytes: 4000,
            printId: cmd === 'save_copy' && edits ? ++id : undefined,
          }

        case 'export_pages': {
          const known = versions.at(-1)?.id ?? 1
          if (args.groups.flat().some((ref: any) => ref.id !== known)) throw Error('Old pages')
          return 'Saved Journal-pages.pdf'
        }
        case 'release_added':
        case 'set_dirty':
        case 'close_pdf':
          return
        default:
          throw Error('Unexpected ' + cmd)
      }
    }
    host.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      invoke: async (cmd: string, args: any) => {
        if (cmd !== 'read_range') host.calls.push([cmd, { ...args, progress: undefined }])
        try {
          return await run(cmd, args)
        } catch (e) {
          if (e instanceof Error) host.bad.push(e.message)
          throw e
        }
      },
    }
  }, data)
  await page.goto('/')
  await page.getByText('Open PDF').click()
  await ready(page)
}
test.afterEach(async ({ page }) => {
  expect(await page.evaluate(() => (window as any).bad)).toEqual([])
})
async function highlight(page: Page, count = 1) {
  await mode(page, 'Comment').click()
  await button(page, 'Area').click()
  const box = (await page.locator('.mat .reviewLayer').boundingBox())!
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.4, { steps: 5 })
  await page.mouse.up()
  await expect(page.locator('.reviewArt')).toHaveCount(count)
}
async function tick(page: Page) {
  await mode(page, 'Fill & Sign').click()
  await button(page, 'Tick').click()
  const box = (await page.locator('.mat .markLayer').boundingBox())!
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.6)
  await expect(page.locator('.pageMark')).toHaveCount(1)
}
async function crop(page: Page) {
  await use(page, 'Crop pages')
  const panel = page.getByRole('region', { name: 'Crop pages', exact: true })
  await panel.getByLabel('Left (mm)').fill('20')
  await panel.getByRole('button', { name: 'Crop pages', exact: true }).click()
  await expect(panel).toContainText('Pages cropped')
  return panel
}

test('tools build on each other and on comments, and one copy has it all', async ({ page }) => {
  await start(page)
  await highlight(page)
  await tick(page)
  await use(page, 'Rotate pages')
  await button(page, 'Rotate right').click()
  const panel = await crop(page)
  await expect(button(page, 'Save 4 changes')).toBeVisible()
  if (process.env.STEP_SHOTS)
    await page.screenshot({ path: process.env.STEP_SHOTS + '/result.png' })
  await panel.getByRole('button', { name: 'Next tool' }).click()
  // The next tool can be typed right away.
  await expect(page.getByRole('textbox', { name: 'Search tools' })).toBeFocused()
  await page.keyboard.type('number')
  await page.keyboard.press('Enter')
  await button(page, 'Add page numbers').click()
  await expect(page.locator('.sizePanel')).toContainText('Page numbers added')

  const [[, applied], [, cropped], [, kept], [, numbered]] = await calls(
    page,
    'apply_changes',
    'prepare_pdf',
    'keep_result',
  )
  expect(applied.changes.marks).toHaveLength(1)
  expect(applied.changes.review.edits).toHaveLength(1)
  // Pages turn once. The second tool gets pages that are turned already.
  expect([cropped.id, cropped.plan.overrides]).toEqual([1, { 1: 1 }])
  expect(kept).toMatchObject({ id: 1, result: 12 })
  expect(numbered.plan).toEqual({ all: 0, overrides: {} })

  await button(page, 'Save 5 changes').click()
  await expect(list(page).getByRole('listitem')).toHaveText([
    '1 commentUndo',
    '1 filled-in markUndo',
    'Pages rotatedUndo',
    'Pages croppedUndo',
    'Page numbers addedUndo',
  ])
  if (process.env.STEP_SHOTS) await page.screenshot({ path: process.env.STEP_SHOTS + '/list.png' })
  await list(page).getByRole('button', { name: 'Save a copy' }).click()
  await expect(page.getByText('Copy saved', { exact: true })).toBeVisible()
  const [[, saved]] = await calls(page, 'save_copy')
  expect(saved).toMatchObject({ id: 1, resultId: 13, changes: { marks: [] } })
  // Leaving the tool changes nothing about what was saved.
  await button(page, 'Close page numbers').click()
  await expect(button(page, 'Save a copy')).toBeVisible()
  await expect(page.locator('.markStatus')).toHaveText('Copy saved')
  // Comments from before are in the file now, and can still be edited.
  await mode(page, 'Comment').click()
  await expect(page.locator('.commentList article')).toHaveText(/In the file/)
  // More on top goes into the next copy, which starts from the last version.
  await highlight(page)
  await expect(button(page, 'Save 6 changes')).toBeVisible()
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(async () => (await calls(page, 'save_copy')).length).toBe(2)
  const again = (await calls(page, 'save_copy'))[1][1]
  expect(again.resultId).toBeUndefined()
  expect(again.plan).toEqual({ all: 0, overrides: {} })
  expect(again.changes.review.edits).toHaveLength(1)
})

test('leaving a tool without a result gives comments and marks back', async ({ page }) => {
  await start(page)
  await highlight(page)
  await tick(page)
  // Words that were typed have to be in the file before anything is redacted.
  await use(page, 'Redact')
  await expect(page.getByRole('region', { name: 'Redact' })).toBeVisible()
  await expect(page.locator('.reviewArt, .pageMark')).toHaveCount(0)
  await button(page, 'Close redact').click()
  await expect(page.locator('.reviewArt')).toHaveCount(1)
  await expect(page.locator('.pageMark')).toHaveCount(1)
  expect(await page.evaluate(() => (window as any).versions)).toEqual([])

  // The same after a tool that failed.
  await page.evaluate(() => ((window as any).fail = 'prepare_pdf'))
  await use(page, 'Page numbers')
  await button(page, 'Add page numbers').click()
  await expect(page.getByText('This tool didn’t work.')).toBeVisible()
  await button(page, 'Close page numbers').click()
  await expect(page.locator('.pageMark')).toHaveCount(1)
  await expect(button(page, 'Save 2 changes')).toBeVisible()
  expect(await page.evaluate(() => (window as any).versions)).toEqual([])
  await page.evaluate(() => ((window as any).fail = 'apply_changes'))
  await use(page, 'Page numbers')
  await button(page, 'Add page numbers').click()
  await expect(page.getByText('There isn’t enough disk space.')).toBeVisible()
  await expect(page.locator('.pageMark')).toHaveCount(1)
  await button(page, 'Close page numbers').click()

  // They are still drafts: one can be moved, the other deleted.
  await mode(page, 'Comment').click()
  await button(page, 'Delete annotation').click()
  await expect(page.locator('.reviewArt')).toHaveCount(0)
  await saveChanges(page, 1)
  const [[, saved]] = await calls(page, 'save_copy')
  expect(saved.changes.marks).toHaveLength(1)
  expect(saved.changes.review).toBeUndefined()
})

test('undoing a change names what goes with it and keeps the rest', async ({ page }) => {
  await start(page)
  await highlight(page)
  await tick(page)
  await (await crop(page)).getByRole('button', { name: 'Close crop pages' }).click()
  await use(page, 'Page numbers')
  await button(page, 'Add page numbers').click()
  await expect(button(page, 'Save 4 changes')).toBeVisible()
  await button(page, 'Close page numbers').click()
  const asked: string[] = []
  let answer = false
  page.on('dialog', async (d) => {
    asked.push(d.message())
    await (answer ? d.accept() : d.dismiss())
  })
  await button(page, 'Save 4 changes').click()
  const undo = (name: string) =>
    list(page)
      .getByRole('button', { name: 'Undo: ' + name })
      .click()
  await undo('1 comment')
  await expect.poll(() => asked.length).toBe(1)
  expect(asked[0]).toContain('came after it: pages cropped, page numbers added.')
  await expect(list(page).getByRole('listitem')).toHaveCount(4)
  // The last change goes on its own, without a question.
  await undo('Page numbers added')
  await expect(list(page).getByRole('listitem')).toHaveCount(3)
  expect(asked).toHaveLength(1)
  answer = true
  await undo('1 comment')
  await expect(list(page).getByRole('listitem')).toHaveText(['1 filled-in markUndo'])
  await expect(page.locator('.pageMark')).toHaveCount(1)
  await expect(page.locator('.reviewArt')).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).versions)).toEqual([])
  await undo('1 filled-in mark')
  await expect(list(page)).toHaveCount(0)
  await expect(button(page, 'Save a copy')).toBeVisible()
  await expect(page.locator('.unsavedDot')).toHaveCount(0)
})

test('Undo on the keyboard goes back through tools to the drafts before them', async ({ page }) => {
  await start(page)
  await highlight(page)
  await use(page, 'Rotate pages')
  await button(page, 'Rotate right').click()
  await crop(page)
  await page.keyboard.press('Escape')
  await tick(page)
  await button(page, 'Read').click()
  await expect(button(page, 'Save 4 changes')).toBeVisible()
  const undo = () => page.keyboard.press('ControlOrMeta+z')
  await undo()
  await expect(page.locator('.pageMark')).toHaveCount(0)
  await expect(button(page, 'Save 3 changes')).toBeVisible()
  const shape = async () => {
    const { width, height } = (await page.locator('.mat .sheet').boundingBox())!
    return width > height ? 'wide' : 'tall'
  }
  await undo()
  await expect(button(page, 'Save 2 changes')).toBeVisible()
  await expect(page.locator('.reviewArt')).toHaveCount(1)
  expect(await shape()).toBe('wide')
  await undo()
  await undo()
  await expect(button(page, 'Save a copy')).toBeVisible()
  await expect(page.locator('.reviewArt')).toHaveCount(0)
  expect(await shape()).toBe('tall')
})

test('Undo follows the order in which people worked, also after a tool', async ({ page }) => {
  await start(page)
  await highlight(page)
  await tick(page)
  await highlight(page, 2)
  await (await crop(page)).getByRole('button', { name: 'Close crop pages' }).click()
  const left = async () => [
    await page.locator('.reviewArt').count(),
    await page.locator('.pageMark').count(),
  ]
  const undo = () => page.keyboard.press('ControlOrMeta+z')
  await undo()
  await expect.poll(left).toEqual([2, 1])
  await undo()
  await expect.poll(left).toEqual([1, 1])
  await undo()
  await expect.poll(left).toEqual([1, 0])
  await undo()
  await expect.poll(left).toEqual([0, 0])
  await expect(button(page, 'Save a copy')).toBeVisible()
})

for (const way of ['Comment', 'Fill & Sign'])
  test(`a tool opened from Find ends ${way} first`, async ({ page }) => {
    await start(page)
    await (way === 'Comment' ? highlight(page) : tick(page))
    await page.keyboard.press('ControlOrMeta+f')
    await page.getByRole('textbox', { name: 'Find in document' }).fill('page numbers')
    await page.getByRole('search').getByRole('button', { name: 'Page numbers' }).click()
    await button(page, 'Add page numbers').click()
    await expect(page.locator('.sizePanel')).toContainText('Page numbers added')
    await ready(page)
    const sheet = (await page.locator('.mat .sheet').boundingBox())!
    await page.mouse.move(sheet.x + sheet.width * 0.3, sheet.y + sheet.height * 0.45)
    await page.mouse.down()
    await page.mouse.move(sheet.x + sheet.width * 0.6, sheet.y + sheet.height * 0.55, { steps: 4 })
    await page.mouse.up()
    await expect(page.locator('.reviewArt, .pageMark')).toHaveCount(0)
    await page.keyboard.press('ControlOrMeta+s')
    await expect(page.getByText('Copy saved', { exact: true })).toBeVisible()
    await button(page, 'Close page numbers').click()
    await expect(mode(page, 'Read')).toHaveAttribute('aria-pressed', 'true')
  })

test('Undo follows that order inside every mode, by key and by button', async ({ page }) => {
  await start(page)
  const art = page.locator('.reviewArt')
  const marks = page.locator('.pageMark')
  await highlight(page)
  await tick(page)
  await highlight(page, 2)
  await page.keyboard.press('ControlOrMeta+z')
  await expect(art).toHaveCount(1)
  // The tick is older than the second highlight, and newer than the first.
  await page.keyboard.press('ControlOrMeta+z')
  await expect(marks).toHaveCount(0)
  await expect(art).toHaveCount(1)
  await expect(mode(page, 'Comment')).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('ControlOrMeta+z')
  await expect(art).toHaveCount(0)
  await expect(button(page, 'Undo last change')).toBeDisabled()

  await highlight(page)
  await tick(page)
  await button(page, 'Undo last change').click()
  await expect(marks).toHaveCount(0)
  await button(page, 'Undo last change').click()
  await expect(art).toHaveCount(0)
  await expect(button(page, 'Undo last change')).toBeDisabled()

  // While people type, only their letters go.
  await highlight(page)
  await mode(page, 'Fill & Sign').click()
  await button(page, 'Text').click()
  const layer = (await page.locator('.mat .markLayer').boundingBox())!
  await page.mouse.click(layer.x + layer.width * 0.5, layer.y + layer.height * 0.6)
  await page.keyboard.type('Hello')
  await page.keyboard.press('ControlOrMeta+z')
  await expect(art).toHaveCount(1)
})

test('Undo inside a mode also takes back a finished tool', async ({ page }) => {
  await start(page)
  await highlight(page)
  await crop(page)
  await highlight(page)
  await page.keyboard.press('ControlOrMeta+z')
  await expect(page.locator('.reviewArt')).toHaveCount(0)
  // Next comes the crop, and the highlight from before it is back.
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(() => calls(page, 'undo_changes').then((c) => c.length)).toBe(1)
  await ready(page)
  await expect(page.locator('.reviewArt')).toHaveCount(1)
  await page.keyboard.press('ControlOrMeta+z')
  await expect(page.locator('.reviewArt')).toHaveCount(0)
})

test('undoing the last change gives the keys back to the page', async ({ page }) => {
  await start(page)
  await highlight(page)
  await button(page, 'Read').click()
  await button(page, 'Save 1 change').click()
  await button(page, 'Undo: 1 comment').click()
  await expect(list(page)).toHaveCount(0)
  await expect(button(page, 'Save a copy')).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(page.locator('.mat')).toHaveAttribute('data-page', '2')
  // The next change doesn't open the list again.
  await highlight(page)
  await expect(button(page, 'Save 1 change')).toBeVisible()
  await expect(list(page)).toHaveCount(0)
})

test('the saved copy stays ready to print until its file is closed', async ({ page }) => {
  await start(page)
  await highlight(page)
  const print = button(page, 'Print')
  await expect(print).toBeDisabled()
  await saveChanges(page, 1)
  await expect(print).toBeEnabled()
  await use(page, 'Redact')
  await button(page, 'Close redact').click()
  await expect(page.locator('.markStatus')).toHaveText('Copy saved')
  await expect(print).toBeEnabled()
  // The organizer closes the copy, so it can't be printed from any more.
  await button(page, 'Pages').click()
  await expect(page.getByText('Combine')).toBeVisible()
  await mode(page, 'Read').click()
  await expect(page.locator('.reviewArt')).toHaveCount(1)
  await expect(print).toBeDisabled()
})

test('the page organizer works on every change and gives the drafts back', async ({ page }) => {
  await start(page)
  await (await crop(page)).getByRole('button', { name: 'Close crop pages' }).click()
  await highlight(page)
  await button(page, 'Pages').click()
  await expect(page.getByText('Combine')).toBeVisible()
  await page.keyboard.press('ControlOrMeta+s')
  await expect(page.getByText('Saved Journal-pages.pdf').first()).toBeVisible()
  const [[, { groups }]] = await calls(page, 'export_pages')
  expect(groups[0]).toHaveLength(6)
  await mode(page, 'Comment').click()
  await expect(page.locator('.reviewArt')).toHaveCount(1)
  await expect(button(page, 'Save 2 changes')).toBeVisible()
  expect(await page.evaluate(() => (window as any).versions.length)).toBe(1)
})

test('protecting includes comments and marks', async ({ page }) => {
  await start(page)
  await highlight(page)
  await use(page, 'Protect')
  await page.getByLabel('New password').fill('correct horse 7')
  await page.getByLabel('Confirm password').fill('correct horse 7')
  await button(page, 'Save protected copy').click()
  await expect(page.getByText(/Protected copy saved/)).toBeVisible()
  const [[, sent]] = await calls(page, 'protect_copy')
  expect(sent.changes.review.edits).toHaveLength(1)
  await expect(page.locator('.markStatus')).toHaveText('Copy saved')
})

for (const theme of ['light', 'dark'])
  test(`the list of changes is accessible and fits a small window in ${theme}`, async ({
    page,
  }) => {
    await page.addInitScript((theme) => (localStorage.theme = theme), theme)
    await page.setViewportSize({ width: 760, height: 560 })
    await start(page)
    await look(page, 'Two pages')
    await highlight(page)
    await tick(page)
    const save = button(page, 'Save 2 changes')
    for (const width of [1110, 1010, 760]) {
      await page.setViewportSize({ width, height: 560 })
      const [used, room] = await page
        .locator('.readerHeader')
        .evaluate((el) => [el.scrollWidth, el.clientWidth])
      expect(used, 'header at ' + width).toBeLessThanOrEqual(room)
      const mode = (await page.locator('.modeSwitch').boundingBox())!
      const tools = (await page.locator('.headerTools').boundingBox())!
      expect(mode.x + mode.width, 'modes at ' + width).toBeLessThanOrEqual(tools.x)
    }
    await save.click()
    await expect(list(page)).toBeInViewport({ ratio: 1 })
    await expect(list(page).getByRole('button', { name: 'Save a copy' })).toBeFocused()
    await page.waitForTimeout(250)
    expect(await flaws(page, '.saveList')).toEqual([])
    if (process.env.STEP_SHOTS)
      await page.screenshot({ path: process.env.STEP_SHOTS + '/small-' + theme + '.png' })
    await page.keyboard.press('Escape')
    await expect(list(page)).toHaveCount(0)
    await expect(save).toBeFocused()
    // Escape closed the list and nothing else.
    await expect(mode(page, 'Fill & Sign')).toHaveAttribute('aria-pressed', 'true')
    await save.click()
    await page.locator('.docTitle').click({ position: { x: 5, y: 5 } })
    await expect(list(page)).toHaveCount(0)
  })
