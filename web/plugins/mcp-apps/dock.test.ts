import { expect, test } from 'bun:test'
import { closed, leave, ownerNow, place, rectNow, subscribe, take } from './dock.ts'

test('one view has the panel: the next one takes it and the first goes back to the chat', () => {
  const back: string[] = []
  take({ id: 'a', name: 'A', back: () => back.push('a') })
  take({ id: 'b', name: 'B', back: () => back.push('b') })
  expect(ownerNow()?.id).toBe('b')
  expect(back).toEqual(['a'])
  // the same view again is no change
  take({ id: 'b', name: 'B', back: () => back.push('b') })
  expect(back).toEqual(['a'])
  // only the one that has it can leave
  leave('a')
  expect(ownerNow()?.id).toBe('b')
  leave('b')
  expect(ownerNow()).toBeNull()
})

test("the pane going sends its view back; its place is told only when it moves", () => {
  const back: string[] = []
  let told = 0
  const off = subscribe(() => told++)
  take({ id: 'c', name: 'C', back: () => back.push('c') })
  place({ top: 0, left: 600, width: 640, height: 700 })
  place({ top: 0, left: 600, width: 640, height: 700 })
  expect(told).toBe(2)
  expect(rectNow()?.width).toBe(640)
  closed()
  expect(back).toEqual(['c'])
  expect(ownerNow()).toBeNull()
  expect(rectNow()).toBeNull()
  off()
})
