import { afterEach, expect, test } from 'bun:test'
import { clicked, getView, htmlOf, opensItself, sideBySide } from './client.tsx'

const real = globalThis.fetch
afterEach(() => void (globalThis.fetch = real))
const answers = (...l: (Response | Error)[]) => {
  let n = 0
  globalThis.fetch = (async () => {
    const a = l[Math.min(n++, l.length - 1)]
    if (a instanceof Error) throw a
    return a.clone()
  }) as unknown as typeof fetch
  return () => n
}
const busy = () => Response.json({ error: "vm-2 couldn't be reached.", again: true }, { status: 503 })
const now = async () => {}

test("a view's machine not reachable for a moment: asked again until it answers", async () => {
  const asked = answers(busy(), new TypeError('Load failed'), new Response('<p>view</p>'))
  expect(await getView('api/mcp-apps/on/vm/x/html', true, 6, now)).toBe('<p>view</p>')
  expect(asked()).toBe(3)
})

test('a real no is said at once; a machine still away is said after the last try', async () => {
  let asked = answers(Response.json({ error: 'No such view.' }, { status: 404 }))
  expect(getView('api/mcp-apps/on/vm/x', false, 6, now)).rejects.toThrow('No such view.')
  await Bun.sleep(1)
  expect(asked()).toBe(1)
  asked = answers(busy())
  expect(getView('api/mcp-apps/on/vm/x', false, 3, now)).rejects.toThrow("vm-2 couldn't be reached.")
  await Bun.sleep(1)
  expect(asked()).toBe(3)
})

test("a view's HTML is read once for every card showing it; one that failed is read afresh", async () => {
  const urls: string[] = []
  let fail = true
  const get = (async (url: string) => {
    urls.push(url)
    await Bun.sleep(5)
    if (fail) throw new Error('vm-2 couldn\'t be reached.')
    return '<p>view</p>'
  }) as unknown as typeof getView
  const sha = 'a'.repeat(64)
  expect(htmlOf('api/mcp-apps/on/vm/x', 'vm', sha, get)).rejects.toThrow("vm-2 couldn't be reached.")
  await Bun.sleep(10)
  fail = false
  const all = await Promise.all([htmlOf('api/mcp-apps/on/vm/x', 'vm', sha, get), htmlOf('api/mcp-apps/on/vm/y', 'vm', sha, get), htmlOf('api/mcp-apps/on/vm/z', 'vm', sha, get)])
  expect(all).toEqual(['<p>view</p>', '<p>view</p>', '<p>view</p>'])
  expect(urls).toEqual([`api/mcp-apps/on/vm/x/html?sha=${sha}`, `api/mcp-apps/on/vm/x/html?sha=${sha}`])
  // the same sha on another machine is its own
  await htmlOf('api/mcp-apps/on/vm-3/x', 'vm-3', sha, get)
  expect(urls.length).toBe(3)
})

test('full screen is beside the chat on a wide window, over the screen on a phone or in a task in the pane', () => {
  expect(sideBySide(false, 'chat')).toBe(true)
  expect(sideBySide(true, 'chat')).toBe(false)
  expect(sideBySide(false, 'pane')).toBe(false)
})

test("a click a moment ago is the page's own user activation; a browser that can't say lets it through", () => {
  expect(clicked({ userActivation: { isActive: true } })).toBe(true)
  expect(clicked({ userActivation: { isActive: false } })).toBe(false)
  expect(clicked({})).toBe(true)
})

test('a view that prefers full screen opens beside the chat on its own only as Claude lets it', () => {
  const now = 1_000_000
  const base = { prefers: 'fullscreen', modes: null, state: 'done', at: now - 5_000, now, wide: true, pane: null, panelServer: null, server: 'singular', shut: false }
  expect(opensItself(base)).toBe(true)
  // history, a failed call, a phone, a view without full screen, after the person closed it here
  expect(opensItself({ ...base, at: now - 600_000 })).toBe(false)
  expect(opensItself({ ...base, state: 'error' })).toBe(false)
  expect(opensItself({ ...base, wide: false })).toBe(false)
  expect(opensItself({ ...base, modes: ['inline'] })).toBe(false)
  expect(opensItself({ ...base, shut: true })).toBe(false)
  // the panel: free, the same server's view (replaced), another server's or another pane (left alone)
  expect(opensItself({ ...base, pane: 'mcp-app', panelServer: 'singular' })).toBe(true)
  expect(opensItself({ ...base, pane: 'mcp-app', panelServer: 'other' })).toBe(false)
  expect(opensItself({ ...base, pane: 'tasks' })).toBe(false)
  // a view with no inline mode tries too; one that says nothing doesn't
  expect(opensItself({ ...base, prefers: undefined, modes: ['fullscreen'] })).toBe(true)
  expect(opensItself({ ...base, prefers: undefined })).toBe(false)
})
