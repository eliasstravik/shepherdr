import { afterEach, expect, test } from 'bun:test'
import { getView } from './client.tsx'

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
