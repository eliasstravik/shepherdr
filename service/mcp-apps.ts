// MCP Apps views in the chat (spec 2026-01-26): what the page reads of a call the gateway kept (service/mcp/), the
// sandbox the view runs in, and the calls a view makes, back through the gateway on the agent's own link.
//   GET  /api/mcp-apps/<id>          the call: server, tool, input, result, state, the view's address and _meta.ui,
//                                    whether its gateway still runs (a view's calls need it), whether a tool needs a yes
//   GET  /api/mcp-apps/<id>/html     the view's HTML, as text (the page hands it to the sandbox); ?sha=<its sha> asks
//                                    for that very HTML, which the browser then keeps (it never changes), gzipped
//   GET  /api/mcp-apps/<id>/sandbox  the sandbox proxy: a page with no origin of its own (CSP sandbox, no
//                                    allow-same-origin), under the view's CSP, which loads the view and passes messages
//   POST /api/mcp-apps/<id>/call     { method: "tools/call" | "resources/read", params, ok?: "once" | "always" }: a tool
//                                    call runs only once the person said yes (ok) or always lets that tool
//   POST /api/mcp-apps/<id>/page     { url }: a link of the view's to a server on the agent's own machine
//                                    (http://127.0.0.1:<port>/…), as a private tailnet link (local-pages.ts) or plain
//                                    words why it can't open
//   POST /api/mcp-apps/<id>/app      app tools (mcp/app-tools.ts), to the gateway that made the call:
//                                    { op: "tools", label, tools }  the tools the open view has now (none: it closed)
//                                    { op: "next" }                 waits a while for the agent's next call to them
//                                    { op: "answer", rid, result | error, always? }  the view's answer (always: the
//                                    person's Always for that tool, kept as "<server>/view:<tool>")
//   POST /api/mcp-apps/<id>/origin   its server's views' own origin (view-origins.ts), for views that name a domain or
//                                    embed sites: { origin } (its sandbox is <origin>/sandbox?id=…), or { error }
//   …/on/<machine>/<id>[/html|/sandbox|/call|/page|/app|/origin]  the same for a call an agent on another machine made (mcp/remote.ts):
//                                    read there over herdr-core's machine link; the yes is asked here all the same
import { createHash } from "node:crypto";
import { brotliCompressSync, constants as zlib } from "node:zlib";
import { allow, allowed, cspOf, grantedOf, readCall, readHtml, wantsOrigin, type CallRecord } from "./mcp/records.ts";
import type { ViewOrigins } from "./view-origins.ts";
import { askGateway, callThere, liveGateway } from "./mcp/gateway.ts";
import { MACHINE, type RemoteCalls } from "./mcp/remote.ts";
import type { LocalPages } from "./local-pages.ts";

export { askGateway, liveGateway };

/** whose Always a tool's yes is: the server's name, with its machine's when it runs on another one */
export const allowKey = (server: string, machine: string | null = null) => (machine ? `${machine}:${server}` : server);

/** how long the HTML and sandbox of a call just read take it as it was (its view's sha and CSP don't change) */
const RECENT_MS = 60_000;

/** a view's HTML compressed (br or gzip), by its sha: the same view in many cards is compressed once */
const zipped = new Map<string, Uint8Array<ArrayBuffer>>();
function zipOf(sha: string, html: string, how: "br" | "gzip"): Uint8Array<ArrayBuffer> {
  const key = `${how}:${sha}`;
  let z = zipped.get(key);
  if (!z) {
    const b = Buffer.from(html, "utf8");
    z = new Uint8Array(how === "br" ? brotliCompressSync(b, { params: { [zlib.BROTLI_PARAM_QUALITY]: 9 } }) : Bun.gzipSync(b));
    zipped.set(key, z);
    if (zipped.size > 16) zipped.delete(zipped.keys().next().value!);
  }
  return z;
}

/** A view's HTML. Asked for by its sha (?sha=) and that is its sha: the browser may keep it for good (it never changes
 *  for that sha). Compressed when the browser takes it (Workbench's ~1.1 MB page: ~300 KB), which a phone feels most. */
export function htmlResponse(req: Request, html: string, sha: string | null, want: string | null): Response {
  const keep = !!want && want === sha;
  const headers: Record<string, string> = {
    "content-type": "text/plain; charset=utf-8", "cache-control": keep ? "private, max-age=31536000, immutable" : "no-store",
    "content-security-policy": "sandbox; default-src 'none'", "x-content-type-options": "nosniff", vary: "accept-encoding",
  };
  const takes = req.headers.get("accept-encoding") ?? "";
  const how = /\bbr\b/.test(takes) ? "br" : /\bgzip\b/.test(takes) ? "gzip" : null;
  if (sha && how) return new Response(zipOf(sha, html, how), { headers: { ...headers, "content-encoding": how } });
  return new Response(html, { headers });
}

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** A plain link in a view to a server on its agent's machine (http://127.0.0.1:<port>/…) goes to the host as
 *  ui/open-link, which opens it through this service (local-pages.ts): opened as it is, the phone can't reach it. On
 *  window, after the view's own handlers: a link the view already handled (preventDefault) is left alone. */
export const LINKS = `<script>(function(){var n=0;window.addEventListener("click",function(e){if(e.defaultPrevented||e.button)return;var a=e.target&&e.target.closest&&e.target.closest("a[href]");if(!a)return;var h=a.href;if(!/^http:\\/\\/(127\\.0\\.0\\.1|localhost|\\[::1\\])(:\\d+)?(\\/|[?#]|$)/i.test(h))return;e.preventDefault();parent.postMessage({jsonrpc:"2.0",id:"shepherdr-link-"+(++n),method:"ui/open-link",params:{url:h}},"*")})})()</script>`;

/** the sandbox proxy (spec: Sandbox proxy). Its own origin is none (opaque), so it can't reach the app's; the view
 *  is its inner frame, written from the HTML the page sends (ui/notifications/sandbox-resource-ready), and inherits
 *  this page's CSP, which is the view's (cspOf). Every message that isn't a sandbox-* one passes through as it is. */
export function sandboxPage(csp: string, allowAttr: string, own = false): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${csp.replace(/"/g, "&quot;")}">${LINKS}`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body{margin:0;padding:0;height:100%;overflow:hidden;background:transparent}iframe{border:0;width:100%;height:100%;display:block;background:transparent}</style>
</head><body><script>
(function () {
  var host = window.parent, inner = null, META = ${JSON.stringify(meta).replace(/</g, "\\u003c")}, ALLOW = ${JSON.stringify(allowAttr)}, OWN = ${own ? "true" : "false"};
  var sandboxMsg = function (d) { return typeof d.method === "string" && d.method.indexOf("ui/notifications/sandbox-") === 0; };
  // the view's HTML with its CSP first in its head (the header this page came with applies too); <head> itself, never
  // a <header> further on (inside a script's string, Workbench's views: what went there broke the script)
  function withCsp(html) {
    var m = /<head(?:\\s[^>]*)?>/i.exec(html);
    if (m) return html.slice(0, m.index + m[0].length) + META + html.slice(m.index + m[0].length);
    var h = /<html(?:\\s[^>]*)?>/i.exec(html);
    if (h) return html.slice(0, h.index + h[0].length) + "<head>" + META + "</head>" + html.slice(h.index + h[0].length);
    return META + html;
  }
  function load(p) {
    if (inner || !p || typeof p.html !== "string") return;
    inner = document.createElement("iframe");
    inner.setAttribute("sandbox", "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox" + (OWN ? " allow-same-origin" : ""));
    if (ALLOW) inner.setAttribute("allow", ALLOW);
    inner.setAttribute("title", "View");
    inner.srcdoc = withCsp(p.html);
    document.body.appendChild(inner);
  }
  window.addEventListener("message", function (e) {
    var d = e.data;
    if (!d || d.jsonrpc !== "2.0") return;
    if (e.source === host) {
      if (d.method === "ui/notifications/sandbox-resource-ready") return load(d.params);
      if (sandboxMsg(d)) return;
      if (inner && inner.contentWindow) inner.contentWindow.postMessage(d, "*");
    } else if (inner && e.source === inner.contentWindow) {
      if (sandboxMsg(d)) return;
      host.postMessage(d, "*");
    }
  });
  host.postMessage({ jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready", params: {} }, "*");
})();
</script></body></html>`;
}

/** the tools of a server the person said Always for */
const alwaysOf = (key: string, allowList: Record<string, boolean>) =>
  Object.keys(allowList).filter((k) => k.startsWith(`${key}/`)).map((k) => k.slice(key.length + 1));

/** the call as the page reads it: no paths of this machine */
export function publicCall(r: CallRecord, allowList: Record<string, boolean>) {
  return { ...callThere(r), always: alwaysOf(r.server, allowList) };
}

/** A call, wherever it was made: here (read from this service's folder) or on another machine (read there). */
type Where = {
  call: any;
  /** the HTML and its sha (sha256 of it) */
  html(): Promise<{ html: string; sha: string } | null>;
  ask(method: string, params: unknown): Promise<{ result?: any; error?: { code?: number; message: string }; closed?: boolean }>;
};

/** a call's sandbox proxy as its server's own origin serves it (view-origins.ts): the frame keeps that origin */
export async function ownSandbox(data: string, remote: RemoteCalls | null, machine: string | null, id: string): Promise<{ server: string; page: string; csp: string } | null> {
  const r: any = machine ? await remote?.get(machine, id, RECENT_MS) : readCall(data, id);
  if (!r || !wantsOrigin(r.view?.meta)) return null;
  const csp = cspOf(r.view?.meta?.csp);
  const allowAttr = grantedOf(r.view?.meta?.permissions).clipboardWrite ? "clipboard-write" : "";
  return { server: String(r.server ?? ""), page: sandboxPage(csp, allowAttr, true), csp };
}

export async function mcpAppsRoute(req: Request, path: string, data: string, remote: RemoteCalls | null = null, pages: LocalPages | null = null, origins: ViewOrigins | null = null): Promise<Response | null> {
  const m = /^\/api\/mcp-apps\/(?:on\/([^/]+)\/)?([a-f0-9]{20})(?:\/(html|sandbox|call|page|app|origin))?$/.exec(path);
  if (!m) return path.startsWith("/api/mcp-apps/") ? json({ error: "not found" }, 404) : null;
  const machine = m[1] ?? null, id = m[2];
  if (machine && (!MACHINE.test(machine) || !remote)) return json({ error: "No such machine." }, 404);
  let at: Where | null = null;
  const what = m[3] ?? "";
  const want = new URL(req.url).searchParams.get("sha");
  // that machine not reachable for a moment: the page asks again (503), never "No such view." for good
  const later = (e: unknown) => json({ error: String((e as Error)?.message ?? e), again: true }, 503);
  if (machine) {
    // a view's HTML read before, asked for by its sha: no need to ask that machine anything
    if (req.method === "GET" && what === "html" && want && /^[a-f0-9]{64}$/.test(want)) {
      const had = remote!.kept(machine, want);
      if (had !== null) return htmlResponse(req, had, want, want);
    }
    let c: any;
    // the page reads the call itself fresh; its HTML and sandbox right after go by that read
    try { c = await remote!.get(machine, id, what === "html" || what === "sandbox" ? RECENT_MS : 0); } catch (e) { return later(e); }
    if (c) at = { call: c, html: async () => {
      const h = await remote!.html(machine, id, c.view?.sha);
      return h === null ? null : { html: h, sha: createHash("sha256").update(h).digest("hex") };
    }, ask: (method, params) => remote!.call(machine, id, method, params) };
  } else {
    const r = readCall(data, id);
    if (r) at = {
      call: callThere(r),
      html: async () => { const sha = r.view?.sha; const h = sha ? readHtml(data, sha) : null; return h === null ? null : { html: h, sha: sha! }; },
      ask: async (method, params) => (liveGateway(r) ? askGateway(r.gateway.sock, method, params) : { closed: true, error: { code: -32000, message: "The agent that made this view has closed its link to the MCP server." } }),
    };
  }
  if (!at) return json({ error: "No such view." }, 404);
  const r = at.call;
  const key = allowKey(String(r.server ?? ""), machine);
  if (req.method === "GET" && what === "") return json({ ...r, always: alwaysOf(key, allowed(data)) });
  if (req.method === "GET" && what === "html") {
    let got: { html: string; sha: string } | null = null;
    try { got = r.view?.sha ? await at.html() : null; } catch (e) { return later(e); }
    return got === null ? json({ error: r.view?.error ?? "The view isn't here yet." }, 404) : htmlResponse(req, got.html, got.sha, want);
  }
  if (req.method === "GET" && what === "sandbox") {
    const csp = cspOf(r.view?.meta?.csp);
    const allowAttr = grantedOf(r.view?.meta?.permissions).clipboardWrite ? "clipboard-write" : "";
    // CSP sandbox without allow-same-origin: an origin of its own (opaque), never the app's
    return new Response(sandboxPage(csp, allowAttr), { headers: {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
      "content-security-policy": `sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox; ${csp}`,
    } });
  }
  if (req.method === "POST" && what === "page") {
    // the machine is the view's own: its agent's (none: this one)
    const body = await req.json().catch(() => null) as { url?: unknown } | null;
    if (!pages) return json({ error: "Pages can't be opened from here." }, 404);
    const r = await pages.open(machine, String(body?.url ?? ""));
    return json(r, "url" in r ? 200 : 422);
  }
  if (req.method === "POST" && what === "origin") {
    if (!wantsOrigin(r.view?.meta)) return json({ error: "This view keeps the plain sandbox." }, 422);
    if (!origins) return json({ error: "Views can't get an origin of their own here." }, 404);
    const o = await origins.open(machine, String(r.server ?? ""));
    return json(o, "origin" in o ? 200 : 422);
  }
  if (req.method === "POST" && what === "app") {
    const b = await req.json().catch(() => null) as { op?: string; label?: unknown; tools?: unknown; rid?: unknown; result?: unknown; error?: unknown; always?: unknown } | null;
    if (!r.live) return json({ error: { code: -32000, message: "The agent that made this view has closed its link to the MCP server." } }, 410);
    let a: Awaited<ReturnType<Where["ask"]>>;
    if (b?.op === "tools") a = await at.ask("shepherdr/app-tools", { call: id, label: String(b.label ?? "").slice(0, 120), tools: b.tools });
    else if (b?.op === "next") a = await at.ask("shepherdr/app-next", { call: id, wait: 20_000 });
    else if (b?.op === "answer") {
      if (typeof b.always === "string" && b.always) allow(data, key, `view:${b.always}`);
      a = await at.ask("shepherdr/app-answer", { call: id, rid: String(b.rid ?? ""), ...(b.error !== undefined ? { error: String(b.error) } : { result: b.result }) });
    } else return json({ error: { code: -32602, message: "Which op?" } }, 400);
    if (a.closed) return json({ error: a.error }, 410);
    return json({ result: a.result, error: a.error });
  }
  if (req.method === "POST" && what === "call") {
    const body = await req.json().catch(() => null) as { method?: string; params?: any; ok?: string } | null;
    const method = String(body?.method ?? "");
    if (method !== "tools/call" && method !== "resources/read") return json({ error: { code: -32601, message: `A view may not ask ${method}.` } }, 400);
    if (method === "tools/call") {
      const tool = String(body?.params?.name ?? "");
      if (!tool) return json({ error: { code: -32602, message: "Which tool?" } }, 400);
      const yes = allowed(data)[`${key}/${tool}`] || body?.ok === "once" || body?.ok === "always";
      if (!yes) return json({ ask: true, error: { code: -32000, message: "Waiting for the person's yes." } }, 409);
      if (body?.ok === "always") allow(data, key, tool);
    }
    if (!r.live) return json({ error: { code: -32000, message: "The agent that made this view has closed its link to the MCP server." } }, 410);
    const a = await at.ask(method, body?.params ?? {});
    if (a.closed) return json({ error: a.error }, 410);
    return json({ result: a.result, error: a.error });
  }
  return json({ error: "not found" }, 404);
}
