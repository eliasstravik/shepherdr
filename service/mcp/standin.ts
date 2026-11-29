// A stand-in MCP server with an MCP Apps view, for the views matrix (matrix.test.ts and docs/mcp-apps.md's manual run).
//   bun service/mcp/standin.ts                         on stdio
//   bun service/mcp/standin.ts --http [--token <t>]   Streamable HTTP on 127.0.0.1 (a free port, printed as "port <n>"),
//                                                      answering 401 unless "Authorization: Bearer <t>" when --token
//   add --sse to answer POSTs with an event stream instead of JSON
// Tools: "show" (a view, ui://standin/board.html), "refresh" (only the view may call it), "plain" (no view).
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";

const VIEW = "ui://standin/board.html";
const HTML = `<!doctype html><html><head><meta charset="utf-8"></head><body><h1>Stand-in board</h1><p id="n"></p>
<script>window.addEventListener("message",(e)=>{const m=e.data;if(m&&m.method==="ui/notifications/tool-result")document.getElementById("n").textContent=JSON.stringify(m.params.structuredContent)})</script></body></html>`;
let n = 0;

type Msg = { jsonrpc: "2.0"; id?: string | number | null; method?: string; params?: any };

export function answer(m: Msg): any | null {
  if (m.id === undefined || m.id === null || !m.method) return null;
  const ok = (result: any) => ({ jsonrpc: "2.0", id: m.id, result });
  switch (m.method) {
    case "initialize":
      return ok({ protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "standin", version: "1" } });
    case "tools/list":
      return ok({ tools: [
        { name: "show", description: "Show the board", inputSchema: { type: "object", properties: { board: { type: "string" } } }, _meta: { ui: { resourceUri: VIEW } } },
        { name: "refresh", description: "The view's own", inputSchema: { type: "object" }, _meta: { ui: { resourceUri: VIEW, visibility: ["app"] } } },
        { name: "plain", description: "No view", inputSchema: { type: "object" } },
      ] });
    case "resources/list":
      return ok({ resources: [{ uri: VIEW, name: "board", mimeType: "text/html;profile=mcp-app" }] });
    case "resources/read":
      if (m.params?.uri !== VIEW) return { jsonrpc: "2.0", id: m.id, error: { code: -32002, message: "No such resource." } };
      return ok({ contents: [{ uri: VIEW, mimeType: "text/html;profile=mcp-app", text: HTML }] });
    case "tools/call":
      n++;
      return ok({ content: [{ type: "text", text: `${m.params?.name} ran (${n})` }], structuredContent: { tool: m.params?.name, n, args: m.params?.arguments ?? {} } });
    case "ping":
      return ok({});
    default:
      return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `No ${m.method}.` } };
  }
}

function stdio() {
  createInterface({ input: process.stdin }).on("line", (l) => {
    if (!l.trim()) return;
    let m: Msg;
    try { m = JSON.parse(l); } catch { return; }
    const a = answer(m);
    if (a) process.stdout.write(JSON.stringify(a) + "\n");
  }).on("close", () => process.exit(0));
}

function http(token: string | null, sse: boolean) {
  const sessions = new Set<string>();
  const srv = createServer((req, res) => {
    if (token && req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="http://${req.headers.host}/.well-known/oauth-protected-resource"` }).end();
      return;
    }
    if (req.method === "GET") { res.writeHead(405).end(); return; }
    if (req.method === "DELETE") { sessions.delete(String(req.headers["mcp-session-id"])); res.writeHead(200).end(); return; }
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      let m: Msg;
      try { m = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
      const head: Record<string, string> = {};
      if (m.method === "initialize") { const s = randomUUID(); sessions.add(s); head["mcp-session-id"] = s; }
      else if (!sessions.has(String(req.headers["mcp-session-id"]))) { res.writeHead(404).end(); return; }
      const a = answer(m);
      if (!a) { res.writeHead(202, head).end(); return; }
      if (sse) res.writeHead(200, { ...head, "content-type": "text/event-stream" }).end(`event: message\ndata: ${JSON.stringify(a)}\n\n`);
      else res.writeHead(200, { ...head, "content-type": "application/json" }).end(JSON.stringify(a));
    });
  });
  srv.listen(0, "127.0.0.1", () => {
    const a = srv.address();
    process.stdout.write(`port ${typeof a === "object" && a ? a.port : 0}\n`);
  });
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const t = argv.indexOf("--token");
  if (argv.includes("--http")) http(t >= 0 ? argv[t + 1] : null, argv.includes("--sse"));
  else stdio();
}
