/** Only mounted visible panels own a socket. Typed input is never buffered or replayed. A dropped socket reconnects;
 *  your own shell that ended (Ctrl+D, exit: the service says "ended") does not, as a reconnect would start a new one. */
type Input = { type: 'keys'; keys: string[] } | { type: 'text'; text: string } | { type: 'resize'; cols: number; rows: number }
/** a terminal can show in two places at once (its card and its full view): keys go through the one opened last that is
 *  still open. (One each per terminal: closing the second left the first showing a live screen that took no keys, #1641) */
const inputs = new Map<string, ((message: Input) => void)[]>()
export function streamInput(chat: string, message: Input) {
  inputs.get(chat)?.at(-1)?.(message)
}
const leave = (chat: string, input: (message: Input) => void) => {
  const left = (inputs.get(chat) ?? []).filter((x) => x !== input)
  if (left.length) inputs.set(chat, left)
  else inputs.delete(chat)
}
/** a socket that neither opens nor fails in this long is tried again */
const OPEN_WAIT = 10_000
export function connectTerminal(chat: string, output: (bytes: Uint8Array, done: () => void) => void,
  reset: () => void, size: (cols: number, rows: number) => void, status: (text: string) => void, ended: () => void = () => {}) {
  let disposed = false, socket: WebSocket | undefined, retry: ReturnType<typeof setTimeout> | undefined
  let attempt = 0, queued = 0, serial = 0, acknowledged = 0, painting = 0, uncertain = false
  const send = (message: object) => {
    if (socket?.readyState !== WebSocket.OPEN) { status('Reconnecting… Input was not sent.'); return }
    if (socket.bufferedAmount > 64 * 1024 || serial - acknowledged >= 64) { status('Terminal is catching up. Input was not sent.'); return }
    socket.send(JSON.stringify({ ...message, id: ++serial }))
  }
  const input = (message: Parameters<typeof streamInput>[1]) => send(message)
  inputs.set(chat, [...(inputs.get(chat) ?? []), input])
  const connect = () => {
    if (disposed) return
    const url = new URL('api/terminal', location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'; url.search = ''; url.searchParams.set('chat', chat)
    const ws = socket = new WebSocket(url); ws.binaryType = 'arraybuffer'
    const generation = ++painting
    const slow = setTimeout(() => { if (ws.readyState === WebSocket.CONNECTING) ws.close() }, OPEN_WAIT)
    ws.onopen = () => { clearTimeout(slow); serial = 0; acknowledged = 0; queued = 0; reset(); status(uncertain ? 'Reconnected. Last input may have arrived; check before typing it again.' : ''); send({ type: 'open' }); attempt = 0 }
    ws.onmessage = event => {
      if (socket !== ws || disposed) return
      if (typeof event.data === 'string') {
        try {
          const said = JSON.parse(event.data)
          if (said.type === 'ack' && Number.isSafeInteger(said.id)) acknowledged = Math.max(acknowledged, said.id)
          else if (said.type === 'size' && Number.isInteger(said.cols) && Number.isInteger(said.rows)) size(said.cols, said.rows)
          else if (said.type === 'ended') { disposed = true; clearTimeout(retry); leave(chat, input); ws.close(); ended() }
        } catch { ws.close() }
      } else {
        const bytes = new Uint8Array(event.data)
        queued += bytes.length
        if (queued > 1024 * 1024) { ws.close(); return }
        output(bytes, () => { if (painting === generation) queued -= bytes.length })
      }
    }
    ws.onclose = () => {
      clearTimeout(slow)
      if (disposed || socket !== ws) return
      uncertain ||= serial > acknowledged
      status(uncertain ? 'Disconnected. Last input may have arrived; check before typing it again.' : 'Reconnecting…')
      retry = setTimeout(connect, Math.min(5000, 250 * 2 ** Math.min(attempt++, 5)))
    }
    ws.onerror = () => ws.close()
  }
  connect()
  return {
    close() { disposed = true; clearTimeout(retry); leave(chat, input); socket?.close() },
  }
}
