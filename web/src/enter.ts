// Enter in the message box. It sends, and Shift+Enter adds a line, on every device. An on-screen keyboard has no
// Shift+Enter (#1658), so a device with no mouse or trackpad has a switch (Settings › General): off, its keyboard's
// Enter adds a line and only the Send button sends. A hardware keyboard on such a device still sends.
import { useSyncExternalStore } from 'react'

const KEY = 'shepherdr.enterAddsLine'

/** No mouse or trackpad anywhere, only a finger: a phone, or a tablet without a trackpad */
export function touchOnly(): boolean {
  if (typeof matchMedia !== 'function') return false
  return !matchMedia('(any-pointer: fine)').matches && matchMedia('(any-pointer: coarse)').matches
}

export type EnterKey = { key: string; shiftKey: boolean; isComposing?: boolean; keyCode?: number }

/** Does this key send? Enter alone (not Shift+Enter, not while an IME is composing a word), unless it is typed on an
 *  on-screen keyboard whose Enter adds a line (`adds`). */
export function enterSends(e: EnterKey, adds: boolean, keyboardUp: boolean): boolean {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return false
  return !(adds && keyboardUp)
}

let addsLine = false
try {
  addsLine = typeof localStorage !== 'undefined' && localStorage.getItem(KEY) === '1'
} catch {}
const listeners = new Set<() => void>()

/** the switch: does Enter send on this device? (kept on this device only) */
export function setEnterSends(v: boolean) {
  addsLine = !v
  try {
    if (v) localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, '1')
  } catch {
    /* a private window: until it closes */
  }
  for (const l of listeners) l()
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}
/** true where Enter adds a line: the switch is off, on a device that has it */
export const useEnterAddsLine = () => useSyncExternalStore(subscribe, () => addsLine && touchOnly(), () => false)
