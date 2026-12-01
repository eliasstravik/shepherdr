import { expect, test } from 'bun:test'
import { filesOf, nameOf } from './downloads.ts'

test("a file's name is its uri's last part, with Claude's characters made _", () => {
  expect(nameOf('file:///reports/q3%20board.csv')).toBe('q3_20board.csv')
  expect(nameOf('ui://x/a:b*c.txt?v=1')).toBe('a_b_c.txt')
  expect(nameOf('ui://x/')).toBe('x')
  // a name that would show as .pdf but is .exe, and Windows' trailing dots
  expect(nameOf('ui://x/report\u202Efdp.exe')).toBe('reportfdp.exe')
  expect(nameOf('ui://x/run.exe. . ')).toBe('run.exe')
})

test('text and base64 files are taken; a resource_link or a file that runs on its own refuses the whole request', () => {
  const ok = filesOf({ contents: [{ type: 'resource', resource: { uri: 'ui://a/notes.md', mimeType: 'text/markdown', text: 'hi' } }, { type: 'resource', resource: { uri: 'ui://a/p.bin', blob: btoa('AB') } }] })
  expect(Array.isArray(ok) && ok.map((f) => [f.name, f.bytes.length])).toEqual([['notes.md', 2], ['p.bin', 2]])
  expect(filesOf({ contents: [{ type: 'resource_link', uri: 'https://x' }] })).toHaveProperty('error')
  expect(filesOf({ contents: [{ type: 'resource', resource: { uri: 'ui://a/ok.txt', text: '' } }, { type: 'resource', resource: { uri: 'ui://a/run.exe', blob: '' } }] })).toEqual({ error: "A .exe file can't be downloaded from a view." })
  expect(filesOf({})).toEqual({ error: 'Invalid params for ui/download-file' })
})
