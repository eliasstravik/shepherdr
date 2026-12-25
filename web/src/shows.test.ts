import { expect, test } from 'bun:test'
import { showsChat } from './shows.ts'

test('an artifact opens by itself only over its own chat or task (#1767)', () => {
  const snap = { places: [{ id: 'sp1', chat: 'p:sp1' }, { id: 'sp2', chat: 'p:sp2' }] } as any
  const ui = { at: 'sp1', task: null as string | null, max: null as string | null, settings: null }
  expect(showsChat(ui, 'p:sp1', snap)).toBe(true)
  expect(showsChat(ui, 'p:sp2', snap)).toBe(false)
  expect(showsChat(ui, 'HAT-2/worker', snap)).toBe(false)
  expect(showsChat({ ...ui, task: 'HAT-2' }, 'HAT-2/worker', snap)).toBe(true)
  expect(showsChat({ ...ui, max: 'HAT-2' }, 'HAT-2/worker', snap)).toBe(true)
  expect(showsChat({ ...ui, task: 'HAT-1' }, 'HAT-2/worker', snap)).toBe(false)
  expect(showsChat({ ...ui, task: 'HAT-1' }, 'p:sp1', snap)).toBe(false)
  expect(showsChat(ui, undefined, snap)).toBe(true)
})
