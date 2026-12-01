// The side panel an MCP App's view opens in when it goes full screen on a wide window, as Claude does: the chat stays
// beside it. One view at a time has it. The view itself never moves in the page (a frame moved is a frame reloaded, and
// the view would lose what it holds): the pane only keeps a place, and the view's card lays its frame over that place
// (client.tsx). This is the small store between the two.

export type Rect = { top: number; left: number; width: number; height: number }
export type Owner = {
  /** the card's own key (its call, and the machine it is on) */
  id: string
  /** the view's name, for the pane's header */
  name: string
  /** put the view back in the chat (another view took the panel, or the pane closed) */
  back: () => void
  /** the server whose view it is: a new call of the same server's may replace it */
  server?: string
  /** the person closed it (the pane's X): back in the chat, and it won't open itself again in that chat */
  shut?: () => void
}

let owner: Owner | null = null
let rect: Rect | null = null
const listeners = new Set<() => void>()
const tell = () => listeners.forEach((l) => l())

export const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}
export const ownerNow = () => owner
export const rectNow = () => rect

/** a view takes the panel: the one that had it goes back to the chat */
export function take(o: Owner) {
  const was = owner
  owner = o
  if (was && was.id !== o.id) was.back()
  tell()
}

/** a view leaves the panel (only the one that has it can) */
export function leave(id: string) {
  if (owner?.id !== id) return
  owner = null
  rect = null
  tell()
}

/** the pane's place for the view, measured again as the pane moves or is dragged wider */
export function place(r: Rect | null) {
  const same = r && rect && r.top === rect.top && r.left === rect.left && r.width === rect.width && r.height === rect.height
  if (same || r === rect) return
  rect = r
  tell()
}

/** the pane went (another pane took its place, Back, its Close): the view goes back to the chat */
export function closed() {
  const was = owner
  owner = null
  rect = null
  was?.back()
  tell()
}
