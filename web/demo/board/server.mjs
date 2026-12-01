#!/usr/bin/env node
// A small MCP server with a view, for trying Shepherdr as an MCP Apps host by hand: Code Mode, as Singular's (search,
// execute, show). Its view (view.html) uses what Claude's "interactive connectors" do: tools of its own the agent can
// use while it is open (app tools), full screen beside the chat (and prefers it), an embedded site, a download, a link
// and a message. stdio, no packages: `shepherdr-mcp board -- node web/demo/board/server.mjs` in an agent's MCP config.
//   search({ query })  this server's functions that match
//   execute({ code })  JavaScript with `board` (board.cards(), board.add(text)), as Code Mode's execute
//   show({ title? })   the board, in its view
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { createContext, Script } from "node:vm";

const VIEW = "ui://board/view.html";
const html = () => readFileSync(new URL("./view.html", import.meta.url), "utf8");
const cards = [{ id: 1, text: "Write the brief" }, { id: 2, text: "Ship it" }];
const board = { cards: () => cards.slice(), add: (text) => { const c = { id: cards.length + 1, text: String(text) }; cards.push(c); return c; } };
const API = [
  { name: "board.cards()", description: "Every card on the board" },
  { name: "board.add(text)", description: "Adds a card with that text" },
];
const TOOLS = [
  { name: "search", description: "Finds this server's functions for execute", inputSchema: { type: "object", properties: { query: { type: "string" } } } },
  { name: "execute", description: "Runs JavaScript with `board` (see search); return what you want back", inputSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] } },
  { name: "show", title: "Show the board", description: "Shows the board in its view", inputSchema: { type: "object", properties: { title: { type: "string" } } }, _meta: { ui: { resourceUri: VIEW } } },
];
const text = (t, extra = {}) => ({ content: [{ type: "text", text: typeof t === "string" ? t : JSON.stringify(t) }], ...extra });

async function call(name, args = {}) {
  if (name === "search") {
    const q = String(args.query ?? "").toLowerCase();
    return text(API.filter((f) => !q || `${f.name} ${f.description}`.toLowerCase().split(/\W+/).some((w) => w && q.includes(w))).map((f) => `- ${f.name}: ${f.description}`).join("\n") || "Nothing matches.");
  }
  if (name === "execute") {
    try {
      const v = await new Script(`(async () => {\n${String(args.code ?? "")}\n})()`).runInContext(createContext({ board }), { timeout: 2000 });
      return text(v === undefined ? "Done." : v);
    } catch (e) { return text(String(e?.message ?? e), { isError: true }); }
  }
  if (name === "show") return { ...text(`The board${args.title ? ` "${args.title}"` : ""}: ${cards.length} cards.`), structuredContent: { title: args.title ?? "Board", cards } };
  throw { code: -32602, message: `No tool ${name}` };
}

const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
createInterface({ input: process.stdin }).on("line", async (l) => {
  let m;
  try { m = JSON.parse(l); } catch { return; }
  if (m.id === undefined || !m.method) return;
  const ok = (result) => send({ jsonrpc: "2.0", id: m.id, result });
  try {
    if (m.method === "initialize") return ok({ protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "board", version: "1" } });
    if (m.method === "tools/list") return ok({ tools: TOOLS });
    if (m.method === "resources/list") return ok({ resources: [{ uri: VIEW, name: "Board", mimeType: "text/html;profile=mcp-app" }] });
    if (m.method === "resources/read") {
      if (m.params?.uri !== VIEW) throw { code: -32602, message: "No such resource" };
      // Claude's extension: open in the side panel; a site of its own embedded; an origin of its own
      return ok({ contents: [{ uri: VIEW, mimeType: "text/html;profile=mcp-app", text: html(), _meta: { ui: { preferredDisplayMode: "fullscreen", prefersBorder: true, domain: "board", csp: { frameDomains: ["https://example.com"] } } } }] });
    }
    if (m.method === "tools/call") return ok(await call(m.params?.name, m.params?.arguments));
    if (m.method === "ping") return ok({});
    throw { code: -32601, message: `Method not found: ${m.method}` };
  } catch (e) {
    send({ jsonrpc: "2.0", id: m.id, error: { code: e?.code ?? -32000, message: String(e?.message ?? e) } });
  }
});
