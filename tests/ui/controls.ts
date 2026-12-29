import { expect, type Page } from '@playwright/test'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

/** Pick something from the tools beside the page. */
export async function use(page: Page, tool: string) {
  const tools = page.getByRole('region', { name: 'Tools', exact: true })
  if (!(await tools.count())) await button(page, 'Tools').click()
  await tools.getByRole('button', { name: tool, exact: true }).last().click()
}
/** Pick something from the View menu and close it again. */
export async function look(page: Page, ...names: string[]) {
  const menu = page.getByRole('dialog', { name: 'View' })
  await page.locator('.viewBar .percent').click()
  for (const name of names) await menu.getByRole('button', { name, exact: true }).click()
  await page.locator('.viewBar .percent').click()
}
/** What an accessibility check finds in one part of the page. */
export async function flaws(page: Page, part: string): Promise<string[]> {
  if (!(await page.evaluate(() => 'axe' in window)))
    await page.addScriptTag({ path: 'node_modules/axe-core/axe.min.js' })
  return page.evaluate(async (part) => {
    const { violations } = await (window as any).axe.run(part, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] },
    })
    return violations.flatMap((v: any) => v.nodes.map((n: any) => v.id + ': ' + n.html))
  }, part)
}

/** Save through the list of changes, which names each of them. */
export async function saveChanges(page: Page, count: number) {
  const name = 'Save ' + count + (count === 1 ? ' change' : ' changes')
  await page.getByRole('button', { name, exact: true }).click()
  const list = page.getByRole('dialog', { name: /^Changes to / })
  await expect(list.getByRole('listitem')).toHaveCount(count)
  await list.getByRole('button', { name: 'Save a copy' }).click()
  await expect(list).toHaveCount(0)
}
