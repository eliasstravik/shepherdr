// shepherdr-mcp <name> --url <address>: the gateway in front of an MCP server over Streamable HTTP (MCP 2025-03-26 and
// later), for an agent that starts shepherdr-mcp on stdio. Only a server that needs no sign-in: shepherdr-mcp never sends,
// asks for, keeps or reads a token, a header or a cookie. An address with a user, a password or a query in it (where a
// key often sits, like a "?connection=" link) is refused, and so is a server that answers 401 or 403: those stay with
// the agent, which signs in itself (docs/mcp-apps.md, "What shows views").
// Node's own modules and the global fetch only (Node 18+, Bun): this ships in web/dist/shepherdr-mcp.mjs.
import type { Upstream } from "./gateway.ts";

type Msg = { jsonrpc: "2.0"; id?: string | number | null; method?: string; params?: any; result?: any; error?: any };

/** Why shepherdr-mcp won't take an address, or null when it may: http(s), no user or password, no query or fragment */
export function urlRefused(url: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return "That isn't a web address."; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "Only an http or https address.";
  if (u.username || u.password) return "The address holds a sign-in: leave this server to the agent.";
  if (u.search || u.hash) return "The address has a query, where a key often sits: leave this server to the agent.";
  return null;
}

/** Each JSON-RPC message in a body: one, or a batch */
const each = (v: any): Msg[] => (Array.isArray(v) ? v : v && typeof v === "object" ? [v] : []);

/** The data of each event in a text/event-stream, as it comes */
async function events(body: ReadableStream<Uint8Array>, on: (data: string) => void) {
  const dec = new TextDecoder();
  let buf = "", data: string[] = [];
  const line = (l: string) => {
    if (l === "") { if (data.length) on(data.join("\n")); data = []; return; }
    if (l.startsWith("data:")) data.push(l.slice(5).replace(/^ /, ""));
  };
  for await (const chunk of body as any as AsyncIterable<Uint8Array>) {
    buf += dec.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.search(/\r?\n/)) >= 0) {
      const l = buf.slice(0, i);
      buf = buf.slice(i + (buf[i] === "\r" ? 2 : 1));
      line(l);
    }
  }
  if (buf) line(buf);
  line("");
}

/** A server over Streamable HTTP, as an Upstream: each message a POST, its answers from the reply (JSON or an event
 *  stream), the server's own messages also from a GET stream when it offers one. No header of the agent's goes on. */
export function httpUpstream(url: string, fetcher: typeof fetch = fetch): Upstream {
  let session: string | null = null, version: string | null = null, closed = false, listening = false;
  const stops = new Set<AbortController>();
  const headers = (accept: string): Record<string, string> => ({
    accept, "content-type": "application/json",
    ...(session ? { "mcp-session-id": session } : {}),
    ...(version ? { "mcp-protocol-version": version } : {}),
  });
  const deliver = (raw: string) => {
    let v: any;
    try { v = JSON.parse(raw); } catch { return; }
    for (const m of each(v)) {
      // the server's chosen version goes on every later request (spec: Protocol Version Header)
      if (m.result && typeof m.result.protocolVersion === "string" && !version) version = m.result.protocolVersion;
      up.onmessage(m);
    }
  };
  const failed = (m: Msg, message: string) => {
    if (m.method && m.id !== undefined && m.id !== null) up.onmessage({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message } });
  };
  async function read(res: Response) {
    const type = (res.headers.get("content-type") ?? "").toLowerCase();
    if (type.includes("text/event-stream") && res.body) await events(res.body, deliver);
    else { const t = await res.text(); if (t.trim()) deliver(t); }
  }
  /** the server's own messages outside any reply (spec: Listening for Messages from the Server); 405: it has none */
  function listen() {
    if (listening || closed) return;
    listening = true;
    const stop = new AbortController();
    stops.add(stop);
    fetcher(url, { method: "GET", headers: headers("text/event-stream"), signal: stop.signal })
      .then((res) => (res.ok && res.body ? events(res.body, deliver) : undefined))
      .catch(() => {})
      .finally(() => stops.delete(stop));
  }
  const up: Upstream = {
    onmessage: () => {},
    onclose: () => {},
    send(m: Msg) {
      if (closed) return;
      const stop = new AbortController();
      stops.add(stop);
      void fetcher(url, { method: "POST", headers: headers("application/json, text/event-stream"), body: JSON.stringify(m), signal: stop.signal })
        .then(async (res) => {
          const sid = res.headers.get("mcp-session-id");
          if (sid && m.method === "initialize") session = sid;
          if (res.status === 401 || res.status === 403) return failed(m, "This MCP server wants a sign-in now: leave it to the agent (without shepherdr-mcp).");
          if (res.status === 404 && session) return failed(m, "The MCP server ended this session: restart the agent.");
          if (!res.ok) return failed(m, `The MCP server answered ${res.status}.`);
          if (m.method === "notifications/initialized") listen();
          await read(res);
        })
        .catch((e) => { if (!closed) failed(m, `The MCP server can't be reached (${(e as Error).message}).`); })
        .finally(() => stops.delete(stop));
    },
    close() {
      if (closed) return;
      closed = true;
      for (const s of stops) s.abort();
      // spec: a client that is done ends its session with DELETE
      if (session) void fetcher(url, { method: "DELETE", headers: headers("application/json") }).catch(() => {});
    },
  };
  return up;
}

/** Whether a server at this address answers an initialize with no sign-in at all (the wrap's check before it puts a
 *  folder's HTTP server behind shepherdr-mcp): the same first request the agent makes, with nothing of the agent's in it.
 *  Its session is ended at once. */
export async function answersWithoutSignIn(url: string, timeout = 3000, fetcher: typeof fetch = fetch): Promise<boolean> {
  if (urlRefused(url)) return false;
  const stop = new AbortController();
  const t = setTimeout(() => stop.abort(), timeout);
  try {
    const res = await fetcher(url, {
      method: "POST", signal: stop.signal,
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "shepherdr-mcp", version: "1" } } }),
    });
    const sid = res.headers.get("mcp-session-id");
    let ok = false;
    if (res.ok) {
      const type = (res.headers.get("content-type") ?? "").toLowerCase();
      let first: any = null;
      if (type.includes("text/event-stream") && res.body) {
        await events(res.body, (d) => { if (!first) { try { first = JSON.parse(d); } catch {} stop.abort(); } }).catch(() => {});
      } else first = await res.json().catch(() => null);
      ok = !!each(first).find((m) => m.id === 1 && m.result);
    }
    if (sid) await fetcher(url, { method: "DELETE", headers: { "mcp-session-id": sid } }).catch(() => {});
    return ok;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}
