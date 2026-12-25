import { afterEach, expect, test } from 'bun:test'
import { enterSends, touchOnly } from './enter.ts'

const enter = { key: 'Enter', shiftKey: false }

test('Enter sends everywhere, until a touch device says its on-screen Enter adds a line', () => {
  expect(enterSends(enter, false, false)).toBe(true)
  expect(enterSends(enter, false, true)).toBe(true)
  expect(enterSends(enter, true, true)).toBe(false)
  // the same tablet with a hardware keyboard: no on-screen one is up
  expect(enterSends(enter, true, false)).toBe(true)
})

test('Shift+Enter never sends, nor an Enter that ends a word being composed', () => {
  for (const [adds, up] of [[false, false], [true, true]] as const) {
    expect(enterSends({ ...enter, shiftKey: true }, adds, up)).toBe(false)
    expect(enterSends({ ...enter, isComposing: true }, adds, up)).toBe(false)
    // Safari's keydown that ends a composition
    expect(enterSends({ ...enter, keyCode: 229 }, adds, up)).toBe(false)
  }
})

test('other keys never send', () => {
  expect(enterSends({ key: 'a', shiftKey: false }, false, false)).toBe(false)
  expect(enterSends({ key: 'Escape', shiftKey: false }, false, false)).toBe(false)
})

const real = globalThis.matchMedia
afterEach(() => { globalThis.matchMedia = real })
const pointers = (fine: boolean, coarse: boolean) => {
  globalThis.matchMedia = ((q: string) => ({ matches: q.includes('fine') ? fine : q.includes('coarse') ? coarse : false })) as unknown as typeof matchMedia
}

test('touch-only is no mouse or trackpad at all, never the width', () => {
  pointers(true, false) // a desktop
  expect(touchOnly()).toBe(false)
  pointers(true, true) // a touchscreen laptop, an iPad with a trackpad
  expect(touchOnly()).toBe(false)
  pointers(false, true) // a phone
  expect(touchOnly()).toBe(true)
})
