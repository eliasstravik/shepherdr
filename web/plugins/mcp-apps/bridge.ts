// The host's side of an MCP Apps view (spec 2026-01-26, "Communication Protocol"): JSON-RPC 2.0 over postMessage with
// the sandbox proxy, which passes the view's messages on. Pure: the plugin gives it a way to post, the call it shows
// and what the host can do (Host), so tests drive it with plain objects.

export const PROTOCOL = '2026-01-26'
const SUPPORTED = new Set(['2026-01-26', '2025-11-21'])

export type Rpc = { jsonrpc: '2.0'; id?: string | number | null; method?: string; params?: any; result?: any; error?: { code: number; message: string; data?: unknown } }
export type DisplayMode = 'inline' | 'fullscreen' | 'pip'

export type ViewCall = {
  tool: any
  args: Record<string, unknown>
  state: 'running' | 'done' | 'error' | 'cancelled'
  result?: any
  error?: string
  html: string
  csp?: Record<string, string[] | undefined>
  permissions?: Record<string, object>
}

export interface Host {
  /** a tools/call or resources/read the view asks of its server -> its result; throws { code, message } */
  server(method: 'tools/call' | 'resources/read', params: any): Promise<any>
  openLink(url: string): Promise<void>
  /** the view's words for the chat (ui/message): the host puts them in the message box for the person to send */
  message(text: string): Promise<void>
  /** the host shows the view in this mode now -> the mode it is in */
  setMode(mode: DisplayMode): DisplayMode
  /** the person clicked in the view a moment ago: full screen only follows their click (none: always) */
  gesture?(): boolean
  resize(height: number | undefined, width: number | undefined): void
  context(): Record<string, unknown>
  log?(params: unknown): void
  /** the view is up (ui/notifications/initialized) */
  ready?(): void
  /** the view asks to be closed */
  close?(): void
  /** the view's files for the person (ui/download-file): resolves once they are saved, throws when refused */
  download?(params: unknown): Promise<void>
  /** the view has tools of its own (app tools), or they changed: the host lists them again (listTools) */
  toolsChanged?(): void
}

const err = (code: number, message: string) => ({ code, message })

export class Bridge {
  /** the view said ui/notifications/initialized: the host may now send it notifications (spec) */
  ready = false
  initialized = false
  inputSent = false
  resultSent = false
  mode: DisplayMode = 'inline'
  appModes: DisplayMode[] | null = null
  /** the view said it has tools of its own (appCapabilities.tools) */
  appTools = false
  private n = 0
  private waiting = new Map<string | number, (m: Rpc) => void>()

  constructor(
    private post: (m: Rpc) => void,
    private call: ViewCall,
    private host: Host,
    private info = { name: 'Shepherdr', version: '1' },
  ) {}

  /** a message from the sandbox (the caller checked it came from the proxy's window) */
  async receive(m: Rpc) {
    if (!m || m.jsonrpc !== '2.0') return
    if (m.method === 'ui/notifications/sandbox-proxy-ready') return this.fresh()
    if (m.method && m.id !== undefined && m.id !== null) {
      try {
        const result = await this.request(m.method, m.params ?? {})
        this.post({ jsonrpc: '2.0', id: m.id, result })
      } catch (e: any) {
        this.post({ jsonrpc: '2.0', id: m.id, error: err(typeof e?.code === 'number' ? e.code : -32000, String(e?.message ?? e)) })
      }
      return
    }
    if (m.method) return this.notification(m.method, m.params ?? {})
    if (m.id !== undefined && m.id !== null) {
      const w = this.waiting.get(m.id)
      this.waiting.delete(m.id)
      w?.(m)
    }
  }

  /** the sandbox is (again) ready: a frame that loaded afresh holds a new view that has had nothing yet. The browser
   *  can load a frame again on its own (Safari on an iPad does, to free memory): without this, that view waited for
   *  an input and result the bridge thought it had already sent, and stayed on its own "Loading…" for good. */
  fresh() {
    this.ready = false
    this.initialized = false
    this.inputSent = false
    this.resultSent = false
    this.appModes = null
    this.appTools = false
    for (const w of this.waiting.values()) w({ jsonrpc: '2.0', result: {} })
    this.waiting.clear()
    this.sendResource()
  }

  sendResource() {
    this.post({ jsonrpc: '2.0', method: 'ui/notifications/sandbox-resource-ready', params: { html: this.call.html, csp: this.call.csp ?? {}, permissions: this.call.permissions ?? {} } })
  }

  capabilities() {
    return {
      openLinks: {},
      serverTools: {},
      serverResources: {},
      logging: {},
      message: { text: {} },
      ...(this.host.download ? { downloadFile: {} } : {}),
      sandbox: { csp: this.call.csp ?? {}, permissions: this.call.permissions ?? {} },
    }
  }

  private async request(method: string, p: any): Promise<unknown> {
    switch (method) {
      case 'ui/initialize': {
        // a view says initialize once in its life: a second one is a new view in the same proxy (Safari on an iPad
        // reloads the view's own frame, not the proxy's), which has had nothing yet: it gets its input and result again
        if (this.initialized) this.ready = this.inputSent = this.resultSent = false
        const modes = p?.appCapabilities?.availableDisplayModes
        this.appModes = Array.isArray(modes) ? modes : null
        this.appTools = !!p?.appCapabilities?.tools
        this.initialized = true
        return {
          protocolVersion: SUPPORTED.has(p?.protocolVersion) ? p.protocolVersion : PROTOCOL,
          hostCapabilities: this.capabilities(),
          hostInfo: this.info,
          hostContext: { ...this.host.context(), toolInfo: { tool: this.call.tool }, displayMode: this.mode },
        }
      }
      case 'ping':
        return {}
      case 'tools/call':
      case 'resources/read':
        return this.host.server(method, p)
      case 'ui/open-link': {
        const url = String(p?.url ?? '')
        if (!/^https?:\/\//i.test(url)) throw err(-32602, 'Invalid URL')
        await this.host.openLink(url)
        return {}
      }
      case 'ui/message': {
        const parts = Array.isArray(p?.content) ? p.content : [p?.content]
        const text = parts.filter((c: any) => c?.type === 'text' && typeof c.text === 'string').map((c: any) => c.text).join('\n\n').trim()
        if (!text) throw err(-32602, 'Invalid message format')
        await this.host.message(text)
        return {}
      }
      case 'ui/request-display-mode': {
        const want = p?.mode as DisplayMode
        // only a mode the view said it has, and the host has (inline, fullscreen); else the one it is in. Full screen
        // only right after a click in the view, as hosts ask (a view can't take the screen on its own); back to inline
        // any time
        const can = (want === 'inline' || want === 'fullscreen') && (!this.appModes || this.appModes.includes(want)) && (want !== 'fullscreen' || (this.host.gesture?.() ?? true))
        if (can && want !== this.mode) {
          this.mode = this.host.setMode(want)
          this.contextChanged({ displayMode: this.mode })
        }
        return { mode: this.mode }
      }
      case 'ui/download-file': {
        if (!this.host.download) throw err(-32601, 'Method not found: ui/download-file')
        await this.host.download(p)
        return {}
      }
      // kept by the view's own words, not given to the agent: the host doesn't say it can (hostCapabilities)
      case 'ui/update-model-context':
        return {}
    }
    throw err(-32601, `Method not found: ${method}`)
  }

  private notification(method: string, p: any) {
    switch (method) {
      case 'ui/notifications/initialized':
        this.ready = true
        this.host.ready?.()
        this.sendToolData()
        if (this.appTools) this.host.toolsChanged?.()
        return
      case 'notifications/tools/list_changed':
        this.appTools = true
        this.host.toolsChanged?.()
        return
      case 'ui/notifications/size-changed':
        this.host.resize(typeof p?.height === 'number' ? p.height : undefined, typeof p?.width === 'number' ? p.width : undefined)
        return
      case 'notifications/message':
        this.host.log?.(p)
        return
      case 'ui/notifications/request-teardown':
        this.host.close?.()
        return
    }
  }

  /** the call's input, then its result once it has one (spec: tool-input first, at most once; tool-result after) */
  sendToolData() {
    if (!this.ready) return
    if (!this.inputSent) {
      this.inputSent = true
      this.post({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: this.call.args ?? {} } })
    }
    if (this.resultSent) return
    if (this.call.state === 'done' && this.call.result) {
      this.resultSent = true
      this.post({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: this.call.result })
    } else if (this.call.state === 'error') {
      this.resultSent = true
      this.post({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { content: [{ type: 'text', text: this.call.error ?? 'The tool failed.' }], isError: true } })
    } else if (this.call.state === 'cancelled') {
      this.resultSent = true
      this.post({ jsonrpc: '2.0', method: 'ui/notifications/tool-cancelled', params: { reason: this.call.error ?? 'Cancelled' } })
    }
  }

  /** the call changed (it was running, now it has its result) */
  update(call: Partial<ViewCall>) {
    this.call = { ...this.call, ...call }
    this.sendToolData()
  }

  contextChanged(ctx: Record<string, unknown>) {
    if (this.ready) this.post({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: ctx })
  }

  /** a request of the host's to the view -> its answer; throws on its error, on no answer within `wait` ms, or when the
   *  view loaded afresh meanwhile */
  ask(method: string, params: unknown, wait: number): Promise<any> {
    if (!this.ready) return Promise.reject(new Error("The view isn't ready."))
    const id = `host-${++this.n}`
    return new Promise((done, no) => {
      const t = setTimeout(() => {
        this.waiting.delete(id)
        no(new Error("The view didn't answer in time: the action may still have happened."))
      }, wait)
      this.waiting.set(id, (m) => {
        clearTimeout(t)
        if (m.error) no(new Error(m.error.message || 'The view failed.'))
        else if (m.id === undefined) no(new Error('The view loaded again before it answered.'))
        else done(m.result)
      })
      this.post({ jsonrpc: '2.0', id, method, params })
    })
  }

  /** the view's own tools (app tools: tools/list, host to view) */
  async listTools(): Promise<any[]> {
    if (!this.appTools) return []
    const r = await this.ask('tools/list', {}, 10_000)
    return Array.isArray(r?.tools) ? r.tools : []
  }

  /** one of the view's own tools, run by the view (45 s, as Claude gives it) */
  callTool(name: string, args: unknown, wait = 45_000): Promise<any> {
    return this.ask('tools/call', { name, arguments: args ?? {} }, wait)
  }

  /** before the view goes (spec: ui/resource-teardown, and wait a little for its answer) */
  teardown(reason = 'closed', wait = 500): Promise<void> {
    if (!this.ready) return Promise.resolve()
    const id = `host-${++this.n}`
    return new Promise((done) => {
      const t = setTimeout(() => {
        this.waiting.delete(id)
        done()
      }, wait)
      this.waiting.set(id, () => {
        clearTimeout(t)
        done()
      })
      this.post({ jsonrpc: '2.0', id, method: 'ui/resource-teardown', params: { reason } })
    })
  }
}
