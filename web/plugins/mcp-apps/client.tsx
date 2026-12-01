// MCP Apps in the chat (spec 2026-01-26): a call an agent made to an MCP tool that has a view shows that view under
// its step, the way an MCP Apps host does. The agent reached the server through shepherdr-mcp (service/mcp/gateway.ts),
// which kept the call; the view runs in a sandbox with no origin of its own (service/mcp-apps.ts) and talks to the
// page over postMessage (bridge.ts). A tool the view calls asks the person first (Allow once, Always, No), unless
// they said Always for that tool before.
// Full screen, as Claude shows it: on a wide window the view opens in the right-hand pane with the chat still beside it
// (dock.ts); on a phone, or in a task's thread already in that pane, it takes the screen with the message box at its
// foot, so the person can still write to the agent.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { definePlugin, getDraft, getState, notice, registry, setDraft, setUI, useUI, type Thread } from '@client/kernel.ts'
import { placeholderOf } from '@client/App.tsx'
import { Btn, Hd, I, IB, cx } from '@client/ui.tsx'
import type { Chat, Message } from '@shared/types.ts'
import { Bridge, type DisplayMode, type Rpc } from './bridge.ts'
import { closed, leave, ownerNow, place, rectNow, subscribe, take } from './dock.ts'
import { filesOf, save, type File } from './downloads.ts'
import './mcp-apps.css'

type Call = {
  id: string
  server: string
  tool: string
  def: any
  args: Record<string, unknown>
  state: 'running' | 'done' | 'error' | 'cancelled'
  result?: any
  error?: string
  view?: { uri: string; sha?: string; meta?: any; error?: string }
  live: boolean
}

/** a yes the person is asked for: a view's call to its server's tool, or the agent's call to the view's own tool
 *  (app tools: `tool` is then "view:<name>", `title` its title) */
type Ask = { tool: string; args: unknown; answer: (ok: 'once' | 'always' | null) => void; agent?: boolean; title?: string }

/** the asks waiting, first shown: Always or No answers every one for that tool, Allow once only the first */
export function answerAsks(asks: Ask[], ok: 'once' | 'always' | null): Ask[] {
  const [first, ...rest] = asks
  if (!first) return asks
  first.answer(ok)
  if (ok === 'once') return rest
  for (const a of rest) if (a.tool === first.tool) a.answer(ok)
  return rest.filter((a) => a.tool !== first.tool)
}

const INLINE_MAX = 640
/** chats where the person closed the panel: a view there no longer opens it on its own (Claude's rule) */
const shutIn = new Set<string>()
/** a call this new is one the agent just made (its view may open itself, or replace the panel's); older ones are history */
const FRESH_MS = 120_000

/** whether a view opens beside the chat on its own once it is up (preferredDisplayMode "fullscreen" in its resource's
 *  _meta.ui, or a view that has no inline mode), as Claude does: only a call just made that didn't fail, on a wide
 *  window, a view that has full screen, the panel free or showing the same server's view, and not after the person
 *  closed the panel in this chat */
export function opensItself(o: { prefers?: unknown; modes: string[] | null; state?: string; at?: number; now: number; wide: boolean; pane: string | null; panelServer: string | null; server: string; shut: boolean }): boolean {
  const wants = o.prefers === 'fullscreen' || (!!o.modes && o.modes.includes('fullscreen') && !o.modes.includes('inline'))
  if (!wants || o.state !== 'done' || !o.at || o.now - o.at > FRESH_MS || !o.wide || o.shut) return false
  if (o.modes && !o.modes.includes('fullscreen')) return false
  if (o.pane && o.pane !== PANE) return false
  return o.pane !== PANE || o.panelServer === o.server
}
/** the right-hand pane a view opens in beside the chat */
export const PANE = 'mcp-app'

/** where full screen shows: beside the chat on a wide window, for a view in the middle column; else over the screen
 *  (a phone has no split, and a task's thread in the pane would lose its own place to the view) */
export const sideBySide = (phone: boolean, where: Thread['where']) => !phone && where === 'chat'

/** a click in the view a moment ago: a view goes full screen only on the person's word (hosts' rule). A click in its
 *  frame wakes the page too (the browser passes it to every frame above), so the page can tell. A browser that can't
 *  say lets it through. */
export const clicked = (nav: { userActivation?: { isActive: boolean } } = navigator) => nav.userActivation?.isActive ?? true

/** a link to a server on the agent's own machine (service/local-pages.ts loopbackLink) */
export const loopback = (url: string) => {
  try {
    const u = new URL(url)
    return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)
  } catch {
    return false
  }
}

/** a view's call or HTML. The machine it is on not reachable for a moment (503, or no answer at all: many views
 *  opening at once, a dropped link) is asked again a few times, a little later each time, before it is said
 *  (herdr-core runs 16 commands on a machine at once: opening the app asks more than that), over about 40 s */
export async function getView(url: string, text = false, tries = 8, wait = (n: number) => new Promise((r) => setTimeout(r, 1500 * n)), cache: RequestCache = 'no-store') {
  for (let n = 1; ; n++) {
    const again = n < tries
    try {
      const r = await fetch(url, { headers: { 'x-shepherdr': '1' }, cache })
      if (r.ok) return text ? r.text() : r.json()
      const j = await r.json().catch(() => null)
      if (r.status !== 503 || !again) throw Object.assign(new Error(j?.error ?? `${r.status}`), { final: true })
    } catch (e) {
      if ((e as { final?: boolean }).final || !again) throw e
    }
    await wait(n)
  }
}

/** views' HTML by machine and sha, read once for every card that shows it: every Workbench view is the same page
 *  (about 1 MB), and a chat opening with ten of them read it ten times. Kept in the browser's Cache Storage too (it
 *  never changes for its sha), so the next visit's cards need nothing from the machine; a browser without it (or with
 *  it refused) just reads it. */
const pages = new Map<string, Promise<string>>()
const KEPT = 'shepherdr-views'
const KEEP = 6
async function kept(url: string, key: string, get: typeof getView): Promise<string> {
  const store = await (typeof caches === 'undefined' ? null : caches.open(KEPT).catch(() => null))
  const hit = await store?.match(key).catch(() => undefined)
  if (hit) return hit.text()
  const h = (await get(url, true, undefined, undefined, 'default')) as string
  if (store) {
    void (async () => {
      await store.put(key, new Response(h, { headers: { 'content-type': 'text/plain; charset=utf-8' } }))
      // the newest few: a view's HTML changes when its server's views do
      const keys = await store.keys()
      for (const k of keys.slice(0, Math.max(0, keys.length - KEEP))) await store.delete(k)
    })().catch(() => {})
  }
  return h
}
export function htmlOf(base: string, machine: string | undefined, sha: string, get = getView): Promise<string> {
  const key = `${machine ?? ''}:${sha}`
  let p = pages.get(key)
  if (!p) {
    // kept by machine and sha, not by call: every call showing that view finds it
    p = kept(`${base}/html?sha=${sha}`, `https://views.invalid/${encodeURIComponent(machine ?? '-')}/${sha}`, get)
    pages.set(key, p)
    // one that failed is asked afresh by the next card
    p.catch(() => pages.get(key) === p && pages.delete(key))
    if (pages.size > 8) pages.delete(pages.keys().next().value!)
  }
  return p
}

const dark = () => {
  const t = document.documentElement.dataset.theme
  return t ? t === 'dark' || t === 'night' : matchMedia('(prefers-color-scheme: dark)').matches
}

/** words for what a view asks to run: its input, short */
const brief = (v: unknown) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? {})
  return s.length > 160 ? `${s.slice(0, 160)}…` : s
}

function AppView({ msg, chat, thread }: { msg: Message; chat: Chat; thread: Thread }) {
  const id = msg.app?.id
  // a call an agent on another machine made: read there, through this service (service/mcp/remote.ts)
  const base = msg.app?.machine ? `api/mcp-apps/on/${encodeURIComponent(msg.app.machine)}/${id}` : `api/mcp-apps/${id}`
  const [call, setCall] = useState<Call | null>(null)
  const [html, setHtml] = useState<string | null>(null)
  const [fail, setFail] = useState<string | null>(null)
  const [near, setNear] = useState(false)
  const [height, setHeight] = useState(180)
  // the view has started (it said initialized or its size): until then its card shows a skeleton, not a blank frame
  const [drawn, setDrawn] = useState(false)
  // a view still 0 high a while after its call ended has nothing to show for it (its own choice, as Flowbound's
  // execute with no run, table or workflow): the card folds away. Not at once: a view is 0 high while it loads.
  const [folded, setFolded] = useState(false)
  const [mode, setMode] = useState<DisplayMode>('inline')
  // full screen is beside the chat (the pane) rather than over the screen
  const [side, setSide] = useState(false)
  const [asks, setAsks] = useState<Ask[]>([])
  const ask = asks[0] ?? null
  const answer = (ok: 'once' | 'always' | null) => setAsks((l) => answerAsks(l, ok))
  const [link, setLink] = useState<string | null>(null)
  const [gone, setGone] = useState<string | null>(null)
  // a view's files waiting for the person's Download
  const [dl, setDl] = useState<{ files: File[]; answer: (yes: boolean) => void } | null>(null)
  const saving = useRef(false)
  // the display modes the view says it has (none said: both)
  const [modes, setModes] = useState<string[] | null>(null)
  // app tools: the view's own tools the agent may use while it is open, and the ones the person said Always for
  const appTools = useRef<any[]>([])
  const always = useRef(new Set<string>())
  const box = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const bridge = useRef<Bridge | null>(null)
  const toolsSync = useRef<(() => Promise<void>) | null>(null)
  const modeRef = useRef(mode)
  modeRef.current = mode
  const name = msg.app ? `${msg.app.server} · ${msg.app.tool}` : ''
  // when it last went full screen: the agent's replies since then show over the screen's message box
  const opened = useRef(0)
  // the pane's place, while this view has it
  const rect = useSyncExternalStore(subscribe, () => (ownerNow()?.id === base ? rectNow() : null))

  /** show the view inline or full screen (beside the chat, or over the screen); `tell`: the view didn't ask, so it
   *  hears of it (a mode it asked for is answered by the bridge itself) */
  const show = (m: DisplayMode, tell = false): DisplayMode => {
    if (m === 'fullscreen') {
      const wide = sideBySide(getState().ui.phone, thread.where) && registry.panes.some((p) => p.id === PANE)
      setSide(wide)
      opened.current = Date.now()
      if (wide) {
        take({ id: base, name, server: msg.app?.server, back: () => show('inline', true), shut: () => { shutIn.add(chat.key); show('inline', true) } })
        setUI({ pane: PANE, task: null, art: null, artWide: false })
      }
    } else if (ownerNow()?.id === base) {
      leave(base)
      if (getState().ui.pane === PANE) setUI({ pane: null })
    }
    setMode(m)
    modeRef.current = m
    if (bridge.current) bridge.current.mode = m
    if (tell) bridge.current?.contextChanged({ displayMode: m, containerDimensions: dims() })
    return m
  }
  /** the room the view has: the pane's or the screen's when full, else the chat column's width */
  const dims = () => {
    if (modeRef.current === 'fullscreen') {
      const b = body.current?.getBoundingClientRect()
      return { width: Math.round(b?.width || innerWidth), height: Math.round(b?.height || innerHeight) }
    }
    return { width: box.current?.clientWidth ?? 600, maxHeight: INLINE_MAX }
  }

  // the card goes (its chat closed): the pane it had goes with it
  useEffect(
    () => () => {
      if (ownerNow()?.id !== base) return
      leave(base)
      if (getState().ui.pane === PANE) setUI({ pane: null })
    },
    [base],
  )

  // only once it comes near the screen: a view can be large
  useEffect(() => {
    const el = box.current
    if (!el || near) return
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && setNear(true), { rootMargin: '600px' })
    io.observe(el)
    return () => io.disconnect()
  }, [near])

  // the call, again every 2 s while it runs
  useEffect(() => {
    if (!id || !near) return
    let stop = false
    let t: ReturnType<typeof setTimeout>
    const read = async () => {
      try {
        const c: Call = await getView(base)
        if (stop) return
        setCall(c)
        if (c.state === 'running' || !c.view?.sha) t = setTimeout(read, 2000)
      } catch (e) {
        if (!stop) setFail(String((e as Error).message))
      }
    }
    void read()
    return () => {
      stop = true
      clearTimeout(t)
    }
  }, [id, near])

  const sha = call?.view?.sha
  // a view that names a domain or embeds sites runs at its server's own origin (service/view-origins.ts); the rest,
  // or when that can't be had (no Tailscale here), in the sandbox with no origin
  const meta = call?.view?.meta
  const own = !!meta && ((typeof meta.domain === 'string' && /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i.test(meta.domain)) || (Array.isArray(meta.csp?.frameDomains) && meta.csp.frameDomains.length > 0))
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    if (!sha || src) return
    if (!own) return void setSrc(`${base}/sandbox`)
    let stop = false
    fetch(`${base}/origin`, { method: 'POST', headers: { 'x-shepherdr': '1' } })
      .then((r) => r.json())
      .then((j) => !stop && setSrc(typeof j?.origin === 'string' ? `${j.origin}/sandbox?id=${id}${msg.app?.machine ? `&machine=${encodeURIComponent(msg.app.machine)}` : ''}` : `${base}/sandbox`))
      .catch(() => !stop && setSrc(`${base}/sandbox`))
    return () => {
      stop = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sha, own])
  useEffect(() => {
    if (!id || !sha) return
    let stop = false
    htmlOf(base, msg.app?.machine, sha)
      .then((h) => !stop && setHtml(h))
      .catch((e) => !stop && setFail(e.message))
    return () => {
      stop = true
    }
  }, [id, sha])

  // the bridge, once the HTML is here; the call's result reaches it as it comes
  useEffect(() => {
    if (!call || html === null || !id) return
    const post = (m: Rpc) => frame.current?.contentWindow?.postMessage(m, '*')
    const context = () => {
      return {
        theme: dark() ? 'dark' : 'light',
        styles: { variables: { '--font-sans': getComputedStyle(document.body).fontFamily } },
        displayMode: modeRef.current,
        availableDisplayModes: ['inline', 'fullscreen'],
        containerDimensions: dims(),
        locale: navigator.language,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        userAgent: 'Shepherdr',
        platform: matchMedia('(max-width: 700px)').matches ? 'mobile' : 'web',
        deviceCapabilities: { touch: matchMedia('(pointer: coarse)').matches, hover: matchMedia('(hover: hover)').matches },
      }
    }
    const b = new Bridge(
      post,
      { tool: call.def ?? { name: call.tool }, args: call.args, state: call.state, result: call.result, error: call.error, html, csp: call.view?.meta?.csp, permissions: call.view?.meta?.permissions?.clipboardWrite ? { clipboardWrite: {} } : {} },
      {
        async server(method, params) {
          let ok: 'once' | 'always' | undefined
          for (;;) {
            const r = await fetch(`${base}/call`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-shepherdr': '1' }, body: JSON.stringify({ method, params, ok }) })
            const j = await r.json().catch(() => ({}))
            if (j.ask) {
              const answer = await new Promise<'once' | 'always' | null>((answer) => setAsks((l) => [...l, { tool: String(params?.name ?? ''), args: params?.arguments, answer }]))
              if (!answer) throw { code: -32000, message: 'The person said no.' }
              ok = answer
              continue
            }
            if (j.error) throw j.error
            return j.result
          }
        },
        async openLink(url) {
          // a page on the agent's own machine: opened through Shepherdr, privately, as 127.0.0.1 is no use elsewhere
          if (loopback(url)) {
            setGone(null)
            const r = await fetch(`${base}/page`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-shepherdr': '1' }, body: JSON.stringify({ url }) })
              .then((x) => x.json())
              .catch(() => ({ error: "Shepherdr couldn't be reached to open that page." }))
            if (typeof r?.url !== 'string') return setGone(String(r?.error ?? "That page couldn't be opened."))
            url = r.url
          }
          if (!window.open(url, '_blank', 'noopener,noreferrer')) setLink(url)
        },
        async message(text) {
          const now = getDraft(chat.key)
          setDraft(chat.key, now ? `${now}\n\n${text}` : text)
        },
        setMode: (m) => show(m),
        gesture: () => clicked(),
        // a view that says 0 high has nothing to show for this call (its own choice): the card folds away
        resize(h) {
          if (h !== undefined && h >= 0) setHeight(Math.ceil(h))
          setDrawn(true)
        },
        ready: () => {
          setDrawn(true)
          setModes(b.appModes)
        },
        context,
        close: () => show('inline', true),
        toolsChanged: () => void toolsSync.current?.(),
        async download(p) {
          const files = filesOf(p)
          if ('error' in files) throw { code: -32602, message: files.error }
          if (saving.current) throw { code: -32000, message: 'Another download of this view is waiting.' }
          saving.current = true
          try {
            notice(`The ${msg.app?.server ?? ''} view wants to save ${files.length === 1 ? files[0].name : `${files.length} files`}`, { act: { label: 'Show', run: () => box.current?.scrollIntoView({ block: 'center', behavior: 'smooth' }) } })
            const yes = await new Promise<boolean>((answer) => setDl({ files, answer }))
            if (!yes) throw { code: -32000, message: 'The person said no.' }
            save(files)
          } finally {
            saving.current = false
            setDl(null)
          }
        },
      },
    )
    // the person may have opened it full screen before its view was here: the view starts in that mode
    b.mode = modeRef.current
    bridge.current = b
    const on = (e: MessageEvent) => {
      if (e.source && e.source === frame.current?.contentWindow) void b.receive(e.data)
    }
    addEventListener('message', on)
    // the sandbox loads while the HTML is read: one that is ready already (its ready came before this bridge) gets the
    // view now; one still loading gets it when it says it's ready
    b.sendResource()
    // the theme or the room changing reaches the view: the column's width inline, the pane's or the screen's size full
    let said = ''
    const ro = new ResizeObserver(() => {
      const d = dims()
      if (JSON.stringify(d) === said) return
      said = JSON.stringify(d)
      b.contextChanged({ containerDimensions: d })
    })
    if (box.current) ro.observe(box.current)
    if (body.current) ro.observe(body.current)
    const mq = matchMedia('(prefers-color-scheme: dark)')
    const themed = () => b.contextChanged({ theme: dark() ? 'dark' : 'light' })
    mq.addEventListener('change', themed)
    const mo = new MutationObserver(themed)
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => {
      removeEventListener('message', on)
      ro.disconnect()
      mq.removeEventListener('change', themed)
      mo.disconnect()
      void b.teardown('The chat closed it.')
      bridge.current = null
    }
    // the bridge lives as long as its HTML: a result arriving later is an update, not a new view
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html, id])

  // a view that never says it started still shows, a little later
  useEffect(() => {
    if (html === null || drawn) return
    const t = setTimeout(() => setDrawn(true), 4000)
    return () => clearTimeout(t)
  }, [html, drawn])

  useEffect(() => {
    if (call) bridge.current?.update({ state: call.state, result: call.result, error: call.error })
  }, [call?.state, call?.result, call?.error])

  // app tools: while the view is open here and has tools of its own, the agent may use them (through its server's
  // search and execute, service/mcp/app-tools.ts). This page tells the agent's gateway which there are, waits for the
  // agent's calls, asks the person (unless Always), has the view run them and answers.
  const live = !!call?.live
  for (const t of (call as { always?: string[] } | null)?.always ?? []) if (t.startsWith('view:')) always.current.add(t.slice(5))
  useEffect(() => {
    if (!live || html === null || !id) return
    let stop = false
    let polling = false
    const post = (b: unknown) =>
      fetch(`${base}/app`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-shepherdr': '1' }, body: JSON.stringify(b) }).then(async (r) => ({ status: r.status, j: await r.json().catch(() => ({})) }))
    const run = async (job: { rid: string; name: string; title?: string; input: unknown }) => {
      const key = `view:${job.name}`
      let ok: 'once' | 'always' | null = always.current.has(job.name) ? 'once' : null
      if (!ok) {
        // the card may be far up the chat: a notice says so, and takes the person to it
        notice(`The agent wants to use ${job.name} in the ${msg.app?.server ?? ''} view`, { act: { label: 'Show', run: () => box.current?.scrollIntoView({ block: 'center', behavior: 'smooth' }) } })
        ok = await new Promise<'once' | 'always' | null>((answer) => setAsks((l) => [...l, { tool: key, title: job.title || job.name, args: job.input, answer, agent: true }]))
      }
      if (!ok) return void post({ op: 'answer', rid: job.rid, error: 'The person said no: the tool did not run.' })
      if (ok === 'always') always.current.add(job.name)
      try {
        const result = await bridge.current!.callTool(job.name, job.input)
        await post({ op: 'answer', rid: job.rid, result, ...(ok === 'always' ? { always: job.name } : {}) })
      } catch (e) {
        await post({ op: 'answer', rid: job.rid, error: String((e as Error)?.message ?? e), ...(ok === 'always' ? { always: job.name } : {}) })
      }
    }
    const poll = async () => {
      if (polling) return
      polling = true
      while (!stop && appTools.current.length) {
        const r = await post({ op: 'next' }).catch(() => null)
        if (stop) break
        if (!r || r.status >= 500) await new Promise((w) => setTimeout(w, 3000))
        else if (r.status === 410 || r.j?.error) break
        else if (r.j?.result?.job) void run(r.j.result.job)
      }
      polling = false
    }
    const sync = async () => {
      const b = bridge.current
      if (!b || stop) return
      const tools = await b.listTools().catch(() => [])
      if (stop) return
      appTools.current = tools
      await post({ op: 'tools', label: name, tools }).catch(() => null)
      if (tools.length) void poll()
    }
    toolsSync.current = sync
    if (bridge.current?.appTools && bridge.current.ready) void sync()
    return () => {
      stop = true
      toolsSync.current = null
      if (appTools.current.length) void post({ op: 'tools', tools: [] }).catch(() => null)
      appTools.current = []
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, html, id])

  const done = call?.state !== undefined && call.state !== 'running'
  useEffect(() => {
    setFolded(false)
    if (height !== 0 || !done || html === null) return
    const t = setTimeout(() => setFolded(true), 1500)
    return () => clearTimeout(t)
  }, [height, done, html])

  const full = mode === 'fullscreen'
  const docked = full && side
  // the window became a phone's (or the view's thread moved) while it was beside the chat: a phone has no split, so it
  // takes the screen there instead, the message box at its foot
  const phone = useUI((u) => u.phone)
  useEffect(() => {
    if (!docked || !phone) return
    if (ownerNow()?.id === base) leave(base)
    if (getState().ui.pane === PANE) setUI({ pane: null })
    setSide(false)
    bridge.current?.contextChanged({ containerDimensions: dims() })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docked, phone])
  // a view that prefers full screen opens beside the chat on its own, once, as it comes up (opensItself)
  const tried = useRef(false)
  useEffect(() => {
    if (tried.current || !drawn || !call || !bridge.current?.ready) return
    tried.current = true
    const u = getState().ui
    const o = ownerNow()
    if (opensItself({ prefers: call.view?.meta?.preferredDisplayMode, modes, state: call.state, at: (call as { at?: number }).at, now: Date.now(), wide: sideBySide(u.phone, thread.where), pane: u.pane, panelServer: o?.server ?? null, server: msg.app?.server ?? '', shut: shutIn.has(chat.key) }))
      show('fullscreen', true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawn, call?.state, modes])
  // over the screen, Escape brings it back; beside the chat it stays (Escape there is the message box's)
  useEffect(() => {
    if (!full || side) return
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      show('inline', true)
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [full, side])

  if (!msg.app) return null
  const snap = full && !side ? getState().snap : null
  const err = fail ?? call?.view?.error ?? null
  const empty = folded && !full && !err && height === 0 && !asks.length && !link && !gone && !dl
  const toggle = () => {
    if (full) shutIn.add(chat.key)
    show(full ? 'inline' : 'fullscreen', true)
  }
  // a view with no inline mode shows as a card in the chat: it opens when clicked
  const cardOnly = !!modes && !modes.includes('inline') && modes.includes('fullscreen') && !full
  const Box = registry.views.box
  // beside the chat the frame stays where it is in the page (moving it reloads it) and is laid over the pane's place
  const bodyStyle = docked
    ? { position: 'fixed' as const, top: rect?.top ?? 0, left: rect?.left ?? 0, width: rect?.width ?? 0, height: rect?.height ?? 0, visibility: rect ? undefined : ('hidden' as const) }
    : full
      ? undefined
      : { height: empty ? 1 : Math.min(Math.max(height, 60), INLINE_MAX) }
  return (
    <div ref={box} className={cx('mcpv', full && !side && 'full', docked && 'docked', empty && 'mcpv-none', call?.view?.meta?.prefersBorder === false && 'bare')} aria-hidden={empty || undefined} data-state={call?.state}>
      <div className="mcpv-h">
        <I n="plug" c="s16" />
        <span className="mcpv-n">{name}</span>
        {call?.state === 'running' && <span className="mcpv-s">Running…</span>}
        {call && !call.live && call.state !== 'running' && <span className="mcpv-s">Read only</span>}
        {docked && <span className="mcpv-s">Open beside the chat</span>}
        <IB icon={full ? 'shrink' : 'expand'} label={docked ? 'Back in the chat' : full ? 'Back to the chat' : 'Full screen'} onClick={toggle} />
      </div>
      {err ? (
        <div className="mcpv-e">The view couldn't be shown: {err}</div>
      ) : (
        <div ref={body} className={cx('mcpv-b', cardOnly && 'mcpv-card')} style={cardOnly ? { height: 0 } : bodyStyle}>
          {near && sha && src && <iframe ref={frame} title={name} src={src} sandbox={`allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox${src.startsWith('https://') ? ' allow-same-origin' : ''}`} referrerPolicy="no-referrer" className={cx(!drawn && 'mcpv-wait')} />}
          {!drawn && (
            <div className="mcpv-sk" role="status" aria-label="Loading the view">
              <i />
              <i />
              <i />
            </div>
          )}
        </div>
      )}
      {ask && (
        <div className="mcpv-ask" role="alertdialog" aria-label={ask.agent ? `The agent wants to use ${ask.tool.slice(5)} in the view` : `The view wants to use ${ask.tool}`}>
          <div className="mcpv-q">
            {ask.agent ? (
              <>
                The agent wants to use <b>{ask.tool.slice(5)}</b>{ask.title && ask.title !== ask.tool.slice(5) ? ` (“${ask.title}”, the view's words)` : ''} in the {msg.app.server} view
              </>
            ) : (
              <>
                The view wants to use <b>{ask.tool}</b> on {msg.app.server}
              </>
            )}
            <code>{brief(ask.args)}</code>
          </div>
          <div className="acts">
            <Btn small onClick={() => answer(null)}>No</Btn>
            <Btn small onClick={() => answer('always')}>{ask.agent ? 'Always allow' : 'Always'}</Btn>
            <Btn small kind="pri" onClick={() => answer('once')}>Allow once</Btn>
          </div>
        </div>
      )}
      {cardOnly && !err && (
        <button type="button" className="mcpv-open" onClick={toggle}>
          <I n="expand" c="s16" />
          Open {name}
        </button>
      )}
      {dl && (
        <div className="mcpv-ask" role="alertdialog" aria-label={dl.files.length === 1 ? 'Download file' : 'Download files'}>
          <div className="mcpv-q">
            The view wants to save {dl.files.length === 1 ? 'a file' : `${dl.files.length} files`}
            <code>{dl.files.map((f) => `${f.name} · ${f.bytes.length < 1024 ? `${f.bytes.length} B` : `${Math.ceil(f.bytes.length / 1024)} KB`}`).join('\n')}</code>
          </div>
          <div className="acts">
            <Btn small onClick={() => dl.answer(false)}>Cancel</Btn>
            <Btn small kind="pri" onClick={() => dl.answer(true)}>Download</Btn>
          </div>
        </div>
      )}
      {full && !side && Box && snap && (
        <div className="mcpv-f">
          {(() => {
            // the agent's newest reply since the view took the screen: a line of it, a tap goes back to the chat
            const r = [...(chat.messages ?? [])].reverse().find((m) => m.who === 'agent' && m.text && (m.at ?? 0) >= opened.current - 5_000)
            if (!r?.text) return null
            const words = r.text.replace(/<hc [^>]*\/>/g, '').replace(/[`*_#>]/g, '').replace(/\s+/g, ' ').trim()
            return words ? (
              <button type="button" className="mcpv-last" onClick={toggle} aria-label={`The agent: ${words}. Back to the chat`}>
                <I n="chat" c="s16" />
                <span>{words}</span>
              </button>
            ) : null
          })()}
          <Box thread={thread} placeholder={placeholderOf(snap, thread)} />
        </div>
      )}
      {gone && (
        <div className="mcpv-ask" role="status">
          <div className="mcpv-q">{gone}</div>
          <div className="acts">
            <Btn small onClick={() => setGone(null)}>OK</Btn>
          </div>
        </div>
      )}
      {link && (
        <div className="mcpv-ask">
          <div className="mcpv-q">
            The view wants to open <code>{link}</code>
          </div>
          <div className="acts">
            <Btn small onClick={() => setLink(null)}>No</Btn>
            <Btn small kind="pri" onClick={() => { window.open(link, '_blank', 'noopener,noreferrer'); setLink(null) }}>Open</Btn>
          </div>
        </div>
      )}
    </div>
  )
}

export default definePlugin({
  name: 'mcp-apps',
  setup(reg) {
    reg.messageParts.push({ order: 45, View: AppView })
    reg.panes.push({ id: PANE, View: DockPane, wide: true })
  },
})

/** the pane a full screen view shows in beside the chat: its header, and the place the view's frame is laid over */
function DockPane() {
  const owner = useSyncExternalStore(subscribe, ownerNow)
  const spot = useRef<HTMLDivElement>(null)
  // nothing to show (a link or Back reopened it after its view went): it closes
  useEffect(() => {
    if (!owner) setUI({ pane: null })
  }, [owner])
  // its place, measured every frame while it shows: the pane moves with the list, the sides' swap and a drag
  useEffect(() => {
    let raf = 0
    const measure = () => {
      const r = spot.current?.getBoundingClientRect()
      place(r ? { top: Math.round(r.top), left: Math.round(r.left), width: Math.round(r.width), height: Math.round(r.height) } : null)
      raf = requestAnimationFrame(measure)
    }
    measure()
    return () => {
      cancelAnimationFrame(raf)
      // the pane went (another pane, Back): its view goes back to the chat. Not on a redraw that keeps it open.
      queueMicrotask(() => getState().ui.pane !== PANE && closed())
    }
  }, [])
  return (
    <>
      <Hd title={owner?.name ?? 'View'} pad={4}>
        <IB icon="x" label="Close" onClick={() => (owner?.shut ?? owner?.back)?.()} />
      </Hd>
      <div ref={spot} className="mcpd" />
    </>
  )
}
