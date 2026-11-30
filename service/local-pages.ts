// A view's own page on the person's phone ("Open as page", a link in a view): a view an agent's MCP server shows often
// links to that server's own pages at http://127.0.0.1:<port>/… on the agent's machine, which no other device can open.
// Such a link opens through this service instead, privately:
// - only a loopback address (127.0.0.1, localhost, [::1]) over http, on the machine whose agent made the view; nothing else;
// - each (machine, port) gets its own tailnet HTTPS port on this machine's name (tailscale serve, tailnet only, never
//   funnel), so the page keeps an origin of its own: its /absolute paths and cookies work, and it can't reach the app;
// - every such port leads to one small listener here on 127.0.0.1, which checks the same sign-in as the app (the
//   machine owner's Tailscale login, on a connection tailscaled opened, on its own host), then passes the request on:
//   to 127.0.0.1:<port> here, or to that machine over herdr-core's machine link (curl there).
// Nothing answering there: the page gets plain words instead of a dead link (open() says so before any port is shared).
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { Me } from "./tailscale.ts";
import { runCmd, SERVE_WAIT } from "./tailscale.ts";

export type Target = { machine: string | null; port: number };
export type Page = Target & { https: number };
export type Exec = (machine: string, argv: string[], timeout: number, input?: Uint8Array) => Promise<{ code: number; out: Buffer; err: string }>;

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MACHINE = /^[\w.-]{1,64}$/;
/** the tailnet HTTPS ports a page may get: one each, from here up */
export const FIRST_PAGE_PORT = 20480;
const LAST_PAGE_PORT = 20999;

/** A link to a server on the agent's own machine: its port and the rest (path, query, hash), or null for anything
 *  else (another host, https, a user name in it, no port that makes sense). */
export function loopbackLink(raw: string): { port: number; rest: string } | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "http:" || !LOOPBACK.has(u.hostname) || u.username || u.password) return null;
  const port = u.port ? Number(u.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { port, rest: `${u.pathname}${u.search}${u.hash}` };
}

/** the tailnet HTTPS port for a target: the one it had, else the first free one (not ours, not in tailscale serve's status) */
export function portFor(pages: Page[], t: Target, status: any): number | null {
  const had = pages.find((p) => p.machine === t.machine && p.port === t.port);
  if (had) return had.https;
  const used = new Set<number>([...pages.map((p) => p.https), ...Object.keys(status?.TCP ?? {}).map(Number)]);
  for (let p = FIRST_PAGE_PORT; p <= LAST_PAGE_PORT; p++) if (!used.has(p)) return p;
  return null;
}

const HOP = new Set(["host", "connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection", "te", "trailer", "accept-encoding", "content-length", "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "cookie2"]);

/** what goes on to the server there: the browser's headers without tailnet ones, its own origin put back as the server's */
export function headersOut(h: Headers, own: string, there: string): Headers {
  const out = new Headers();
  h.forEach((v, k) => {
    if (HOP.has(k) || k.startsWith("tailscale-")) return;
    if (k === "origin" || k === "referer") v = v.startsWith(own) ? there + v.slice(own.length) : v;
    out.set(k, v);
  });
  out.set("host", there.slice("http://".length));
  out.set("accept-encoding", "identity");
  return out;
}

const TEXT = /^(text\/|application\/(javascript|json|xml|xhtml\+xml|manifest\+json)|image\/svg)/i;

/** the server's answer, its own address in it (links, redirects) turned into the page's tailnet one */
export function answerBack(status: number, headers: Headers, body: Uint8Array, own: string, port: number): Response {
  const there = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  const swap = (s: string) => there.reduce((x, t) => x.split(t).join(own), s);
  const out = new Headers();
  headers.forEach((v, k) => {
    if (HOP.has(k) || k === "content-encoding" || k === "strict-transport-security" || k === "set-cookie") return;
    out.set(k, k === "location" || k === "content-location" || k === "refresh" ? swap(v) : v);
  });
  for (const c of headers.getSetCookie?.() ?? []) out.append("set-cookie", c);
  const type = headers.get("content-type") ?? "";
  const data = TEXT.test(type) ? new TextEncoder().encode(swap(new TextDecoder().decode(body))) : body;
  return new Response(status === 204 || status === 304 ? null : (data as BodyInit), { status, headers: out });
}

/** curl's -i output: the last header block (after any 100 Continue) and the body */
export function parseCurl(out: Buffer): { status: number; headers: Headers; body: Uint8Array } | null {
  let at = 0;
  for (;;) {
    const end = out.indexOf("\r\n\r\n", at);
    if (end < 0) return null;
    const head = out.subarray(at, end).toString("latin1").split("\r\n");
    const m = /^HTTP\/[\d.]+ (\d{3})/.exec(head[0] ?? "");
    if (!m) return null;
    const status = Number(m[1]);
    at = end + 4;
    if (status >= 100 && status < 200) continue;
    const headers = new Headers();
    for (const l of head.slice(1)) {
      const i = l.indexOf(":");
      if (i > 0) headers.append(l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim());
    }
    return { status, headers, body: out.subarray(at) };
  }
}

/** curl on that machine for one request (argv only, no shell; the body on stdin) */
export function curlArgv(method: string, url: string, h: Headers, hasBody: boolean): string[] {
  const a = ["curl", "-sS", "-i", "--max-time", "25", "--globoff", ...(method === "HEAD" ? ["-I"] : ["-X", method])];
  h.forEach((v, k) => { if (k !== "host") a.push("-H", `${k}: ${v}`); });
  if (hasBody) a.push("--data-binary", "@-");
  a.push(url);
  return a;
}

/** plain words for a page nothing answers on */
export const notRunning = (t: Target) => `Nothing answers at 127.0.0.1:${t.port}${t.machine ? ` on ${t.machine}` : ""} right now. Ask the agent to start it again, then try once more.`;

const plain = (text: string, status: number) => new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Not open</title><body style="font:16px/1.5 system-ui,sans-serif;max-width:32em;margin:3em auto;padding:0 16px;color:#333">${text.replace(/[<&]/g, (c) => (c === "<" ? "&lt;" : "&amp;"))}</body>`, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });

export type PagesOpts = {
  data: string;
  me: () => Me | null;
  exec: Exec;
  /** the connection came from tailscaled (peer.ts), by the caller's port and this listener's */
  trusted: (callerPort: number | undefined, listenPort: number) => boolean;
  /** machines this service is linked to */
  machines: () => string[];
  tailscale?: (args: string[]) => Promise<{ ok: boolean; out: string; err: string }>;
  listen?: (fetch: (req: Request, srv: any) => Promise<Response>, port: number) => { port?: number };
};

export class LocalPages {
  private file: string;
  private pages: Page[] = [];
  private wanted = 0;
  private server: { port?: number } | null = null;
  private ts: NonNullable<PagesOpts["tailscale"]>;

  constructor(private o: PagesOpts) {
    this.file = join(o.data, "local-pages.json");
    this.ts = o.tailscale ?? ((args) => runCmd(["tailscale", ...args], SERVE_WAIT));
    try {
      const j = JSON.parse(readFileSync(this.file, "utf8"));
      this.wanted = Number(j.listen) || 0;
      this.pages = (Array.isArray(j.pages) ? j.pages : []).filter((p: any) => Number.isInteger(p?.port) && Number.isInteger(p?.https) && (p.machine === null || MACHINE.test(String(p.machine))));
    } catch {}
  }

  private save() {
    try {
      writeFileSync(`${this.file}.tmp`, JSON.stringify({ listen: this.server?.port ?? this.wanted, pages: this.pages }));
      renameSync(`${this.file}.tmp`, this.file);
    } catch {}
  }

  /** the listener, up (the port it had before when it can, so shares made then still lead here) */
  private up(): number {
    if (this.server) return this.server.port ?? 0;
    const listen = this.o.listen ?? ((fetch, port) => Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 60, fetch }));
    try { this.server = listen((r, s) => this.serve(r, s), this.wanted); }
    catch { this.server = listen((r, s) => this.serve(r, s), 0); }
    return this.server.port ?? 0;
  }

  /** Whether something answers at the target now (any HTTP answer counts). */
  async reachable(t: Target): Promise<boolean> {
    try {
      if (!t.machine) {
        await fetch(`http://127.0.0.1:${t.port}/`, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(4000) });
        return true;
      }
      const r = await this.o.exec(t.machine, ["curl", "-sS", "-o", "/dev/null", "--max-time", "4", `http://127.0.0.1:${t.port}/`], 8);
      return r.code === 0;
    } catch {
      return false;
    }
  }

  /** the listener, at start, when pages were shared before (their tailnet ports still lead to its port) */
  start() { if (this.pages.length) this.up(); }

  /** The page's tailnet link, shared now, or plain words why it can't open. */
  async open(machine: string | null, link: string): Promise<{ url: string } | { error: string }> {
    const l = loopbackLink(link);
    if (!l) return { error: "Only a page on the agent's own machine (http://127.0.0.1:…) opens here." };
    if (machine !== null && (!MACHINE.test(machine) || !this.o.machines().includes(machine))) return { error: `${machine} isn't linked to this machine right now.` };
    const me = this.o.me();
    if (!me) return { error: "Tailscale isn't running here, so the page can't be shared privately." };
    const t: Target = { machine, port: l.port };
    if (!(await this.reachable(t))) return { error: notRunning(t) };
    const listen = this.up();
    const st = await this.ts(["serve", "status", "--json"]);
    let status: any = {};
    try { status = st.ok ? JSON.parse(st.out || "{}") : {}; } catch {}
    const https = portFor(this.pages, t, status);
    if (!https) return { error: "Every port for pages is taken." };
    const key = `${me.dns}:${https}`;
    if (status?.AllowFunnel?.[key]) return { error: "Funnel is on for that port: Shepherdr won't share a page there." };
    const ours = `http://127.0.0.1:${listen}`;
    if (status?.Web?.[key]?.Handlers?.["/"]?.Proxy !== ours) {
      const r = await this.ts(["serve", "--bg", `--https=${https}`, String(listen)]);
      if (!r.ok) return { error: `The page couldn't be shared: ${(r.err || r.out).trim().split("\n")[0] || "tailscale serve failed"}` };
    }
    if (!this.pages.some((p) => p.https === https)) this.pages.push({ ...t, https });
    this.save();
    return { url: `https://${me.dns}:${https}${l.rest}` };
  }

  /** One request to a page's tailnet port. */
  async serve(req: Request, srv: any): Promise<Response> {
    const me = this.o.me();
    const host = (req.headers.get("host") ?? "").toLowerCase();
    const login = req.headers.get("tailscale-user-login");
    if (!me || login === null) return plain("Only through Tailscale.", 403);
    if (!this.o.trusted(srv?.requestIP?.(req)?.port, this.server?.port ?? 0)) return plain("Not from Tailscale.", 403);
    if (login !== me.login) return plain("Only this machine's owner can open this page.", 403);
    const page = this.pages.find((p) => host === `${me.dns}:${p.https}`);
    if (!page) return plain("This page isn't shared any more. Open it again from the chat.", 404);
    const own = `https://${me.dns}:${page.https}`;
    const h = req.headers;
    // its own page's requests only: another site can link to it (a top-level visit), never send to it or load it
    const site = h.get("sec-fetch-site");
    const read = req.method === "GET" || req.method === "HEAD";
    if (!read && h.get("origin") !== own) return plain("Only the page itself can send here.", 403);
    if (site === "cross-site" && !(read && h.get("sec-fetch-mode") === "navigate")) return plain("Not from another site.", 403);
    if ((h.get("upgrade") ?? "").toLowerCase() === "websocket") return plain("Live connections aren't passed on.", 501);
    const there = `http://127.0.0.1:${page.port}`;
    const url = new URL(req.url);
    const path = `${url.pathname}${url.search}`;
    const out = headersOut(h, own, there);
    const body = read ? null : new Uint8Array(await req.arrayBuffer());
    try {
      if (!page.machine) {
        const r = await fetch(there + path, { method: req.method, headers: out, body, redirect: "manual", signal: AbortSignal.timeout(30_000) });
        return answerBack(r.status, r.headers, new Uint8Array(await r.arrayBuffer()), own, page.port);
      }
      const r = await this.o.exec(page.machine, curlArgv(req.method, there + path, out, !!body), 30, body ?? undefined);
      const got = r.code === 0 ? parseCurl(r.out) : null;
      if (!got) return plain(notRunning(page), 502);
      return answerBack(got.status, got.headers, got.body, own, page.port);
    } catch {
      return plain(notRunning(page), 502);
    }
  }
}
