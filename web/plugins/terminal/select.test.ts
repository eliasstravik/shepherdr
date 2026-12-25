import { expect, test } from 'bun:test'
import { copies, span, wordAt } from './select.ts'

test('a drag selects from cell to cell, either way, over lines', () => {
  expect(span({ col: 2, row: 5 }, { col: 6, row: 5 }, 80)).toEqual({ col: 2, row: 5, length: 5 })
  expect(span({ col: 6, row: 5 }, { col: 2, row: 5 }, 80)).toEqual({ col: 2, row: 5, length: 5 })
  expect(span({ col: 70, row: 5 }, { col: 3, row: 6 }, 80)).toEqual({ col: 70, row: 5, length: 14 })
  expect(span({ col: 1, row: 1 }, { col: 1, row: 1 }, 80)).toBe(null)
})

test('a double click takes the word', () => {
  expect(wordAt('see (docs/a-b.md) now', 8)).toEqual({ col: 5, length: 11 })
  expect(wordAt('a  b', 1)).toBe(null)
})

test('Ctrl+C copies only while something is selected; else it stops the program', () => {
  const key = { key: 'c', metaKey: false, ctrlKey: true, altKey: false }
  expect(copies(key, true)).toBe(true)
  expect(copies(key, false)).toBe(false)
  expect(copies({ ...key, ctrlKey: false, metaKey: true }, true)).toBe(true)
  expect(copies({ ...key, ctrlKey: false }, true)).toBe(false)
})
