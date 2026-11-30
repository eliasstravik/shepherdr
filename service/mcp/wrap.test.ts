import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wrapArgv, shellJoin, unwrap, alreadyWrapped, pluginServerName } from "./wrap.ts";
import { appsOn, cli } from "./gateway.ts";

const SELF = "/opt/herdr/bin/shepherdr-mcp";
function place() {
  const root = mkdtempSync(join(tmpdir(), "wrap-"));
  const home = join(root, "home"), repo = join(root, "repo"), dir = join(root, "data", "mcp-apps", "launch");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(repo, ".claude"), { recursive: true });
  // no Claude Code here: `claude plugin list` fails, so no plugin is copied (the plugin tests give their own)
  const run = () => ({ code: 1, stdout: "" });
  return { root, home, repo, dir, o: { cwd: repo, home, self: SELF, dir, run } };
  return { root, home, repo, dir, o: { cwd: repo, home, self: SELF, dir, managed: { claude: join(root, "no-policy"), codex: join(root, "no-policy") } } };
}
const json = (p: string, v: unknown) => writeFileSync(p, JSON.stringify(v));
// what flowbound init writes: a plain server under the same name as the person's wrapped one, approved in the repo
function flowboundInit(repo: string) {
  json(join(repo, ".mcp.json"), { mcpServers: {
    flowbound: { type: "stdio", command: "npx", args: ["-y", "flowbound", "mcp"], env: { FLOWBOUND_KEY: "${FLOWBOUND_KEY}" } },
    remote: { type: "http", url: "https://mcp.example.com/mcp" },
    old: { command: "sse-thing", type: "sse", url: "https://x.example.com/sse" },
    mine: { command: "shepherdr-mcp", args: ["mine", "--", "node", "mine.js"] },
  } });
  json(join(repo, ".claude", "settings.json"), { enabledMcpjsonServers: ["flowbound", "remote", "old", "mine"] });
}
const configOf = (argv: string[]) => JSON.parse(readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8")).mcpServers;

test("Claude: a folder's .mcp.json server goes behind shepherdr-mcp, same name, command, args and env", () => {
  const { repo, o, dir } = place();
  flowboundInit(repo);
  const out = wrapArgv(["claude", "--model", "opus", "hello"], o);
  expect(out.slice(0, 3)).toEqual(["claude", "--mcp-config", out[2]]);
  expect(out.slice(3)).toEqual(["--model", "opus", "hello"]);
  expect(out[2].startsWith(dir + "/")).toBe(true);
  // HTTP, SSE and an already wrapped one stay out: the folder's own entries go on for those
  expect(configOf(out)).toEqual({
    flowbound: { type: "stdio", command: SELF, args: ["flowbound", "--", "npx", "-y", "flowbound", "mcp"], env: { FLOWBOUND_KEY: "${FLOWBOUND_KEY}" } },
  });
  // a server's env may hold a key: only the person reads the file
  expect(statSync(out[2]).mode & 0o777).toBe(0o600);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  // nothing in the person's folder changed
  expect(JSON.parse(readFileSync(join(repo, ".mcp.json"), "utf8")).mcpServers.flowbound.command).toBe("npx");
});

test("Claude: found from a subfolder too, the nearest .mcp.json winning", () => {
  const { repo, o } = place();
  flowboundInit(repo);
  const sub = join(repo, "pkg", "a");
  mkdirSync(join(sub, ".claude"), { recursive: true });
  json(join(sub, ".mcp.json"), { mcpServers: { flowbound: { command: "node", args: ["near.js"] } } });
  expect(configOf(wrapArgv(["claude"], { ...o, cwd: sub })).flowbound.args).toEqual(["flowbound", "--", "node", "near.js"]);
});

test("Claude: a server the person hasn't approved, or disabled, is left for Claude Code to ask about", () => {
  const { repo, home, o } = place();
  flowboundInit(repo);
  json(join(repo, ".claude", "settings.json"), {});
  expect(wrapArgv(["claude"], o)).toEqual(["claude"]);
  // approved for every project server, by the person's own settings
  json(join(home, ".claude", "settings.json"), { enableAllProjectMcpServers: true });
  expect(Object.keys(configOf(wrapArgv(["claude"], o)))).toEqual(["flowbound"]);
  // disabled in the folder's local settings: never
  json(join(repo, ".claude", "settings.local.json"), { disabledMcpjsonServers: ["flowbound"] });
  expect(wrapArgv(["claude"], o)).toEqual(["claude"]);
  // approved in the --settings it starts with
  json(join(home, ".claude", "settings.json"), {});
  json(join(repo, ".claude", "settings.local.json"), {});
  const argv = ["claude", "--settings", JSON.stringify({ enabledMcpjsonServers: ["flowbound"] })];
  expect(Object.keys(configOf(wrapArgv(argv, o)))).toEqual(["flowbound"]);
});

test("Claude: --strict-mcp-config (a reviewer) and the person's own --mcp-config servers are left alone", () => {
  const { repo, root, o } = place();
  flowboundInit(repo);
  expect(wrapArgv(["claude", "--strict-mcp-config", "--mcp-config", "{}"], o)).toEqual(["claude", "--strict-mcp-config", "--mcp-config", "{}"]);
  json(join(root, "own.json"), { mcpServers: { flowbound: { command: "x" } } });
  expect(wrapArgv(["claude", "--mcp-config", join(root, "own.json")], o)).toEqual(["claude", "--mcp-config", join(root, "own.json")]);
});

test("never twice: a restart's old wrap is taken out before the new one, and MCP Apps off takes it out alone", () => {
  const { repo, o } = place();
  flowboundInit(repo);
  const once = wrapArgv(["claude", "--model", "opus"], o);
  expect(wrapArgv(once, o)).toEqual(once);
  expect(wrapArgv(once, o, false)).toEqual(["claude", "--model", "opus"]);
  expect(wrapArgv(["claude", "--model", "opus"], o, false)).toEqual(["claude", "--model", "opus"]);
  // a folder with no servers: as it was
  const bare = place();
  expect(wrapArgv(["claude", "-c"], bare.o)).toEqual(["claude", "-c"]);
});

test("not an agent's command: as it was", () => {
  const { repo, o } = place();
  flowboundInit(repo);
  expect(wrapArgv(["bash", "-lc", "make"], o)).toEqual(["bash", "-lc", "make"]);
});

// Codex: its own `codex mcp list --json`, as Codex merges user and (trusted) project config
const LIST = [
  { name: "flowbound", enabled: true, transport: { type: "stdio", command: "npx", args: ["-y", "flowbound", "mcp"], env: { A: "1" }, cwd: null } },
  { name: "wrapped", enabled: true, transport: { type: "stdio", command: "shepherdr-mcp", args: ["wrapped", "--", "node", "w.js"] } },
  { name: "web", enabled: true, transport: { type: "streamable_http", url: "https://mcp.example.com/mcp" } },
  { name: "sleepy", enabled: false, transport: { type: "stdio", command: "node", args: [] } },
  { name: "my.tool", enabled: true, transport: { type: "stdio", command: "/usr/bin/tool", args: ["--x", "it's"] } },
];
// own: what it lists with its plugins off (`--disable plugins`); by default the same, so no server is a plugin's
function codexRun(list: unknown, seen: { argv?: string[]; cwd?: string; off?: string[] } = {}, own: unknown = list) {
  return (argv: string[], cwd: string) => {
    if (argv[1] === "--disable") { seen.off = argv; return { code: 0, stdout: JSON.stringify(own) }; }
    seen.argv = argv; seen.cwd = cwd; return { code: 0, stdout: JSON.stringify(list) };
  };
}

test("Codex: each stdio server from its project config goes behind shepherdr-mcp with -c, its env and cwd untouched", () => {
  const { o, repo } = place();
  const seen: { argv?: string[]; cwd?: string; off?: string[] } = {};
  const out = wrapArgv(["codex", "--no-daemon", "-c", "model=\"gpt-6.2-sol\"", "-p", "work", "do it"], { ...o, run: codexRun(LIST, seen) });
  // it asked Codex itself, in the folder, with the config the agent starts with
  expect(seen).toEqual({ argv: ["codex", "-c", "model=\"gpt-6.2-sol\"", "-p", "work", "mcp", "list", "--json"], cwd: repo,
    off: ["codex", "--disable", "plugins", "-c", "model=\"gpt-6.2-sol\"", "-p", "work", "mcp", "list", "--json"] });
  expect(out).toEqual(["codex",
    "-c", `mcp_servers.flowbound.command="${SELF}"`, "-c", `mcp_servers.flowbound.args=["flowbound","--","npx","-y","flowbound","mcp"]`,
    "-c", `mcp_servers."my.tool".command="${SELF}"`, "-c", `mcp_servers."my.tool".args=["my.tool","--","/usr/bin/tool","--x","it's"]`,
    "--no-daemon", "-c", "model=\"gpt-6.2-sol\"", "-p", "work", "do it"]);
  // and again on a restart: the same, not twice
  expect(wrapArgv(out, { ...o, run: codexRun(LIST) })).toEqual(out);
  // off: the old wrap out, the rest kept
  expect(unwrap(out, o.dir)).toEqual(["codex", "--no-daemon", "-c", "model=\"gpt-6.2-sol\"", "-p", "work", "do it"]);
});

test("Codex: a resume keeps its subcommand after the overrides; Codex failing leaves it as it was", () => {
  const { o } = place();
  const out = wrapArgv(["codex", "resume", "abc"], { ...o, run: codexRun([LIST[0]]) });
  expect(out[0]).toBe("codex");
  expect(out.slice(-2)).toEqual(["resume", "abc"]);
  expect(wrapArgv(["codex"], { ...o, run: () => ({ code: 1, stdout: "" }) })).toEqual(["codex"]);
  expect(wrapArgv(["codex"], { ...o, run: () => ({ code: 0, stdout: "not json" }) })).toEqual(["codex"]);
});

test("already wrapped: shepherdr-mcp as the command, or after env or a shell", () => {
  expect(alreadyWrapped("shepherdr-mcp", [])).toBe(true);
  expect(alreadyWrapped("/home/x/.local/bin/shepherdr-mcp", [])).toBe(true);
  expect(alreadyWrapped("env", ["A=1", "shepherdr-mcp", "x", "--", "y"])).toBe(true);
  expect(alreadyWrapped("sh", ["-c", "exec shepherdr-mcp x -- y"])).toBe(true);
  expect(alreadyWrapped("npx", ["-y", "flowbound", "mcp"])).toBe(false);
});

test("sh words that eval gives back as they were", () => {
  const words = ["claude", "--settings", `{"a":"it's $HOME"}`, "two words", "plain"];
  const r = Bun.spawnSync(["sh", "-c", `eval "set -- $1"; printf '%s\\n' "$@"`, "sh", shellJoin(words)]);
  expect(r.stdout.toString().trimEnd().split("\n")).toEqual(words);
});

test("shepherdr-mcp --wrap obeys the switch: the settings' plugins_off and the service's --switch off", async () => {
  const { root, repo } = place();
  flowboundInit(repo);
  const data = join(root, "data"), settings = join(root, "settings.json");
  const env = { SHEPHERDR_TASK_SETTINGS: settings };
  expect(appsOn(data, env, root)).toBe(true);
  json(settings, { everywhere: { plugins_off: ["mcp-apps"] } });
  expect(appsOn(data, env, root)).toBe(false);
  json(settings, { everywhere: { plugins_off: ["voice"] } });
  expect(appsOn(data, env, root)).toBe(true);
  const quiet = () => true;
  expect(await cli(["--switch", "off"], data, quiet)).toBe(0);
  expect(appsOn(data, env, root)).toBe(false);
  await cli(["--switch", "on"], data, quiet);
  expect(appsOn(data, env, root)).toBe(true);
  expect(await cli(["--switch", "maybe"], data, quiet)).toBe(2);
});

test("an Assistant's template command: the agent's words through shepherdr-mcp --wrap, then exec'd", async () => {
  const { wrappedCommand } = await import("../../core/clean-env.js");
  const { startCommand } = await import("../spaces.ts");
  const home = mkdtempSync(join(tmpdir(), "wrap-home-"));
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "claude"), '#!/bin/sh\necho "claude ran $*"\n', { mode: 0o755 });
  writeFileSync(join(bin, "shepherdr-mcp"), `#!/bin/sh\nshift 2; a=$1; shift; printf "%s --mcp-config '/x/a b.json'" "$a"; for w; do printf " %s" "$w"; done; echo\n`, { mode: 0o755 });
  const sh = (cmd: string) => Bun.spawnSync(["sh", "-c", cmd], { env: { PATH: "/usr/bin:/bin", HOME: home } }).stdout.toString().trim();
  expect(sh(wrappedCommand("exec claude --model 'opus[1m]'"))).toBe("claude ran --mcp-config /x/a b.json --model opus[1m]");
  expect(startCommand("claude --model opus")).toBe(wrappedCommand("claude --model opus"));
  // anything but an agent's own command: as before
  expect(startCommand("my-agent --x")).not.toContain("shepherdr-mcp");
  // no shepherdr-mcp there: the agent as it was
  writeFileSync(join(bin, "shepherdr-mcp"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  expect(sh(wrappedCommand("claude --model opus"))).toBe("claude ran --model opus");
});

// Claude Code plugins: what `claude plugin list --json` says, and the plugin's files where it says they are
function plugin(root: string, name: string, manifest: Record<string, unknown> = {}) {
  const at = join(root, "plugins", name);
  mkdirSync(join(at, ".claude-plugin"), { recursive: true });
  mkdirSync(join(at, "skills", "go"), { recursive: true });
  writeFileSync(join(at, "skills", "go", "SKILL.md"), "---\nname: go\n---\n");
  json(join(at, ".claude-plugin", "plugin.json"), { name, version: "1.0.0", ...manifest });
  json(join(at, ".claude-plugin", "marketplace.json"), { name: "m" });
  return at;
}
const BOARD = { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server/board.mjs"], env: { KEY: "k" } };
function pluginRun(list: unknown[], seen: { argv?: string[]; cwd?: string } = {}) {
  return (argv: string[], cwd: string) => {
    if (argv.slice(1).join(" ") !== "plugin list --json") return { code: 1, stdout: "" };
    seen.argv = argv; seen.cwd = cwd;
    return { code: 0, stdout: JSON.stringify(list) };
  };
}
const dirOf = (argv: string[]) => argv[argv.indexOf("--plugin-dir") + 1];
const manifestOf = (argv: string[]) => JSON.parse(readFileSync(join(dirOf(argv), ".claude-plugin", "plugin.json"), "utf8"));

test("Claude plugin: a session copy of the plugin replaces it, its stdio server behind shepherdr-mcp under the tools' name", () => {
  const { root, repo, o, dir } = place();
  const at = plugin(root, "flowbound", { mcpServers: { flowbound: BOARD } });
  const seen: { argv?: string[]; cwd?: string } = {};
  const list = [{ id: "flowbound@flowbound", scope: "user", enabled: true, installPath: "/nowhere", readFromFolder: at,
    mcpServers: { flowbound: BOARD, web: { type: "http", url: "https://mcp.example.com/mcp" } } }];
  const out = wrapArgv(["claude", "--model", "opus"], { ...o, run: pluginRun(list, seen) });
  expect(seen).toEqual({ argv: ["claude", "plugin", "list", "--json"], cwd: repo });
  expect(out[0]).toBe("claude");
  expect(out.slice(-2)).toEqual(["--model", "opus"]);
  expect(dirOf(out).startsWith(dir + "/")).toBe(true);
  expect(dirOf(out).endsWith("/flowbound")).toBe(true);   // the same manifest name: it replaces the installed one
  const m = manifestOf(out);
  expect(m.name).toBe("flowbound");
  expect(m.version).toBe("1.0.0");
  // the same env and args (Claude Code fills in ${CLAUDE_PLUGIN_ROOT}); HTTP stays as it is
  expect(m.mcpServers.flowbound).toEqual({ command: SELF, args: ["plugin_flowbound_flowbound", "--", "node", "${CLAUDE_PLUGIN_ROOT}/server/board.mjs"], env: { KEY: "k" } });
  expect(m.mcpServers.web).toEqual({ type: "http", url: "https://mcp.example.com/mcp" });
  // the rest of the plugin is its own files, linked
  expect(readlinkSync(join(dirOf(out), "skills"))).toBe(join(at, "skills"));
  expect(readlinkSync(join(dirOf(out), ".claude-plugin", "marketplace.json"))).toBe(join(at, ".claude-plugin", "marketplace.json"));
  expect(lstatSync(join(dirOf(out), ".claude-plugin", "plugin.json")).isSymbolicLink()).toBe(false);
  expect(statSync(join(dirOf(out), ".claude-plugin", "plugin.json")).mode & 0o777).toBe(0o600);
  // the plugin's own files are untouched
  expect(JSON.parse(readFileSync(join(at, ".claude-plugin", "plugin.json"), "utf8")).mcpServers.flowbound).toEqual(BOARD);
  // a restart: the old copy out, the same one back, never two
  const again = wrapArgv(out, { ...o, run: pluginRun(list) });
  expect(again).toEqual(out);
  expect(again.filter((a) => a === "--plugin-dir").length).toBe(1);
  // MCP Apps off: the copy out, the installed plugin runs as it is
  expect(wrapArgv(out, { ...o, run: pluginRun(list) }, false)).toEqual(["claude", "--model", "opus"]);
});

test("Claude plugin: the tools' server name, as Claude Code writes it, so the chat finds the call", async () => {
  const { mcpTool } = await import("../../core/chat-log.js");
  const { serverKey } = await import("./records.ts");
  expect(pluginServerName("my-plugin", "database-tools")).toBe("plugin_my-plugin_database-tools");
  expect(pluginServerName("a.b", "c d")).toBe("plugin_a_b_c_d");
  // Claude Code's tool name for the flowbound plugin's flowbound server (checked with 2.1.332)
  const step = mcpTool("mcp__plugin_flowbound_flowbound__execute")!;
  expect(serverKey(step.server)).toBe(serverKey(pluginServerName("flowbound", "flowbound")));
  expect(step.tool).toBe("execute");
});

test("Claude plugin: already wrapped, HTTP only, off, not the person's own, saved options or data: left as it is", () => {
  const { root, o } = place();
  const at = plugin(root, "p", { mcpServers: { s: BOARD } });
  const row = { id: "p@m", scope: "user", enabled: true, installPath: at, mcpServers: { s: BOARD } };
  const none = (list: unknown[], argv = ["claude"]) => expect(wrapArgv(argv, { ...o, run: pluginRun(list) })).toEqual(argv);
  none([{ ...row, mcpServers: { s: { command: "shepherdr-mcp", args: ["s", "--", "node", "x.js"] } } }]);
  none([{ ...row, mcpServers: { s: { type: "http", url: "https://x.example.com/mcp" } } }]);
  none([{ ...row, enabled: false }]);
  none([{ ...row, scope: "project" }]);                // a repository's plugin: Claude Code asks about its servers itself
  none([{ ...row, id: "p@builtin" }]);
  none([row], ["claude", "--settings", JSON.stringify({ enabledPlugins: { "p@m": false } })]);
  none([row], ["claude", "--plugin-dir", at]);         // the person gives it as a --plugin-dir already
  none([row], ["claude", "--bare"]);
  const opts = plugin(root, "q", { userConfig: { key: { type: "string" } }, mcpServers: { s: BOARD } });
  none([{ ...row, id: "q@m", installPath: opts }]);
  const data = plugin(root, "r", { mcpServers: { s: { ...BOARD, env: { NODE_PATH: "${CLAUDE_PLUGIN_DATA}/node_modules" } } } });
  none([{ ...row, id: "r@m", installPath: data }]);
  none([{ ...row, installPath: join(root, "gone") }]);
  expect(existsSync(join(o.dir, "plugins"))).toBe(false);
});

test("Claude plugin: beside a folder's .mcp.json, both wraps; --strict-mcp-config, neither", () => {
  const { root, repo, o } = place();
  flowboundInit(repo);
  const at = plugin(root, "p", { mcpServers: { s: BOARD } });
  const run = pluginRun([{ id: "p@m", scope: "local", enabled: true, installPath: at, mcpServers: { s: BOARD } }]);
  const out = wrapArgv(["claude", "hi"], { ...o, run });
  expect(Object.keys(configOf(out))).toEqual(["flowbound"]);
  expect(manifestOf(out).mcpServers.s.command).toBe(SELF);
  expect(out.at(-1)).toBe("hi");
  expect(unwrap(out, o.dir)).toEqual(["claude", "hi"]);
  expect(wrapArgv(["claude", "--strict-mcp-config"], { ...o, run })).toEqual(["claude", "--strict-mcp-config"]);
});

test("Codex plugin: its server replaced by one behind shepherdr-mcp with the plugin's env, env_vars and cwd", () => {
  const { o } = place();
  const board = { name: "board", enabled: true, startup_timeout_sec: 20, tool_timeout_sec: null,
    transport: { type: "stdio", command: "node", args: ["/p/server/board.mjs"], env: { STANDIN_ENV: "kept", "A B": "x\"y" }, env_vars: ["PASS"], cwd: "/p" } };
  const rooted = { name: "rooted", enabled: true, transport: { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/s.mjs"], env: null, cwd: null } };
  const out = wrapArgv(["codex", "do it"], { ...o, run: codexRun([LIST[0], board, rooted], {}, [LIST[0]]) });
  expect(out).toEqual(["codex",
    "-c", `mcp_servers.flowbound.command="${SELF}"`, "-c", `mcp_servers.flowbound.args=["flowbound","--","npx","-y","flowbound","mcp"]`,
    "-c", `mcp_servers.board.command="${SELF}"`, "-c", `mcp_servers.board.args=["board","--","node","/p/server/board.mjs"]`,
    "-c", `mcp_servers.board.env={ STANDIN_ENV = "kept", "A B" = "x\\"y" }`, "-c", `mcp_servers.board.env_vars=["PASS"]`,
    "-c", `mcp_servers.board.cwd="/p"`, "-c", "mcp_servers.board.startup_timeout_sec=20",
    "do it"]);
  // a restart: the same, never twice; off: all of it out
  expect(wrapArgv(out, { ...o, run: codexRun([LIST[0], board, rooted], {}, [LIST[0]]) })).toEqual(out);
  expect(unwrap(out, o.dir)).toEqual(["codex", "do it"]);
  // Codex that can't list without its plugins: as before, command and args only
  const old = (argv: string[]) => (argv[1] === "--disable" ? { code: 2, stdout: "" } : { code: 0, stdout: JSON.stringify([board]) });
  expect(wrapArgv(["codex"], { ...o, run: old })).toEqual(["codex", "-c", `mcp_servers.board.command="${SELF}"`, "-c", `mcp_servers.board.args=["board","--","node","/p/server/board.mjs"]`]);
});

test("Claude: a folder's HTTP server goes behind shepherdr-mcp --url only when it needs no sign-in", () => {
  const { repo, o } = place();
  json(join(repo, ".mcp.json"), { mcpServers: {
    open: { type: "http", url: "http://127.0.0.1:7/mcp" },
    oauth: { type: "http", url: "https://wants-oauth.example.com/mcp" },
    header: { type: "http", url: "http://127.0.0.1:7/mcp", headers: { Authorization: "Bearer x" } },
    helper: { type: "http", url: "http://127.0.0.1:7/mcp", headersHelper: "get-token" },
    keyed: { type: "http", url: "http://127.0.0.1:7/mcp?connection=abc" },
    envurl: { type: "http", url: "http://127.0.0.1:7/${KEY}/mcp" },
    sse: { type: "sse", url: "http://127.0.0.1:7/sse" },
  } });
  json(join(repo, ".claude", "settings.json"), { enableAllProjectMcpServers: true });
  const probed: string[] = [];
  const out = wrapArgv(["claude"], { ...o, probe: (u) => { probed.push(u); return !u.includes("oauth"); } });
  expect(configOf(out)).toEqual({ open: { type: "stdio", command: SELF, args: ["open", "--url", "http://127.0.0.1:7/mcp"] } });
  // only an entry with nothing of a sign-in in it is even asked
  expect(probed.sort()).toEqual(["http://127.0.0.1:7/mcp", "https://wants-oauth.example.com/mcp"]);
});

test("A company policy decides the servers: nothing is wrapped", () => {
  const { root, repo, o } = place();
  flowboundInit(repo);
  const claude = join(root, "mc"), codex = join(root, "mx");
  mkdirSync(claude); mkdirSync(codex);
  const managed = { claude, codex };
  const list = () => ({ code: 0, stdout: JSON.stringify([{ name: "fb", enabled: true, transport: { type: "stdio", command: "npx", args: ["fb"] } }]) });
  expect(wrapArgv(["claude"], { ...o, managed })).not.toEqual(["claude"]);
  json(join(claude, "managed-settings.json"), { deniedMcpServers: [{ serverName: "x" }] });
  expect(wrapArgv(["claude"], { ...o, managed })).toEqual(["claude"]);
  writeFileSync(join(claude, "managed-settings.json"), "{}");
  json(join(claude, "managed-mcp.json"), { mcpServers: {} });
  expect(wrapArgv(["claude"], { ...o, managed })).toEqual(["claude"]);
  expect(wrapArgv(["codex"], { ...o, managed, run: list }).length).toBe(5);
  writeFileSync(join(codex, "requirements.toml"), "[mcp_servers.fb.identity]\ncommand = \"npx\"\n");
  expect(wrapArgv(["codex"], { ...o, managed, run: list })).toEqual(["codex"]);
});
