import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Gateway, type Upstream } from "./gateway.ts";
import { ENTRY, checkTools, forAgent, forView, runCode } from "./app-tools.ts";

const VIEW = { _meta: { ui: { resourceUri: "ui://demo/v.html" } } };
const SEARCHY = [
  { name: "search", inputSchema: { type: "object" } },
  { name: "execute", inputSchema: { type: "object", properties: { code: { type: "string" } } } },
  { name: "show", inputSchema: { type: "object" }, ...VIEW },
];
const PLAIN = [{ name: "show", inputSchema: { type: "object" }, ...VIEW }, { name: "other", inputSchema: { type: "object" } }];
const BOARD = [{ name: "add_card", title: "Add a card", description: "Adds a card to the board\nmore words", inputSchema: { type: "object", properties: { text: { type: "string" } } } }];

function setup(tools: any[]) {
  const got: any[] = [];
  const up: Upstream = {
    onmessage: () => {}, onclose: () => {}, close: () => {},
    send(m: any) {
      got.push(m);
      const ok = (result: any) => queueMicrotask(() => up.onmessage({ jsonrpc: "2.0", id: m.id, result }));
      if (m.method === "tools/list") ok({ tools });
      else if (m.method === "resources/read") ok({ contents: [{ uri: m.params.uri, mimeType: "text/html;profile=mcp-app", text: "<p>v</p>" }] });
      else if (m.method === "tools/call") ok({ content: [{ type: "text", text: `server ran ${m.params.name}` }] });
    },
  };
  const out: any[] = [];
  let now = 1_000_000;
  const gw = new Gateway({ name: "demo", upstream: up, toAgent: (m) => out.push(m), data: mkdtempSync(join(tmpdir(), "shep-app-")), now: () => now });
  return { gw, out, got, later: (ms: number) => (now += ms) };
}
const tick = () => new Promise((r) => setTimeout(r, 20));

test("a server with its own search and execute (Code Mode, as Singular's search, execute, show) keeps its tool list as it is; one without gets one entry tool", async () => {
  const a = setup(SEARCHY);
  a.gw.fromAgent({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  await tick();
  expect(a.out[0].result.tools.map((t: any) => t.name)).toEqual(["search", "execute", "show"]);
  const b = setup(PLAIN);
  b.gw.fromAgent({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  await tick();
  expect(b.out[0].result.tools.map((t: any) => t.name)).toEqual(["show", "other", ENTRY]);
  // a server with no views gets nothing
  const c = setup([{ name: "x", inputSchema: { type: "object" } }]);
  c.gw.fromAgent({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  await tick();
  expect(c.out[0].result.tools.map((t: any) => t.name)).toEqual(["x"]);
});

test("the open view's tools come with search's answer, and run through call: the page takes the job, answers, the agent gets it", async () => {
  const { gw, out, got } = setup(SEARCHY);
  gw.fromAgent({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  await tick();
  expect((await gw.fromView("shepherdr/app-tools", { call: "c1", label: "demo · show", tools: BOARD })).result).toEqual({ count: 1 });
  gw.fromAgent({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search", arguments: { query: "card" } } });
  await tick();
  const said = out.at(-1).result.content.map((c: any) => c.text).join("\n");
  expect(said).toContain("server ran search");
  expect(said).toContain("view.add_card (Add a card): Adds a card to the board ·");
  expect(said).not.toContain("more words");
  // a search that matches none of them: the server's answer only
  gw.fromAgent({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search", arguments: { query: "weather" } } });
  await tick();
  expect(out.at(-1).result.content.length).toBe(1);

  // the agent's code that uses view. runs here, never on the server; each tool call goes to the page
  const sent = got.length;
  gw.fromAgent({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "execute", arguments: { code: "async () => { const r = await view.add_card({ text: 'hi' }); console.log('added'); return r }" } } });
  expect(got.length).toBe(sent);
  const next = await gw.fromView("shepherdr/app-next", { call: "c1", wait: 1000 });
  expect(next.result.job).toMatchObject({ name: "add_card", title: "Add a card", input: { text: "hi" } });
  await gw.fromView("shepherdr/app-answer", { rid: next.result.job.rid, result: { content: [], structuredContent: { added: 1 } } });
  await tick();
  expect(out.at(-1)).toEqual({ jsonrpc: "2.0", id: 4, result: { content: [{ type: "text", text: 'Logs:\nadded\n\n{"added":1}' }] } });
  // code for the server's own tools still goes there
  gw.fromAgent({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "execute", arguments: { code: "return await tools.boards.list()" } } });
  expect(got.length).toBe(sent + 1);
  // view.search in code finds them too
  gw.fromAgent({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "execute", arguments: { code: "(await view.search('card')).map((t) => t.name)" } } });
  await tick();
  expect(out.at(-1).result.content[0].text).toBe('["view.add_card"]');
});

test("a page waiting gets the job at once; no view open, or one closed a while ago: the agent hears so", async () => {
  const { gw, out, later } = setup(PLAIN);
  gw.fromAgent({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  await tick();
  gw.fromAgent({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: ENTRY, arguments: { code: "view.add_card({})" } } });
  await tick();
  expect(out.at(-1).result.isError).toBe(true);
  expect(out.at(-1).result.content[0].text).toContain("No view open");
  await gw.fromView("shepherdr/app-tools", { call: "c1", label: "demo · show", tools: BOARD });
  const waiting = gw.fromView("shepherdr/app-next", { call: "c1", wait: 5000 });
  gw.fromAgent({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: ENTRY, arguments: { code: "return await view.add_card({ text: 'x' })" } } });
  const job = (await waiting).result.job;
  expect(job.input).toEqual({ text: "x" });
  await gw.fromView("shepherdr/app-answer", { rid: job.rid, error: "The person said no." });
  await tick();
  expect(out.at(-1)).toEqual({ jsonrpc: "2.0", id: 4, result: { content: [{ type: "text", text: "Error: The person said no." }], isError: true } });
  // the page stopped asking: its tools go
  later(60_000);
  gw.fromAgent({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: ENTRY, arguments: { code: "(await view.search()).length" } } });
  await tick();
  expect(out.at(-1).result.content[0].text).toBe("0");
  // the view said it has none any more
  await gw.fromView("shepherdr/app-tools", { call: "c1", tools: [] });
  expect(gw.open.size).toBe(0);
});

test("Claude's limits on a view's tools", () => {
  expect(checkTools(Array.from({ length: 65 }, (_, i) => ({ name: `t${i}`, inputSchema: { type: "object" } })))).toBeNull();
  expect(checkTools([{ name: "a", inputSchema: { type: "string" } }])).toBeNull();
  expect(checkTools([{ name: "bad name", inputSchema: { type: "object" } }, { name: "ok.one", inputSchema: { type: "object" } }, { name: "ok.one" }])!.map((t) => t.name)).toEqual(["ok.one"]);
  let deep: any = { type: "object" };
  for (let i = 0; i < 40; i++) deep = { type: "object", properties: { x: deep } };
  expect(checkTools([{ name: "d", inputSchema: deep }])![0].inputSchema).toEqual({ type: "object" });
  expect(forAgent({ content: [{ type: "text", text: "x".repeat(100_010) }] }).content[0].text).toContain("[Cut:");
});

test("code for the view: told apart from the server's own, run as Code Mode runs it (expression, arrow, body)", async () => {
  expect(forView("return await view.add({})")).toBe(true);
  expect(forView("const r = await tools.preview.render()")).toBe(false);
  expect(forView("myview.x()")).toBe(false);
  const view = { n: async (x: any) => x.v * 2 };
  expect((await runCode("view.n({ v: 2 })", view)).value).toBe(4);
  expect((await runCode("async () => { return await view.n({ v: 3 }) }", view)).value).toBe(6);
  expect((await runCode("const a = await view.n({ v: 1 }); console.log('a', a); return a + 1", view))).toEqual({ value: 3, logs: ["a 2"] });
  expect((await runCode("throw new Error('no')", view)).error).toBe("no");
  expect((await runCode("await new Promise(() => {})", view, 50)).error).toBe("The code ran out of time.");
  // a loop that never gives the thread back is ended too: the agent's link stays
  expect((await runCode("(async () => { for (;;) await 0 })()", view, 300)).error).toBe("The code ran out of time.");
  expect((await runCode("for (;;) {}", view, 300)).error).toBe("The code ran out of time.");
  // nothing of shepherdr-mcp's own is handed to it
  expect((await runCode("typeof process + typeof require", view)).value).toBe("undefinedundefined");
});

test("the agent's code reaches nothing of shepherdr-mcp's: no process, no require, no eval, through anything it is given", async () => {
  const view = { search: async () => [{ name: "a" }], a: async (x: any) => ({ got: x }) };
  const tries = [
    `this.constructor.constructor("return process")()`,
    `console.log.constructor("return process")()`,
    `view.constructor.constructor("return process")()`,
    `(await view.a({})).constructor.constructor("return process")()`,
    `(await view.search()).constructor.constructor("return process")()`,
    `Function("return process")()`,
    `(async () => { try { await view.nope() } catch (e) { return e.constructor.constructor("return process")() } })()`,
    `typeof require + typeof process + typeof __send`,
  ];
  for (const c of tries) {
    const r = await runCode(c, view, 2000);
    expect(JSON.stringify(r)).not.toMatch(/argv|execPath|pid/);
    expect(r.value === undefined || r.value === "undefinedundefinedundefined").toBe(true);
  }
});
