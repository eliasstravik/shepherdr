// App tools (Claude's "interactive connectors", Nov 2026): a view open in Shepherdr can offer tools of its own
// (it answers tools/list and tools/call from the host), and the agent that made the view can use them while it is open.
// The agent's tool list stays as small as the server made it: no tool of the agent's per view tool. Code Mode, as
// the server's own tools are (search and execute, like Cloudflare's and Executor's):
//   - A server with its own `search` and `execute` (Singular: search, execute, show): the open views' tools come up in
//     `search`'s answer, and code given to `execute` that uses `view.` runs here, in shepherdr-mcp (runCode), with
//     `view.<tool>(input)` for each of them and `view.search(words)`. Code without `view.` goes to the server as it is.
//   - Any other server that shows views gets one tool more, `view_execute`: the same code, the same `view`.
// A tool call goes to the page that shows the view (the service fetches it, gateway.ts app-next), which asks the
// person first unless they said Always, then answers. Code that uses `view.` runs in shepherdr-mcp on the agent's own
// machine (the agent's own code, as its shell's would): it has `view` and `console`, nothing of the server's own tools. Limits as Claude's: 64 tools a view, 1 MiB of definitions, names of letters,
// digits, . _ - up to 128, an object input schema up to 64 KiB, 45 s for the view's answer after the yes, 100,000
// characters of result text.
import { Worker } from "node:worker_threads";
import { stable } from "./records.ts";

export const PREFIX = "view.";
export const ENTRY = "view_execute";
export const MAX_TOOLS = 64;
export const MAX_DEFS = 1024 * 1024;
export const MAX_SCHEMA = 64 * 1024;
export const MAX_TEXT = 100_000;
/** a view that stopped asking for work this long ago is taken as closed: its tools go */
export const STALE_MS = 45_000;

export type AppTool = { name: string; title?: string; description?: string; inputSchema: any };

const NAME = /^[A-Za-z0-9._-]{1,128}$/;
const depth = (v: unknown, d = 0): number => (v && typeof v === "object" ? Math.max(d, ...Object.values(v as object).map((x) => depth(x, d + 1))) : d);

/** the tools a view said it has, as Claude takes them: null when the whole list is refused (too many, too big, a
 *  root schema that isn't an object); a tool with a bad name is left out; an input schema too big or too deep becomes
 *  an empty object one */
export function checkTools(list: unknown): AppTool[] | null {
  if (!Array.isArray(list)) return [];
  if (list.length > MAX_TOOLS) return null;
  if (JSON.stringify(list).length > MAX_DEFS) return null;
  const seen = new Set<string>();
  const out: AppTool[] = [];
  for (const t of list as any[]) {
    const name = typeof t?.name === "string" ? t.name : "";
    if (!NAME.test(name) || seen.has(name)) continue;
    seen.add(name);
    let schema = t.inputSchema ?? { type: "object" };
    if (schema?.type !== "object") return null;
    if (JSON.stringify(schema).length > MAX_SCHEMA || depth(schema) > 32) schema = { type: "object" };
    out.push({ name, ...(typeof t.title === "string" ? { title: t.title.slice(0, 200) } : {}), ...(typeof t.description === "string" ? { description: t.description } : {}), inputSchema: schema });
  }
  return out;
}

/** the first line of a description, at most 200 characters (what the agent sees in a list) */
export const short = (s = "") => { const l = s.split("\n")[0].trim(); return l.length > 200 ? `${l.slice(0, 199)}…` : l; };

/** words of the query (any string in search's input) a tool matches: none asked matches every tool */
export function matches(t: AppTool, query: string): boolean {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
  if (!words.length) return true;
  const hay = `${t.name} ${t.title ?? ""} ${t.description ?? ""}`.toLowerCase();
  return words.some((w) => hay.includes(w));
}

/** the strings in a search's input, as one query */
export function queryOf(args: any): string {
  const out: string[] = [];
  const walk = (v: unknown) => { if (typeof v === "string") out.push(v); else if (v && typeof v === "object") Object.values(v).forEach(walk); };
  walk(args);
  return out.join(" ");
}

/** code for execute that is meant for the open view (it uses `view.`): run here, not by the server */
export const forView = (code: unknown): code is string => typeof code === "string" && /(^|[^\w$.])view\s*\.\s*[A-Za-z_$]/.test(code);

/** the code an execute was given: its `code`, else its only string */
export function codeOf(args: any): string | null {
  if (typeof args?.code === "string") return args.code;
  const s = args && typeof args === "object" ? Object.values(args).filter((v) => typeof v === "string") : [];
  return s.length === 1 ? (s[0] as string) : null;
}

const fmt = (v: unknown) => (typeof v === "string" ? v : (() => { try { return JSON.stringify(v); } catch { return String(v); } })());

// The agent's code runs in a worker thread of its own, ended when its time is up (a loop that never ends can't hold
// this link), and inside it in a context of its own that holds nothing of the worker's: `view` and `console` are
// made there, so no function or object from outside leads back to a Function and so to the process. The one way out is
// `send` (strings and a number in, nothing back), kept in a closure the code can't reach; eval and new Function are off.
const SETUP = `"use strict";
(() => {
  const send = globalThis.__send; delete globalThis.__send;
  const waiting = new Map(); let n = 0;
  const text = (v) => { try { return typeof v === "string" ? v : JSON.stringify(v); } catch { return String(v); } };
  const log = (...a) => { send("\u0000log", 0, a.map(text).join(" ")); };
  globalThis.console = Object.freeze({ log, info: log, warn: log, error: log });
  globalThis.view = new Proxy({}, { get(_o, k) {
    if (typeof k !== "string" || k === "then") return undefined;
    return (input) => new Promise((ok, no) => { const id = ++n; waiting.set(id, { ok, no }); send(k, id, JSON.stringify(input === undefined ? {} : input)); });
  } });
  globalThis.__end = (bad, j) => send("\u0000done", bad, j);
  return (id, good, json) => { const w = waiting.get(id); if (!w) return; waiting.delete(id); if (good) w.ok(JSON.parse(json)); else w.no(new Error(json)); };
})()`;

/** the worker: takes { code }, runs it as Code Mode's execute does, says each view call, log and the end */
const WORKER = `const { parentPort } = require("node:worker_threads");
const { createContext, Script } = require("node:vm");
let back = null;
parentPort.on("message", (m) => {
  if (m.t === "reply") { try { back && back(m.id, m.good, m.json); } catch {} return; }
  const send = (k, id, json) => { try { parentPort.postMessage({ t: "send", k: String(k), id: Number(id), json: String(json) }); } catch {} };
  const box = Object.create(null);
  box.__send = send;
  const ctx = createContext(box, { codeGeneration: { strings: false, wasm: false } });
  const wrap = (inner) => '"use strict"; (async () => ' + inner + ')().then((v) => typeof v === "function" ? v() : v).then((v) => { let j; try { j = v === undefined ? "\\u0000none" : JSON.stringify(v); } catch { j = JSON.stringify(String(v)); } __end(0, j === undefined ? "\\u0000none" : j); }, (e) => __end(1, String(e && e.message || e)));';
  let run;
  try { run = new Script(wrap("(\\n" + m.code + "\\n)")); } catch {
    try { run = new Script(wrap("{\\n" + m.code + "\\n}")); } catch (e) { return send("\\u0000done", 1, "The code doesn't parse: " + e.message); }
  }
  try {
    back = new Script(${JSON.stringify(SETUP)}).runInContext(ctx, { timeout: 1000 });
    run.runInContext(ctx, { timeout: 5000 });
  } catch (e) { send("\\u0000done", 1, String(e && e.message || e)); }
});`;

/** Runs the agent's code with `view` (and `console`), as Code Mode's execute does: an expression, an async arrow
 *  function, or a body with `return`. -> what it returned, what it logged, or the error it threw (WORKER). */
export async function runCode(code: string, view: object, timeout = 600_000): Promise<{ value?: unknown; logs: string[]; error?: string }> {
  const logs: string[] = [];
  const w = new Worker(WORKER, { eval: true });
  let t: ReturnType<typeof setTimeout> | undefined;
  const ended = new Promise<{ value?: unknown; error?: string }>((end) => {
    t = setTimeout(() => end({ error: "The code ran out of time." }), timeout);
    w.on("error", (e: any) => end({ error: String(e?.message ?? e) }));
    w.on("exit", () => end({ error: "The code stopped." }));
    w.on("message", (m: any) => {
      try {
        const k = String(m?.k), n = Number(m?.id), body = String(m?.json);
        if (k === "\u0000log") return void (logs.length < 1000 && logs.push(body));
        if (k === "\u0000done") return void end(n ? { error: body } : { value: body === "\u0000none" ? undefined : JSON.parse(body) });
        const reply = (good: boolean, json: string) => { try { w.postMessage({ t: "reply", id: n, good, json }); } catch {} };
        const fn = (view as any)[k];
        if (typeof fn !== "function") return void reply(false, `view.${k} isn't a tool of the open view.`);
        let input: unknown = {};
        try { input = JSON.parse(body); } catch {}
        Promise.resolve().then(() => fn.call(view, input)).then(
          (v: unknown) => reply(true, JSON.stringify(v === undefined ? null : v)),
          (e: unknown) => reply(false, String((e as Error)?.message ?? e)),
        ).catch(() => {});
      } catch {}
    });
  });
  w.postMessage({ code });
  try {
    return { ...(await ended), logs };
  } finally {
    clearTimeout(t);
    void w.terminate();
  }
}

/** a view tool's answer as code gets it: its structuredContent, else its text; a failure throws */
export function valueOf(r: any): unknown {
  const text = (Array.isArray(r?.content) ? r.content : []).filter((c: any) => c?.type === "text" && typeof c.text === "string").map((c: any) => c.text).join("\n");
  if (r?.isError) throw new Error(text || "The view's tool failed.");
  return r?.structuredContent !== undefined ? r.structuredContent : text;
}

/** what execute answers the agent: the code's value (and its logs), cut at 100,000 characters of text */
export function executeAnswer(run: { value?: unknown; logs: string[]; error?: string }): any {
  const parts = [...(run.logs.length ? [`Logs:\n${run.logs.join("\n")}`] : [])];
  if (run.error) parts.push(`Error: ${run.error}`);
  else if (run.value !== undefined) parts.push(fmt(run.value));
  return forAgent({ content: [{ type: "text", text: parts.join("\n\n") || "Done (the code returned nothing)." }], ...(run.error ? { isError: true } : {}) });
}

/** the view's answer as the agent gets it: text first (structuredContent as JSON when there is no text), cut at
 *  100,000 characters with a word that it was */
export function forAgent(r: any): any {
  const content = Array.isArray(r?.content) ? r.content : [];
  const texts = content.filter((c: any) => c?.type === "text" && typeof c.text === "string");
  let blocks = texts.length ? content : r?.structuredContent !== undefined ? [...content, { type: "text", text: JSON.stringify(r.structuredContent) }] : content;
  let left = MAX_TEXT;
  blocks = blocks.map((c: any) => {
    if (c?.type !== "text" || typeof c.text !== "string") return c;
    if (c.text.length <= left) { left -= c.text.length; return c; }
    const cut = { ...c, text: `${c.text.slice(0, Math.max(0, left))}\n[Cut: the view's answer was longer than ${MAX_TEXT} characters.]` };
    left = 0;
    return cut;
  });
  return { content: blocks.length ? blocks : [{ type: "text", text: "Done." }], ...(r?.isError ? { isError: true } : {}) };
}

/** one view's tools, kept by the call that shows it */
export type Open = { call: string; label: string; tools: AppTool[]; seen: number };

/** the open views' tools that match, as view.search gives them to code */
export const found = (open: Open[], query: string) =>
  open.flatMap((v) => v.tools.filter((t) => matches(t, query)).map((t) => ({ name: `${PREFIX}${t.name}`, title: t.title, description: short(t.description), inputSchema: t.inputSchema, view: v.label })));

/** the text search's answer gets for the open views' tools that match; "" when none */
export function searchText(open: Open[], query: string, how = "this server's execute tool"): string {
  const lines = found(open, query).map((t) => `- ${t.name}${t.title ? ` (${t.title})` : ""}: ${t.description} · input: ${JSON.stringify(t.inputSchema)}`);
  if (!lines.length) return "";
  return `Tools of the view open in Shepherdr beside the chat (${open.map((v) => v.label).join(", ")}). Run them with code in ${how}, e.g. \`return await view.<tool>({...})\` (code that uses view. runs in Shepherdr and has only view; the person may be asked first):\n${lines.join("\n")}`;
}

/** the one tool a server without its own search and execute gets */
export const entryTool = {
  name: ENTRY,
  description: "Runs JavaScript against the tools of this server's view while it is open in Shepherdr (beside the chat). `await view.search(\"words\")` lists them; `await view.<tool>(input)` runs one in the open view (the person may be asked first) and gives its result. Return the value you want back.",
  inputSchema: { type: "object", properties: { code: { type: "string", description: "JavaScript: an expression, an async arrow function, or a body with return" } }, required: ["code"] },
};

/** two lists the same (no change for the agent to hear of) */
export const same = (a: Open[], b: Open[]) => stable(a.map((v) => [v.call, v.tools])) === stable(b.map((v) => [v.call, v.tools]));
