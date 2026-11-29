// A space's own side panel: a Browser and a read-only Files, beside its coordinator chat and reached from it, not tied
// to any task (layout.ts).
import { describe, expect, test } from 'bun:test'
import { Browsers, browserEnv, spaceSession } from '../server/live/browser.ts'
import { fakeAgentBrowser } from './fake-agent-browser.ts'
import { layout, until } from './layout.ts'

const { browser, world, server } = await layout()

describe.skipIf(!browser)("a space's own side panel", () => {
  const space = () => `http://127.0.0.1:${server!.port}/?place=p:vm-str:gtm`

  /** a stand-in agent-browser on the space's machine, as a task's panel tests use one */
  function fakeBrowser() {
    const fake = fakeAgentBrowser()
    const was = world.browsers
    const b = new Browsers({
      bin: fake.bin,
      env: (session) => ({ ...browserEnv(session), AGENT_BROWSER_NAMESPACE: 'layout-test', ...fake.env }),
      host: 'vm-str',
      user: () => 'Elias',
      working: () => false,
      tell: () => undefined,
    })
    world.browsers = b
    return { fake, b, done: () => ((world.browsers = was), fake.stop()) }
  }

  test('at phone width its chat has Browser and Files, and a page opens in the space’s own browser', async () => {
    const { fake, b, done } = fakeBrowser()
    try {
      await until(async () => b.status().ready, (ok) => ok)
      const page = await browser!.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true })
      await page.goto(space())
      await page.getByRole('button', { name: 'Menu', exact: true }).click()
      const menu = page.getByRole('menu', { name: 'Menu' })
      await menu.waitFor()
      const rows = await menu.getByRole('menuitem').allTextContents()
      // the space's own two, beside the chat's other rows
      expect(rows).toContain('Browser')
      expect(rows).toContain('Files')
      await menu.getByRole('menuitem', { name: 'Browser', exact: true }).click()
      await page.getByRole('dialog', { name: /^Browser · / }).waitFor()
      // the Servers list is the machine that runs the space, and the space's own folder is marked
      await page.getByRole('button', { name: 'Servers on this space’s machine' }).click()
      const list = page.locator('section[aria-label="Local servers"]')
      const port = list.getByRole('button', { name: 'Open http://127.0.0.1:5173 (vite)' })
      await port.waitFor()
      expect(await list.getByRole('button', { name: /3000/ }).textContent()).toContain('This space')
      await port.click()
      const opened = await until(async () => fake.cdpCalls.some((c) => c.method === 'Page.navigate' && c.params.url === 'http://127.0.0.1:5173'), (ok) => ok)
      expect(opened).toBe(true)
      // every command went to the space's session, never a task's
      const session = spaceSession('p:vm-str:gtm')
      expect(session).not.toMatch(/^[A-Za-z0-9]+-\d+$/)
      expect(fake.calls().length).toBeGreaterThan(0)
      expect(fake.calls().every((c) => c.session === session)).toBe(true)
      await page.close()
    } finally {
      done()
    }
  }, 30_000)

  test('on a desktop its chat shows the panel with its two tabs, and Files reads the space’s folder', async () => {
    const page = await browser!.newPage({ viewport: { width: 1600, height: 900 } })
    await page.goto(space())
    await page.getByRole('button', { name: 'Menu', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Browser', exact: true }).click()
    const tabs = page.getByRole('tablist', { name: 'Space panel' }).getByRole('tab')
    await tabs.first().waitFor()
    expect(await tabs.allTextContents()).toEqual(['Browser', 'Files'])
    expect(await page.getByRole('tab', { name: 'Browser' }).getAttribute('aria-selected')).toBe('true')
    // the space's panel is its own column, named for what it is
    expect(await page.locator('#space-panel').count()).toBe(1)
    expect(await page.locator('#task-panel').count()).toBe(0)
    await page.getByRole('tab', { name: 'Files' }).click()
    const tree = page.locator('#space-panel').getByRole('tree', { name: 'Files' })
    await tree.getByRole('treeitem', { name: 'README.md' }).click()
    await page.locator('#space-panel').locator('.prose-doc').getByRole('heading', { name: 'gtm' }).waitFor()
    await page.getByRole('button', { name: 'Hide space panel', exact: true }).click()
    await page.getByRole('button', { name: 'Menu', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Files', exact: true }).click()
    await page.getByRole('tab', { name: 'Files', selected: true }).waitFor()
    await page.close()
  }, 30_000)
})
