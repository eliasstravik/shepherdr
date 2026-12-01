import { expect, test } from 'bun:test'
import { limit } from './resize.ts'

test("a wide pane (a view beside the chat) drags from 320 px to 70% of the window, apart from the other panes' 60%", () => {
  expect(limit('app', 100, 1280, 800)).toBe(320)
  expect(limit('app', 1200, 1280, 800)).toBe(896)
  expect(limit('pane', 1200, 1280, 800)).toBe(768)
})
