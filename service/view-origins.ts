// A stable origin of its own for an MCP server's views (_meta.ui.domain, and embedded sites: _meta.ui.csp.frameDomains),
// as Claude gives each server <hash>.claudemcpcontent.com. Shepherdr's form of it, private to the tailnet:
// - each (machine, server) gets its own tailnet HTTPS port on this machine's name (tailscale serve, never funnel), so
//   its views run at https://<this machine>:<port>: one origin per server, the same every time (its storage and
//   cookies stay, a site it embeds can name it in frame-ancestors), and never the app's own;
// - that port leads to one small listener here on 127.0.0.1 that serves only the sandbox proxy of a call of that
//   server (the view's HTML still comes from the app by postMessage), after the same sign-in check as the app's;
// - with an origin of its own the view's frame may keep it (allow-same-origin): a site it embeds runs as itself;
// - views that ask for neither stay in the sandbox with no origin at all (mcp-apps.ts), the safest.
// The app can't be reached from there: a different origin, and the app's API wants its own header (no CORS).
// Cookies don't keep to a port: a cookie one server's view sets, another server's view on this machine could read
// (localStorage and the rest keep to the origin). Views that need neither a domain nor embedded sites never get here.
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Me } from "./tailscale.ts";
import { runCmd, SERVE_WAIT } from "./tailscale.ts";

/** what a view at its server's own origin may do: as the plain sandbox, keeping its origin (no top navigation, no
 *  modals, no downloads of its own) */
export const OWN_FLAGS = "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox";

export type Origin = { machine: string | null; server: string; https: number };
export const FIRST_VIEW_PORT = 21000;
const LAST_VIEW_PORT = 21499;
const MACHINE = /^[\w.-]{1,64}$/;

/** what the listener serves for a call: its server, and its sandbox proxy page (with the origin kept) */
export type SandboxOf = (machine: string | null, id: string, app: string) => Promise<{ server: string; page: string; csp: string } | null>;

export type OriginsOpts = {
  data: string;
  me: () => Me | null;
  trusted: (callerPort: number | undefined, listenPort: number) => boolean;
  sandbox: SandboxOf;
  tailscale?: (args: string[]) => Promise<{ ok: boolean; out: string; err: string }>;
  listen?: (fetch: (req: Request, srv: any) => Promise<Response>, port: number) => { port?: number };
};

/** the port for a server: the one it had, else the first free one (not ours, not in tailscale serve's status) */
export function originPort(list: Origin[], machine: string | null, server: string, status: any): number | null {
  const had = list.find((o) => o.machine === machine && o.server === server);
  if (had) return had.https;
  const used = new Set<number>([...list.map((o) => o.https), ...Object.keys(status?.TCP ?? {}).map(Number)]);
  for (let p = FIRST_VIEW_PORT; p <= LAST_VIEW_PORT; p++) if (!used.has(p)) return p;
  return null;
}

/** a short name for a server's origin in logs and tests (Claude's is the first 32 hex of a sha256 of the server's
 *  address; here the server is a name on a machine) */
export const originKey = (machine: string | null, server: string) => createHash("sha256").update(`${machine ?? ""}\0${server}`).digest("hex").slice(0, 32);

const plain = (text: string, status: number) => new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

export class ViewOrigins {
  private file: string;
  private list: Origin[] = [];
  private wanted = 0;
  private server: { port?: number } | null = null;
  private ts: NonNullable<OriginsOpts["tailscale"]>;

  constructor(private o: OriginsOpts) {
    this.file = join(o.data, "view-origins.json");
    this.ts = o.tailscale ?? ((args) => runCmd(["tailscale", ...args], SERVE_WAIT));
    try {
      const j = JSON.parse(readFileSync(this.file, "utf8"));
      this.wanted = Number(j.listen) || 0;
      this.list = (Array.isArray(j.origins) ? j.origins : []).filter((x: any) => Number.isInteger(x?.https) && typeof x?.server === "string" && (x.machine === null || MACHINE.test(String(x.machine))));
    } catch {}
  }

  private save() {
    try {
      writeFileSync(`${this.file}.tmp`, JSON.stringify({ listen: this.server?.port ?? this.wanted, origins: this.list }));
      renameSync(`${this.file}.tmp`, this.file);
    } catch {}
  }

  private up(): number {
    if (this.server) return this.server.port ?? 0;
    const listen = this.o.listen ?? ((fetch, port) => Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 60, fetch }));
    try { this.server = listen((r, s) => this.serve(r, s), this.wanted); }
    catch { this.server = listen((r, s) => this.serve(r, s), 0); }
    return this.server.port ?? 0;
  }

  /** the listener, at start, when origins were shared before */
  start() { if (this.list.length) this.up(); }

  /** a server's views' origin, shared now, or plain words why it can't be (the page then keeps the plain sandbox) */
  async open(machine: string | null, server: string): Promise<{ origin: string } | { error: string }> {
    if (machine !== null && !MACHINE.test(machine)) return { error: "No such machine." };
    const me = this.o.me();
    if (!me) return { error: "Tailscale isn't running here, so views can't get an origin of their own." };
    const listen = this.up();
    const st = await this.ts(["serve", "status", "--json"]);
    let status: any = {};
    try { status = st.ok ? JSON.parse(st.out || "{}") : {}; } catch {}
    const https = originPort(this.list, machine, server, status);
    if (!https) return { error: "Every port for views is taken." };
    const key = `${me.dns}:${https}`;
    if (status?.AllowFunnel?.[key]) return { error: "Funnel is on for that port: Shepherdr won't put views there." };
    const ours = `http://127.0.0.1:${listen}`;
    if (status?.Web?.[key]?.Handlers?.["/"]?.Proxy !== ours) {
      const r = await this.ts(["serve", "--bg", `--https=${https}`, String(listen)]);
      if (!r.ok) return { error: `Views couldn't get their origin: ${(r.err || r.out).trim().split("\n")[0] || "tailscale serve failed"}` };
    }
    if (!this.list.some((x) => x.https === https)) this.list.push({ machine, server, https });
    this.save();
    return { origin: `https://${me.dns}:${https}` };
  }

  /** one request to a view origin's port: GET /sandbox?id=<call>&machine=<m> only */
  async serve(req: Request, srv: any): Promise<Response> {
    const me = this.o.me();
    const host = (req.headers.get("host") ?? "").toLowerCase();
    const login = req.headers.get("tailscale-user-login");
    if (!me || login === null) return plain("Only through Tailscale.", 403);
    if (!this.o.trusted(srv?.requestIP?.(req)?.port, this.server?.port ?? 0)) return plain("Not from Tailscale.", 403);
    if (login !== me.login) return plain("Only this machine's owner can open this.", 403);
    const at = this.list.find((x) => host === `${me.dns}:${x.https}`);
    if (!at) return plain("Not shared.", 404);
    const url = new URL(req.url);
    if (req.method !== "GET" || url.pathname !== "/sandbox") return plain("Not here.", 404);
    // only the app may frame it
    if (req.headers.get("sec-fetch-dest") && req.headers.get("sec-fetch-dest") !== "iframe") return plain("Only inside Shepherdr.", 403);
    const id = url.searchParams.get("id") ?? "";
    const machine = url.searchParams.get("machine") || null;
    if (!/^[a-f0-9]{20}$/.test(id) || machine !== at.machine) return plain("Not this server's.", 404);
    const app = `https://${me.dns}`;
    const s = await this.o.sandbox(machine, id, app).catch(() => null);
    if (!s || s.server !== at.server) return plain("Not this server's.", 404);
    return new Response(s.page, { headers: {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
      // still a sandbox, its origin kept: it can't move the app's page, open dialogs or download on its own
      "content-security-policy": `sandbox ${OWN_FLAGS}; ${s.csp}; frame-ancestors ${app}`, "x-content-type-options": "nosniff",
    } });
  }
}
