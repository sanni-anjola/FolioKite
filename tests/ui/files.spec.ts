import { test, expect, type Page } from '@playwright/test'
import { PDFDocument } from 'pdf-lib'
import { look, use } from './controls'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const files = (page: Page) => page.getByRole('navigation', { name: 'Open files' })
const tab = (page: Page, name: string) => files(page).getByRole('button', { name, exact: true })
const calls = (page: Page, cmd: string) =>
  page.evaluate((cmd) => (window as any).calls.filter((c: any) => c[0] === cmd), cmd)
const number = (page: Page) => page.locator('.openFile:not([data-away])').getByLabel('Page number')
const percent = (page: Page) => page.locator('.openFile:not([data-away]) .viewBar .percent')
const ready = async (page: Page) => {
  await expect(page.locator('.mat canvas')).toHaveCount(1)
  await expect(page.locator('.mat canvas')).toHaveCSS('opacity', '1')
}

/** A desktop with two books, a list of recent files and a menu. */
async function desktop(page: Page, setup: Record<string, unknown> = {}) {
  const books = await Promise.all(
    ['North', 'South'].map(async (name) => {
      const doc = await PDFDocument.create()
      for (let n = 1; n <= 8; n++) {
        const sheet = doc.addPage([420, 560])
        sheet.drawText(name + ' chapter ' + n, { x: 40, y: 480, size: 22 })
        if (n % 3 === 0) sheet.drawText('A lantern on the shore', { x: 40, y: 420, size: 13 })
      }
      return Array.from(await doc.save())
    }),
  )
  await page.addInitScript(
    ([books, setup]: any) => {
      const host = window as any
      let id = 0,
        callback = 0
      const docs = new Map<number, number[]>()
      const callbacks: Record<number, (e: unknown) => void> = {}
      const listeners: Record<string, number> = {}
      Object.assign(host, {
        isTauri: true,
        calls: [],
        shelf: { keep: true, items: [] },
        place: { page: 1, bookmarks: [] },
        ...setup,
        emit: (name: string, payload: unknown) => callbacks[listeners[name]]({ payload }),
      })
      const open = (book: number) => {
        docs.set(++id, books[book])
        const name = ['North.pdf', 'South.pdf'][book]
        return [{ id, name, reader: true, pages: 8, bytes: books[book].length }]
      }
      host.__TAURI_INTERNALS__ = {
        transformCallback: (fn: (e: unknown) => void) => {
          callbacks[++callback] = fn
          return callback
        },
        invoke: async (cmd: string, args: any) => {
          if (cmd === 'plugin:event|listen') {
            listeners[args.event] = args.handler
            return 1
          }
          if (cmd === 'read_range') {
            const data = docs.get(args.id)
            if (!data) throw 'This document has closed.'
            host.reads = (host.reads ?? 0) + 1
            return Uint8Array.from(data.slice(args.offset, args.offset + args.length)).buffer
          }
          host.calls.push([cmd, { ...args, progress: undefined }])
          switch (cmd) {
            case 'pending_pdfs':
              return 0
            case 'open_pdf':
              if (args.source === 'recent' && args.recent === 9)
                throw 'Can’t find Lost.pdf. It was moved, renamed or deleted, or its drive is not connected.'
              if (host.already) return { open: host.already }
              return open(args.source === 'recent' ? args.recent - 1 : docs.size % 2)
            case 'close_pdf':
              return void docs.delete(args.id)
            case 'save_copy':
              return { name: 'Copy.pdf', bytes: 1000 }
            case 'library_list':
              return host.shelf
            case 'library_enter':
              return host.place
            case 'library_forget':
              host.shelf = {
                ...host.shelf,
                items: args.key ? host.shelf.items.filter((r: any) => r.key !== args.key) : [],
              }
              return host.shelf
            case 'library_keep':
              return (host.shelf = { keep: args.keep, items: [] })
            case 'pdf_outline':
              return [
                { title: 'Harbor', destpageposfrom1: 2, kids: [] },
                { title: 'Lighthouse', destpageposfrom1: 5, kids: [] },
              ]
            case 'pdf_comments':
              return [
                {
                  page: 4,
                  index: 0,
                  label: 'Note',
                  text: 'Ask about the lantern',
                  author: 'Robin',
                  editable: true,
                },
              ]
            case 'print_reader':
              return
            case 'library_page':
            case 'library_bookmarks':
            case 'set_dirty':
              return
          }
          throw Error(cmd)
        },
      }
    },
    [books, setup] as any,
  )
  await page.goto('/')
}
const recents = {
  shelf: {
    keep: true,
    items: [
      { key: 1, name: 'North.pdf', pages: 8, page: 6, opened: 1 },
      { key: 9, name: 'Lost.pdf', pages: 3, page: 1, opened: 1 },
    ],
  },
}

test('open files keep their place, their changes and their keys to themselves', async ({
  page,
}) => {
  await desktop(page)
  await page.getByText('Open PDF').click()
  await ready(page)
  await expect(files(page)).toHaveCount(0)
  await number(page).fill('5')
  await number(page).press('Enter')
  await use(page, 'Rotate pages')
  await button(page, 'Rotate right').click()
  await look(page, 'Fit width')
  const zoom = await percent(page).innerText()
  expect(await calls(page, 'set_dirty')).toEqual([['set_dirty', { id: 1, dirty: true }]])

  // The logo leads home and leaves the file open.
  await button(page, 'Home').click()
  await expect(page.getByText('Try a sample PDF')).toBeVisible()
  await page.getByText('Open PDF').click()
  await expect(tab(page, 'South.pdf')).toHaveAttribute('aria-current', 'page')
  await ready(page)
  await expect(number(page)).toHaveValue('1')
  // Only the file in front draws pages.
  await expect(page.locator('[data-away] canvas')).toHaveCount(0)
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await expect(number(page)).toHaveValue('3')
  await page.keyboard.press('ControlOrMeta+z')

  const window = page.viewportSize()!
  await page.setViewportSize({ width: 900, height: 600 })
  await page.setViewportSize(window)
  await page.keyboard.press('Control+Tab')
  await expect(tab(page, 'North.pdf Not saved yet')).toHaveAttribute('aria-current', 'page')
  await ready(page)
  await expect(number(page)).toHaveValue('5')
  await expect(percent(page)).toHaveText(zoom)
  await expect(page.locator('.mat canvas')).toHaveCSS('transform', 'matrix(0, 1, -1, 0, 0, 0)')
  await page.keyboard.press('Control+Shift+Tab')
  await expect(number(page)).toHaveValue('3')

  // The menu of the Mac app closes the file in front, and only that one.
  await page.evaluate(() => (window as any).emit('menu', 'close'))
  await expect(files(page)).toHaveCount(0)
  expect(await calls(page, 'close_pdf')).toEqual([['close_pdf', { id: 2 }]])
  await expect(number(page)).toHaveValue('5')
  await page.evaluate(() => (window as any).emit('menu', 'close'))
  const ask = page.getByRole('dialog', { name: 'Unsaved changes' })
  await expect(ask).toContainText('North.pdf')
  await ask.getByRole('button', { name: 'Save a copy' }).click()
  await expect(page.getByText('Try a sample PDF')).toBeVisible()
  const [[, saved]] = await calls(page, 'save_copy')
  expect(saved).toMatchObject({ id: 1, plan: { overrides: { 5: 1 } } })
  expect(await calls(page, 'close_pdf')).toHaveLength(2)
})

test('an open file comes to the front instead of opening twice', async ({ page }) => {
  await desktop(page)
  await page.getByText('Open PDF').click()
  await ready(page)
  await page.keyboard.press('ControlOrMeta+o')
  await expect(tab(page, 'South.pdf')).toBeVisible()
  await page.evaluate(() => ((window as any).already = 1))
  await button(page, 'Open another file').click()
  await expect(tab(page, 'North.pdf')).toHaveAttribute('aria-current', 'page')
  await expect(files(page).locator('.tab')).toHaveCount(2)
})

test('comments wait in their own tab while another file prints and closes', async ({ page }) => {
  await desktop(page)
  await page.getByText('Open PDF').click()
  await ready(page)
  await button(page, 'Comment').click()
  await page
    .getByRole('group', { name: 'Review tools' })
    .getByRole('button', { name: 'Note' })
    .click()
  await page.locator('.mat .reviewLayer').click({ position: { x: 120, y: 160 } })
  await page.getByLabel('Comment text').fill('Keep me')
  await button(page, 'Apply comment').click()
  await expect(page.locator('.comments')).toContainText('Keep me')

  await page.keyboard.press('ControlOrMeta+o')
  await expect(tab(page, 'South.pdf')).toHaveAttribute('aria-current', 'page')
  await ready(page)
  await page.keyboard.press('ControlOrMeta+p')
  const dialog = page.getByRole('dialog', { name: 'Print PDF' })
  await dialog.getByLabel('Pages').selectOption('Current page')
  await dialog.getByRole('button', { name: 'Continue to print' }).click()
  await expect(dialog).toContainText('Close this panel')
  // The panel says so just before the system dialog is asked for.
  await expect.poll(() => calls(page, 'print_reader')).toEqual([['print_reader', { id: 2 }]])
  const paper = await PDFDocument.load(await page.pdf({ preferCSSPageSize: true }))
  expect(paper.getPageCount()).toBe(1)
  await button(page, 'Close print').click()
  await button(page, 'Close South.pdf').click()

  await expect(files(page)).toHaveCount(0)
  await expect(page.locator('.comments')).toContainText('Keep me')
  await expect(page.locator('.markStatus')).toHaveText('Unsaved')
  await page.keyboard.press('ControlOrMeta+z')
  await expect(page.locator('.comments')).not.toContainText('Keep me')
})

test('a file left alone gives its memory back and loads again', async ({ page }) => {
  await page.clock.install()
  await desktop(page)
  await page.getByText('Open PDF').click()
  await ready(page)
  await page.keyboard.press('ControlOrMeta+o')
  await expect(tab(page, 'South.pdf')).toHaveAttribute('aria-current', 'page')
  await ready(page)
  await expect(page.locator('.thumb canvas').last()).toHaveCSS('opacity', '1')
  const reads = () => page.evaluate(() => (window as any).reads as number)
  let before = await reads()
  await tab(page, 'North.pdf').click()
  await ready(page)
  expect(await reads()).toBe(before)
  await tab(page, 'South.pdf').click()
  await ready(page)
  await page.clock.runFor(61_000)
  before = await reads()
  await tab(page, 'North.pdf').click()
  await ready(page)
  expect(await reads()).toBeGreaterThan(before)
  await expect(page.locator('.mat .previewError')).toHaveCount(0)
})

test('recent files open where people stopped, and the list can go', async ({ page }) => {
  await desktop(page, { ...recents, place: { page: 6, bookmarks: [] } })
  const list = page.getByRole('region', { name: 'Continue reading' })
  await expect(list).toContainText('Page 6 of 8')
  await list.getByRole('button', { name: /^Lost Page/ }).click()
  await expect(page.getByRole('alert')).toContainText('Can’t find Lost.pdf')
  await list.getByRole('button', { name: /^North Page/ }).click()
  await ready(page)
  await expect(number(page)).toHaveValue('6')
  expect((await calls(page, 'open_pdf')).at(-1)[1]).toMatchObject({ source: 'recent', recent: 1 })
  await expect(page.locator('.mat .textLayer')).toContainText('chapter 6')
  // Opening alone reports nothing. Moving does, also right before closing.
  expect(await calls(page, 'library_page')).toEqual([])
  await page.keyboard.press('ArrowRight')
  await expect(number(page)).toHaveValue('7')
  await button(page, 'Close document').click()
  await expect(list).toBeVisible()
  expect(await calls(page, 'library_page')).toEqual([['library_page', { id: 1, page: 7 }]])

  await button(page, 'Remove Lost.pdf from this list').click()
  await expect(list.getByRole('listitem')).toHaveCount(1)
  await list.getByRole('button', { name: 'Turn it off' }).click()
  await expect(list).toHaveCount(0)
  await button(page, 'Show recent files here').click()
  expect((await calls(page, 'library_keep')).map((c: any) => c[1].keep)).toEqual([false, true])
})

test('bookmarks take their name from the contents and leave the PDF alone', async ({ page }) => {
  await desktop(page, { place: { page: 1, bookmarks: [{ page: 3, title: 'My spot' }] } })
  await page.getByText('Open PDF').click()
  await ready(page)
  await button(page, 'Bookmarks').click()
  const panel = page.getByRole('complementary', { name: 'Bookmarks' })
  await button(page, 'Bookmark this page').click()
  await expect(panel.getByRole('listitem').first()).toContainText('Page 1')
  await expect(page.locator('.mat .ribbon')).toHaveCount(1)
  await number(page).fill('6')
  await number(page).press('Enter')
  await expect(number(page)).toHaveValue('6')
  await page.keyboard.press('ControlOrMeta+d')
  await expect(panel.getByRole('listitem')).toHaveText([/Page 1/, /My spot/, /Lighthouse/])
  await panel.getByRole('button', { name: 'Rename Lighthouse' }).click()
  await panel.getByLabel('Bookmark name').fill('Read again')
  await page.keyboard.press('Enter')
  await panel.getByRole('button', { name: 'Rename My spot' }).click()
  await panel.getByLabel('Bookmark name').fill('Never mind')
  await page.keyboard.press('Escape')
  await panel.getByRole('button', { name: 'My spot Page 3' }).click()
  await expect(number(page)).toHaveValue('3')
  await panel.getByRole('button', { name: 'Delete My spot' }).click()
  await expect(page.locator('.mat .ribbon')).toHaveCount(0)
  expect((await calls(page, 'library_bookmarks')).at(-1)[1]).toEqual({
    id: 1,
    bookmarks: [
      { page: 1, title: 'Page 1' },
      { page: 6, title: 'Read again' },
    ],
  })
  expect(await calls(page, 'set_dirty')).toEqual([])
})

test('one search finds words, comments, places and tools', async ({ page }) => {
  await desktop(page, { place: { page: 1, bookmarks: [{ page: 7, title: 'Lantern sketch' }] } })
  await page.getByText('Open PDF').click()
  await ready(page)
  await button(page, 'Find').click()
  await page.getByLabel('Find in document').fill('lantern')
  const results = page.getByRole('region', { name: 'Search results' })
  await expect(page.getByRole('search').getByRole('status')).toContainText('1 of 2')
  await expect(results.getByRole('button', { name: /A lantern on the shore/ })).toHaveCount(2)
  await expect(results.locator('mark').first()).toHaveText('lantern')
  await results.getByRole('button', { name: /A lantern on the shore.*Page 6/ }).click()
  await expect(number(page)).toHaveValue('6')
  await expect(page.getByRole('search').getByRole('status')).toContainText('2 of 2')
  await results.getByRole('button', { name: /Lantern sketch/ }).click()
  await expect(number(page)).toHaveValue('7')
  await results.getByRole('button', { name: /Ask about the lantern/ }).click()
  await expect(number(page)).toHaveValue('4')
  await expect(page.locator('.comments [aria-current="true"]')).toContainText('Ask about')

  await page.getByLabel('Find in document').fill('rotate')
  await expect(page.getByRole('search').getByRole('status')).toContainText('No matches')
  await results.getByRole('button', { name: 'Rotate pages' }).click()
  await expect(page.getByRole('search')).toHaveCount(0)
  await expect(button(page, 'Rotate left')).toBeVisible()

  // In a small window the results make way for the page that people chose.
  await page.setViewportSize({ width: 760, height: 560 })
  await button(page, 'Find').click()
  await page.getByLabel('Find in document').fill('shore')
  await expect(results).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(results).toHaveCount(0)
  await button(page, 'Show results').click()
  await expect(results).toBeVisible()
})

test('page colors last, and editing shows the real ones', async ({ page }) => {
  await desktop(page)
  await page.getByText('Open PDF').click()
  await ready(page)
  await look(page, 'Night')
  const canvas = page.locator('.mat .sheet > canvas')
  await expect(canvas).toHaveCSS('filter', /invert/)
  await expect(page.locator('.thumb canvas').first()).toHaveCSS('filter', 'none')
  await use(page, 'Rotate pages')
  await expect(canvas).toHaveCSS('filter', 'none')
  await button(page, 'Close rotation controls').click()
  await expect(canvas).toHaveCSS('filter', /invert/)
  await page.reload()
  await page.getByText('Open PDF').click()
  await ready(page)
  await expect(canvas).toHaveCSS('filter', /invert/)
  await look(page, 'Original')
  await expect(canvas).toHaveCSS('filter', 'none')
})

for (const theme of ['light', 'dark'])
  test('new screens are accessible in ' + theme, async ({ page }) => {
    const check = async () => {
      await page.addScriptTag({ path: 'node_modules/axe-core/axe.min.js' })
      const found = await page.evaluate(async () => {
        const { violations } = await (window as any).axe.run(document, {
          runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
        })
        return violations.map((v: any) => [v.id, v.nodes.map((n: any) => n.html)])
      })
      expect(found).toEqual([])
    }
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.addInitScript((theme) => (localStorage.theme = theme), theme)
    await desktop(page, {
      ...recents,
      place: { page: 3, bookmarks: [{ page: 3, title: 'Lantern' }] },
    })
    await expect(page.getByRole('region', { name: 'Continue reading' })).toBeVisible()
    await check()
    await page.keyboard.press('ControlOrMeta+o')
    await ready(page)
    await page.keyboard.press('ControlOrMeta+o')
    await expect(tab(page, 'South.pdf')).toBeVisible()
    await ready(page)
    await button(page, 'Bookmarks').click()
    await button(page, 'Find').click()
    await page.getByLabel('Find in document').fill('lantern')
    await expect(page.getByRole('region', { name: 'Search results' })).toBeVisible()
    // The number of comments is part of the name of the button.
    await expect(page.getByRole('button', { name: /^Comment \d+ comments?$/ })).toBeVisible()
    await check()
  })
