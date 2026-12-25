// Selecting text in a terminal with the mouse (#1705). The box over xterm takes every pointer event, so xterm's own
// selection never starts: the drag is turned into cells here and handed to xterm, which draws it and gives its text.
export interface Cell { col: number; row: number }

/** what xterm selects for a drag from one cell to another, both included: its start and length; null: nothing dragged */
export function span(a: Cell, b: Cell, cols: number): { col: number; row: number; length: number } | null {
  if (a.col === b.col && a.row === b.row) return null
  const [from, to] = a.row < b.row || (a.row === b.row && a.col <= b.col) ? [a, b] : [b, a]
  return { ...from, length: (to.row - from.row) * cols + to.col - from.col + 1 }
}

/** the word at a cell (a double click): anything between spaces, quotes and brackets; null on a gap */
export function wordAt(line: string, col: number): { col: number; length: number } | null {
  const part = (c: string | undefined) => !!c && !/[\s"'`()[\]{}<>|│]/.test(c)
  if (!part(line[col])) return null
  let from = col, to = col
  while (part(line[from - 1])) from--
  while (part(line[to + 1])) to++
  return { col: from, length: to - from + 1 }
}

/** a key that copies what is selected: Cmd+C, Ctrl+Shift+C, and Ctrl+C while something is (with nothing selected it
 *  is the terminal's own: stop) */
export const copies = (e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean }, selected: boolean) =>
  selected && !e.altKey && e.key.toLowerCase() === 'c' && (e.metaKey || e.ctrlKey)
