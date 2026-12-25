import { afterEach, expect, test } from 'bun:test'
import { connectTerminal, streamInput } from './stream.ts'

const real = { WebSocket: globalThis.WebSocket, location: (globalThis as any).location }
afterEach(() => Object.assign(globalThis, real))

test('a terminal shown twice: closing one leaves the other taking keys (#1641)', () => {
  const sockets: any[] = []
  class WS {
    static OPEN = 1
    static CONNECTING = 0
    readyState = 1
    bufferedAmount = 0
    sent: any[] = []
    constructor() { sockets.push(this) }
    send(t: string) { this.sent.push(JSON.parse(t)) }
    close() { this.readyState = 3 }
  }
  Object.assign(globalThis, { WebSocket: WS, location: { href: 'https://x.test/', protocol: 'https:' } })
  const open = () => connectTerminal('t:t1', () => {}, () => {}, () => {}, () => {})
  const card = open(), full = open()
  const typed = (i: number) => sockets[i].sent.filter((m: any) => m.type === 'keys').length
  streamInput('t:t1', { type: 'keys', keys: ['down'] })
  expect([typed(0), typed(1)]).toEqual([0, 1])
  full.close()
  streamInput('t:t1', { type: 'keys', keys: ['enter'] })
  expect([typed(0), typed(1)]).toEqual([1, 1])
  card.close()
  streamInput('t:t1', { type: 'keys', keys: ['enter'] })
  expect([typed(0), typed(1)]).toEqual([1, 1])
})
