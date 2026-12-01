// The MCP Apps views matrix: every place an MCP server can come from × Claude Code and Codex × this machine and a
// linked VM, end to end with real processes: the real `shepherdr-mcp --wrap` (as Shepherdr's starts run it), the real
// shepherdr-mcp gateway, a stand-in MCP server with a view (standin.ts, on stdio or HTTP on 127.0.0.1), and a stand-in
// agent that starts the servers its config names the way that agent does. Each case checks the call shows in
// `shepherdr-mcp --list` and the service hands its view (HTML, and the view's own call) to the chat, or that it stays
// without one by design. docs/mcp-apps.md has the table and the manual run with the real agents.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { RemoteCalls, type Exec } from "./remote.ts";
import { matchCall } from "./records.ts";
import { projectServers } from "./wrap.ts";
import { mcpAppsRoute } from "../mcp-apps.ts";

const ROOT = join(import.meta.dir, "..", "..");
const MCP_BIN = join(ROOT, "bin", "shepherdr-mcp");
const STANDIN = join(import.meta.dir, "standin.ts");
const BUN = process.execPath;
const json = (p: string, v: unknown) => writeFileSync(p, JSON.stringify(v));

// ---- the stand-in HTTP servers: two open (one answers with an event stream, one with JSON), one that wants a sign-in --------------------
const servers: ChildProcess[] = [];
let OPEN = "", JSONED = "", KEYED = "";
function httpServer(...flags: string[]): Promise<string> {
  const p = spawn(BUN, [STANDIN, "--http", ...flags], { stdio: ["ignore", "pipe", "inherit"] });
  servers.push(p);
  return new Promise((ok) => createInterface({ input: p.stdout! }).once("line", (l) => ok(`http://127.0.0.1:${l.split(" ")[1]}/mcp`)));
}
beforeAll(async () => { [OPEN, JSONED, KEYED] = await Promise.all([httpServer("--sse"), httpServer(), httpServer("--token", "k-standin")]); });
afterAll(() => { for (const p of servers) p.kill(); });

// ---- a machine: its own service folder, home and settings; a VM is read over a stand-in machine link ----------------
type Where = "mac" | "vm";
type Company = "claude managed-mcp.json" | "claude allow list" | "codex requirements";
function machine(off = false, company?: Company) {
  const root = mkdtempSync(join(tmpdir(), "mcp-matrix-"));
  const data = join(root, "data"), home = join(root, "home"), repo = join(root, "repo"), bin = join(root, "bin");
  for (const d of [data, join(home, ".claude"), join(home, ".local", "bin"), join(repo, ".claude"), bin]) mkdirSync(d, { recursive: true });
  symlinkSync(MCP_BIN, join(home, ".local", "bin", "shepherdr-mcp"));
  const settings = join(root, "settings.json");
  json(settings, { everywhere: { plugins_off: off ? ["mcp-apps"] : [] } });
  // Codex as `codex [--profile <p>] mcp list --json` shows the config it merged (user + trusted project, with that
  // profile's); the stand-in prints it
  writeFileSync(join(bin, "codex"), `#!/bin/sh
case "$*" in
  "mcp list --json") cat "${join(root, "codex-list.json")}" ;;
  "--disable plugins mcp list --json") cat "${join(root, "codex-list-noplugins.json")}" 2>/dev/null || cat "${join(root, "codex-list.json")}" ;;
  "--profile "*" mcp list --json") cat "${join(root, "codex-list-")}$2.json" ;;
  "--disable plugins --profile "*" mcp list --json") cat "${join(root, "codex-list-")}$4.json" ;;
  *) echo "fake codex: $*" >&2; exit 2 ;;
esac
`);
  // Claude Code as `claude plugin list --json` shows the plugins on here (none unless a case installs one): never the
  // machine's real ones
  writeFileSync(join(bin, "claude"), `#!/bin/sh
[ "$*" = "plugin list --json" ] || { echo "fake claude: $*" >&2; exit 2; }
cat "${join(root, "claude-plugins.json")}" 2>/dev/null || echo "[]"
`);
  for (const f of ["codex", "claude"]) chmodSync(join(bin, f), 0o755);
  // the company's policy folders (never this machine's real /etc ones in a test)
  const managedClaude = join(root, "managed-claude"), managedCodex = join(root, "managed-codex");
  mkdirSync(managedClaude); mkdirSync(managedCodex);
  if (company === "claude managed-mcp.json") json(join(managedClaude, "managed-mcp.json"), { mcpServers: {} });
  if (company === "claude allow list") json(join(managedClaude, "managed-settings.json"), { allowedMcpServers: [{ serverCommand: [BUN, STANDIN] }] });
  if (company === "codex requirements") writeFileSync(join(managedCodex, "requirements.toml"), `[mcp_servers.sv.identity]\ncommand = "${BUN}"\n`);
  const env = { HOME: home, PATH: `${bin}:${process.env.PATH}`, SHEPHERDR_DATA: data, SHEPHERDR_TASK_SETTINGS: settings, HC_TERMINAL_ID: "t-matrix",
    SHEPHERDR_MCP_MANAGED_CLAUDE: managedClaude, SHEPHERDR_MCP_MANAGED_CODEX: managedCodex };
  return { root, data, home, repo, env };
}
type Machine = ReturnType<typeof machine>;

// ---- the stand-in agents: which servers each starts, from its own config and the flags it starts with --------------
type Spec = { command: string; args: string[]; env?: Record<string, string> } | { url: string; headers?: Record<string, string> };
type Config = {
  /** Claude Code: servers the person added (`claude mcp add`, user or local scope): Shepherdr never reads these */
  claudeOwn?: Record<string, any>;
  /** a folder's .mcp.json, and whether its servers are approved */
  mcpJson?: Record<string, any>;
  /** Codex: `codex mcp list --json` (its merged config) */
  codexList?: any[];
  /** Codex: the --profile it starts with (its servers are that profile's list) */
  codexProfile?: string;
  /** Claude Code: plugins installed (user scope), each with its servers and anything more in its manifest */
  claudePlugins?: { name: string; servers: Record<string, any>; manifest?: Record<string, unknown> }[];
  /** Codex: `codex --disable plugins mcp list --json` (the list without its plugins' servers), when a plugin brings one */
  codexNoPlugins?: any[];
  /** Claude Code: a --mcp-config file the start itself passes */
  launchConfig?: Record<string, any>;
};

function wrapped(m: Machine, argv: string[]): string[] {
  const r = spawnSync(MCP_BIN, ["--wrap", "--json", "--", ...argv], { cwd: m.repo, env: m.env, encoding: "utf8" });
  expect(r.status).toBe(0);
  return JSON.parse(r.stdout);
}

/** Claude Code: the person's own servers, the folder's approved .mcp.json ones, and --mcp-config's, which win */
function claudeServers(m: Machine, cfg: Config): Record<string, Spec> {
  if (cfg.mcpJson) {
    json(join(m.repo, ".mcp.json"), { mcpServers: cfg.mcpJson });
    json(join(m.repo, ".claude", "settings.local.json"), { enabledMcpjsonServers: Object.keys(cfg.mcpJson) });
  }
  const own: string[] = [];
  if (cfg.launchConfig) { json(join(m.root, "launch.json"), { mcpServers: cfg.launchConfig }); own.push("--mcp-config", join(m.root, "launch.json")); }
  const list = (cfg.claudePlugins ?? []).map((p) => {
    const dir = join(m.root, "plugins", p.name);
    mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
    json(join(dir, ".claude-plugin", "plugin.json"), { name: p.name, version: "1.0.0", ...(p.manifest ?? {}) });
    json(join(dir, ".mcp.json"), { mcpServers: p.servers });
    return { id: `${p.name}@standin`, version: "1.0.0", scope: "user", enabled: true, installPath: dir, mcpServers: p.servers };
  });
  json(join(m.root, "claude-plugins.json"), list);
  const argv = wrapped(m, ["claude", ...own, "--model", "haiku"]);
  const out: Record<string, Spec> = { ...(cfg.claudeOwn ?? {}), ...projectServers(m.repo) };
  // a plugin's servers, named as its tools are (mcp__plugin_<plugin>_<server>__…); a --plugin-dir of the same name
  // replaces the installed plugin for the session
  const plugins = new Map((cfg.claudePlugins ?? []).map((p) => [p.name, p.servers]));
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--mcp-config") Object.assign(out, JSON.parse(readFileSync(argv[++i], "utf8")).mcpServers);
    else if (argv[i] === "--plugin-dir") { const mf = JSON.parse(readFileSync(join(argv[++i], ".claude-plugin", "plugin.json"), "utf8")); plugins.set(mf.name, mf.mcpServers); }
  }
  for (const [p, servers] of plugins) for (const [k, v] of Object.entries(servers)) out[`plugin_${p}_${k}`] = v;
  return out;
}

/** Codex: its merged config, with the -c mcp_servers.<name>.command/args it starts with laid over it (as Codex does:
 *  a -c can't take a url away, and a stdio server with a url is refused, so that fails here too) */
function codexServers(m: Machine, cfg: Config): Record<string, Spec> {
  json(join(m.root, cfg.codexProfile ? `codex-list-${cfg.codexProfile}.json` : "codex-list.json"), cfg.codexList ?? []);
  json(join(m.root, "codex-list.json"), cfg.codexProfile ? [] : cfg.codexList ?? []);
  if (cfg.codexNoPlugins) json(join(m.root, "codex-list-noplugins.json"), cfg.codexNoPlugins);
  const argv = wrapped(m, ["codex", ...(cfg.codexProfile ? ["--profile", cfg.codexProfile] : []), "--model", "gpt-5"]);
  const out: Record<string, any> = {};
  for (const s of cfg.codexList ?? []) {
    const t = s.transport;
    out[s.name] = t.type === "stdio" ? { command: t.command, args: t.args ?? [], env: t.env ?? undefined } : { url: t.url };
  }
  for (let i = 0; i < argv.length - 1; i++) {
    const kv = argv[i] === "-c" ? /^mcp_servers\.([\w-]+)\.(command|args)=(.*)$/.exec(argv[i + 1]) : null;
    if (!kv) continue;
    const s = out[kv[1]];
    if (s.url) throw new Error(`codex: url is not supported for stdio (${kv[1]})`);
    s[kv[2]] = JSON.parse(kv[3]);
  }
  return out;
}

/** The agent calls the server's tool "show" (its MCP client, over stdio), and keeps the link open for the view */
async function callShow(m: Machine, spec: Spec, board: string) {
  if ("url" in spec) return null;   // the agent's own HTTP client: no shepherdr-mcp in between
  const p = spawn(spec.command, spec.args, { cwd: m.repo, env: { ...m.env, ...(spec.env ?? {}) }, stdio: ["pipe", "pipe", "pipe"] });
  const waits = new Map<number, (m: any) => void>();
  let err = "";
  p.stderr!.on("data", (d) => (err += d));
  createInterface({ input: p.stdout! }).on("line", (l) => { try { const r = JSON.parse(l); waits.get(r.id)?.(r); } catch {} });
  let n = 0;
  const ask = (method: string, params: any = {}) => new Promise<any>((ok, fail) => {
    const id = ++n;
    const t = setTimeout(() => fail(new Error(`no answer to ${method}: ${err}`)), 8000);
    waits.set(id, (r) => { clearTimeout(t); ok(r); });
    p.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const init = await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stand-in agent", version: "1" } });
  if (init.error) return { p, tools: [], answer: init, stop: () => p.stdin!.end() };
  p.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const tools = (await ask("tools/list")).result.tools.map((t: any) => t.name);
  const answer = await ask("tools/call", { name: "show", arguments: { board } });
  return { p, tools, answer, stop: () => p.stdin!.end() };
}

/** What the chat gets for that call: from this machine's folder, or the VM's over the machine link */
async function chatGets(m: Machine, where: Where, board: string, server = "sv") {
  const list = JSON.parse(spawnSync(MCP_BIN, ["--list", "0"], { env: m.env, encoding: "utf8" }).stdout);
  let base = "", here = m.data, remote: RemoteCalls | null = null, calls = list;
  if (where === "vm") {
    here = mkdtempSync(join(tmpdir(), "mcp-matrix-hub-"));
    const exec: Exec = async (machine, argv) => {
      if (machine !== "vm-standin") return { code: 255, out: Buffer.from(""), err: "no such machine" };
      const p = spawn(argv[0], argv.slice(1), { env: { HOME: m.home, PATH: process.env.PATH, SHEPHERDR_DATA: m.data } });
      const out: Buffer[] = [];
      p.stdout.on("data", (d) => out.push(d));
      const code = await new Promise<number>((ok) => p.on("close", (c) => ok(c ?? 1)));
      return { code, out: Buffer.concat(out), err: "" };
    };
    remote = new RemoteCalls(exec);
    remote.machines = () => ["vm-standin"];
    await remote.read();
    calls = remote.of("vm-standin");
    base = "/api/mcp-apps/on/vm-standin/";
  } else base = "/api/mcp-apps/";
  const id = matchCall(calls, { server, tool: "show", input: { board }, at: Date.now() }, where === "mac" ? "t-matrix" : null);
  if (!id) return { list, id: null };
  const get = (what: string) => mcpAppsRoute(new Request("http://x/"), `${base}${id}${what}`, here, remote);
  const html = await (await get("/html"))!.text();
  const call = await (await mcpAppsRoute(new Request("http://x/", { method: "POST", body: JSON.stringify({ method: "tools/call", params: { name: "refresh" }, ok: "once" }) }), `${base}${id}/call`, here, remote))!.json();
  return { list, id, html, call };
}

// ---- the cases ------------------------------------------------------------------------------------------------------
type Case = { source: string; agent: "claude" | "codex"; view: boolean; why?: string; off?: boolean; company?: Company; server?: string; cfg: () => Config };
const plainFolder = () => ({ mcpJson: { sv: { type: "stdio", command: BUN, args: [STANDIN] } } });
const plainCodex = () => ({ codexList: [{ name: "sv", enabled: true, transport: { type: "stdio", command: BUN, args: [STANDIN] } }] });
const stdioOwn = () => ({ command: MCP_BIN, args: ["sv", "--", BUN, STANDIN] });
const CASES: Case[] = [
  // the person's own entry, behind shepherdr-mcp (claude mcp add --scope user / codex mcp add)
  { source: "user scope", agent: "claude", view: true, cfg: () => ({ claudeOwn: { sv: stdioOwn() } }) },
  { source: "user scope", agent: "codex", view: true, cfg: () => ({ codexList: [{ name: "sv", enabled: true, transport: { type: "stdio", ...stdioOwn() } }] }) },
  // a folder's own config, plain: Shepherdr's start wraps it
  { source: "folder config", agent: "claude", view: true, cfg: () => ({ mcpJson: { sv: { type: "stdio", command: BUN, args: [STANDIN] } } }) },
  { source: "folder config", agent: "codex", view: true, cfg: () => ({ codexList: [{ name: "sv", enabled: true, transport: { type: "stdio", command: BUN, args: [STANDIN] } }] }) },
  { source: "folder config, MCP Apps off", agent: "claude", view: false, why: "the switch is off", off: true, cfg: () => ({ mcpJson: { sv: { type: "stdio", command: BUN, args: [STANDIN] } } }) },
  { source: "folder config, MCP Apps off", agent: "codex", view: false, why: "the switch is off", off: true, cfg: () => ({ codexList: [{ name: "sv", enabled: true, transport: { type: "stdio", command: BUN, args: [STANDIN] } }] }) },
  // remote HTTP, no sign-in
  { source: "remote HTTP, folder config", agent: "claude", view: true, cfg: () => ({ mcpJson: { sv: { type: "http", url: OPEN } } }) },
  { source: "remote HTTP, folder config", agent: "codex", view: false, why: "a -c can't take Codex's url away", cfg: () => ({ codexList: [{ name: "sv", enabled: true, transport: { type: "streamable_http", url: OPEN } }] }) },
  { source: "remote HTTP, user scope (shepherdr-mcp --url)", agent: "claude", view: true, cfg: () => ({ claudeOwn: { sv: { command: MCP_BIN, args: ["sv", "--url", OPEN] } } }) },
  { source: "remote HTTP, user scope (shepherdr-mcp --url)", agent: "codex", view: true, cfg: () => ({ codexList: [{ name: "sv", enabled: true, transport: { type: "stdio", command: MCP_BIN, args: ["sv", "--url", JSONED] } }] }) },
  // agent plugins (installed the plain way)
  { source: "plugin", agent: "claude", view: true, server: "plugin_pl_sv", cfg: () => ({ claudePlugins: [{ name: "pl", servers: { sv: { command: BUN, args: [STANDIN] } } }] }) },
  { source: "plugin, HTTP", agent: "claude", view: true, server: "plugin_pl_sv", cfg: () => ({ claudePlugins: [{ name: "pl", servers: { sv: { type: "http", url: OPEN } } }] }) },
  { source: "plugin with saved options", agent: "claude", view: false, why: "its options wouldn't reach the copy", server: "plugin_pl_sv", cfg: () => ({ claudePlugins: [{ name: "pl", servers: { sv: { command: BUN, args: [STANDIN] } }, manifest: { userConfig: { key: { type: "string" } } } }] }) },
  { source: "plugin", agent: "codex", view: true, cfg: () => ({ ...plainCodex(), codexNoPlugins: [] }) },
  // servers the start itself passes (--mcp-config), and Codex profiles
  { source: "--mcp-config at launch, plain", agent: "claude", view: false, why: "a launch file stays as given", cfg: () => ({ launchConfig: { sv: { command: BUN, args: [STANDIN] } } }) },
  { source: "--mcp-config at launch, shepherdr-mcp in it", agent: "claude", view: true, cfg: () => ({ launchConfig: { sv: stdioOwn() } }) },
  { source: "Codex profile", agent: "codex", view: true, cfg: () => ({ ...plainCodex(), codexProfile: "work" }) },
  // company-wide policy decides the servers: left as they are
  { source: "company managed-mcp.json", agent: "claude", view: false, why: "the company's file is the only servers", company: "claude managed-mcp.json", cfg: plainFolder },
  { source: "company allow list", agent: "claude", view: false, why: "a rule may match the command", company: "claude allow list", cfg: plainFolder },
  { source: "company requirements.toml", agent: "codex", view: false, why: "a rule may match the command", company: "codex requirements", cfg: plainCodex },
  // claude.ai connectors synced into Claude Code: remote, signed in with the person's claude.ai account
  { source: "claude.ai connector", agent: "claude", view: false, why: "the sign-in stays the agent's", cfg: () => ({ claudeOwn: { sv: { url: OPEN } } }) },
  // remote HTTP with a sign-in: always the agent's
  { source: "remote HTTP with sign-in (OAuth)", agent: "claude", view: false, why: "the sign-in stays the agent's", cfg: () => ({ mcpJson: { sv: { type: "http", url: KEYED } } }) },
  { source: "remote HTTP with sign-in (header)", agent: "claude", view: false, why: "the sign-in stays the agent's", cfg: () => ({ mcpJson: { sv: { type: "http", url: OPEN, headers: { Authorization: "Bearer k-standin" } } } }) },
  { source: "remote HTTP with sign-in (bearer env)", agent: "codex", view: false, why: "the sign-in stays the agent's", cfg: () => ({ codexList: [{ name: "sv", enabled: true, transport: { type: "streamable_http", url: KEYED, bearer_token_env_var: "STANDIN_TOKEN" } }] }) },
];

for (const c of CASES) for (const where of ["mac", "vm"] as Where[]) {
  test(`${c.source} · ${c.agent} · ${where}: ${c.view ? "view" : `no view (${c.why})`}`, async () => {
    const m = machine(c.off, c.company);
    const board = `${c.agent}-${where}-${c.source}`;
    const server = c.server ?? "sv";
    const spec = (c.agent === "claude" ? claudeServers(m, c.cfg()) : codexServers(m, c.cfg()))[server];
    const run = await callShow(m, spec, board);
    try {
      if (run) {
        // the agent sees the same tools and the same answer: behind shepherdr-mcp the view's own tool is left out, and one
        // tool for the open views' tools comes in (the server has no search and execute of its own: app-tools.ts)
        expect(run.tools).toEqual(c.view ? ["show", "plain", "view_execute"] : ["show", "refresh", "plain"]);
        expect(run.answer.result.structuredContent).toMatchObject({ tool: "show", args: { board } });
      }
      const got = await chatGets(m, where, board, server);
      if (!c.view) {
        expect(got.list).toEqual([]);
        expect(got.id).toBeNull();
        return;
      }
      expect(got.list).toContainEqual(expect.objectContaining({ server, tool: "show", args: { board } }));
      expect(got.id).not.toBeNull();
      expect(got.html).toContain("Stand-in board");
      expect(got.call.result.structuredContent).toMatchObject({ tool: "refresh" });
    } finally {
      run?.stop();
    }
  }, 30_000);
}

test("shepherdr-mcp --url refuses an address that holds a sign-in, and a server that wants one fails the agent's call", async () => {
  for (const url of ["http://user:pw@127.0.0.1:1/mcp", "http://127.0.0.1:1/mcp?connection=abc"]) {
    const r = spawnSync(MCP_BIN, ["sv", "--url", url], { encoding: "utf8", input: "" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("leave this server to the agent");
  }
  const m = machine();
  const run = (await callShow(m, { command: MCP_BIN, args: ["sv", "--url", KEYED] }, "keyed"))!;
  expect(run.answer.error.message).toContain("sign-in");
  run.stop();
  expect(JSON.parse(spawnSync(MCP_BIN, ["--list", "0"], { env: m.env, encoding: "utf8" }).stdout)).toEqual([]);
}, 30_000);
