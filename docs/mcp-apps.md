# MCP Apps

When an agent calls an MCP tool that has a view (the [MCP Apps standard](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx),
2026-01-26), Shepherdr draws that view in the chat, under the call, on a computer and on a phone. Claude Code, Codex
or any agent that takes an MCP server on stdio.

## What shows views

With MCP Apps on (Settings › Plugins), for agents Shepherdr starts (tasks and Assistant chats), on this computer and on
linked VMs alike. `service/mcp/matrix.test.ts` runs these rows as cases (Claude Code and Codex, Mac and VM); the
SSE, own-terminal and Codex plugin HTTP rows follow from the code and aren't run.

| Where the server comes from | Claude Code | Codex |
| --- | --- | --- |
| Your own entry with `shepherdr-mcp` in it (`claude mcp add --scope user …`, `codex mcp add …`) | ✅ view | ✅ view |
| Your own plain entry, stdio (`claude mcp add` without `shepherdr-mcp`) | ❌ Shepherdr never reads `~/.claude.json` (it holds your sign-in): add it with `shepherdr-mcp` | ✅ wrapped at start (Codex lists its servers itself) |
| A folder's config, stdio (`.mcp.json`, `.codex/config.toml`) | ✅ wrapped at start (servers you approved) | ✅ wrapped at start (trusted folders) |
| A Codex profile (`--profile`) | — | ✅ wrapped at start (that profile's servers) |
| An agent plugin's server, stdio (your own install) | ✅ wrapped at start (`--plugin-dir` copy, see Plugins below) | ✅ wrapped at start |
| An agent plugin's server, HTTP with no sign-in | ✅ wrapped at start as `shepherdr-mcp --url` | ❌ as other Codex HTTP servers |
| A plugin with saved options or its own data folder, a repository's (project scope) plugin, a Codex plugin server using `${PLUGIN_ROOT}` | ❌ left as it is (see Plugins below) | ❌ same |
| `--mcp-config` given at start (e.g. in a task's agent command) | ❌ left as given: write `shepherdr-mcp` into that file (✅ then) | — |
| HTTP, no sign-in, in a folder's `.mcp.json` | ✅ wrapped at start as `shepherdr-mcp <name> --url <address>` | ❌ a `-c` can't take Codex's `url` away: add it yourself with `shepherdr-mcp --url` (✅ then) |
| HTTP, no sign-in, your own entry with `shepherdr-mcp <name> --url <address>` | ✅ view | ✅ view |
| HTTP with a sign-in (OAuth, a header, a bearer env var, a key in the address) | ❌ by design: the sign-in stays the agent's | ❌ by design |
| claude.ai connectors synced into Claude Code | ❌ by design: remote, signed in with your claude.ai account | — |
| Company policy: Claude Code's `managed-mcp.json`, or `allowedMcpServers`/`deniedMcpServers` in managed settings; Codex's `requirements.toml` with `mcp_servers` | ❌ left as they are: the company's file is the only servers, and a rule may match a server by its command, which `shepherdr-mcp` would change (an admin can put `shepherdr-mcp` in the company's own entries: ✅ then) | ❌ same |
| SSE (the older HTTP transport) | ❌ not covered | ❌ not covered |
| Any agent Shepherdr didn't start (your own terminal) | only your own `shepherdr-mcp` entries (the start wrap isn't there) | same |

Why no views for servers with a sign-in: a view's HTML and its own calls come from the server, so whatever shows them
must talk to it. For a server with a sign-in that would mean using the agent's token, which Shepherdr never reads,
copies, keeps or uses. The agents' hooks (Claude Code's `PostToolUse`) carry a tool's result, but not the tool's view
or its HTML, and no documented option lets another program read a resource through the agent's own MCP link. What
works today: a server that also ships a stdio command holding its own sign-in (Flowbound's `npx flowbound connect
<address>`, or a bridge like `mcp-remote`) is a stdio server, and `shepherdr-mcp` goes in front of it as in the first rows.

## Set it up

Put `shepherdr-mcp` in front of the server, with the agent's own MCP command. The first word after `shepherdr-mcp` is the
server's name, then `--` and the command that starts the server:

```bash
claude mcp add flowbound -- shepherdr-mcp flowbound -- npx -y flowbound mcp
codex mcp add flowbound -- shepherdr-mcp flowbound -- npx -y flowbound mcp
```

Restart the agent. Its calls to that server's tools now show their views in the chat. Nothing else changes for the
agent: it sees the same tools and gets the same answers.

`--scope user` (Claude Code) puts it in every folder; Codex's `codex mcp add` is global already:

```bash
claude mcp add --scope user flowbound -- shepherdr-mcp flowbound -- npx -y flowbound mcp
```

### Folders with their own MCP config

Many tools write their own MCP config into a folder (`flowbound init` writes `.mcp.json` and `.codex/config.toml`),
often under the same name as yours. The agent then runs the folder's plain copy, not yours behind `shepherdr-mcp`, and no
view shows. Shepherdr covers that itself: while MCP Apps is on, every agent it starts (tasks and Assistant chats,
Claude Code and Codex, on this computer and on other machines) gets each of its stdio MCP servers behind `shepherdr-mcp`,
the folder's ones too. Nothing to set up per folder, and nothing in the folder changes (no git diff):

- **Claude Code**: the folder's `.mcp.json` servers (found from the folder up, as Claude Code finds them) go to the
  agent as `--mcp-config <file>`, each as `shepherdr-mcp <name> -- <its command>`, with the same name, args and env. A
  server given that way wins over the folder's. Only servers you approved (`enabledMcpjsonServers` or
  `enableAllProjectMcpServers` in Claude Code's settings, never one in `disabledMcpjsonServers`); a new one stays for
  Claude Code to ask about, and is covered from the next start once you say yes. Your own `claude mcp add` servers
  (user or local scope) aren't read: Shepherdr never opens `~/.claude.json`, which holds your sign-in too, so add those
  with `shepherdr-mcp` as above. If one of those has the same name as a folder's, the folder's (wrapped) one runs.
- **Codex**: Shepherdr asks Codex itself (`codex mcp list --json`, in the folder, with the agent's own `-c` and
  `--profile`) which servers it will run, from your config and a trusted folder's `.codex/config.toml`, and starts
  it with `-c mcp_servers.<name>.command=shepherdr-mcp -c mcp_servers.<name>.args=[<name>, "--", …]`: env, cwd and the
  rest stay from the config. A folder you haven't trusted stays out, as Codex keeps it out.
- **Plugins** (Claude Code plugins installed with `claude plugin install`, Codex plugins): their MCP servers are
  covered the same way, with no setup per plugin, and the installed plugin is never changed.
  - Claude Code: a plugin's server can't be given again under its own name (`plugin:<plugin>:<server>`), so the plugin
    is: the agent starts with `--plugin-dir <copy>`, a copy for that start that Claude Code's docs say replaces the
    installed plugin of the same name. Every file in it is a link to the plugin's own; only its manifest is written,
    with its stdio servers behind `shepherdr-mcp`. Same plugin, same skills, same tool names
    (`mcp__plugin_<plugin>_<server>__…`), one server. Which plugins are on in the folder, and their servers, come from
    Claude Code (`claude plugin list --json`). Only your own installs (user or local scope); a repository's plugin
    (project scope) stays for Claude Code to ask about. A plugin with saved options (`userConfig`) or its own data
    folder (`${CLAUDE_PLUGIN_DATA}`) stays as it is: those are kept per plugin and wouldn't reach the copy. Copies go
    in `mcp-apps/launch/plugins/`.
  - Codex: a plugin's servers show in `codex mcp list --json` too; Shepherdr tells them from your config's with the
    same list run with `--disable plugins`, and gives them as `-c mcp_servers.<name>.…` with the plugin's env,
    `env_vars` and cwd. One using `${PLUGIN_ROOT}` (filled in only for the plugin) stays as it is.
- A company policy (Claude Code's `managed-mcp.json` or an MCP allow/deny list in its managed settings, Codex's
  `requirements.toml` with `mcp_servers`) turns the wrap off for that agent: the table above says why.
- Never twice (a server already behind `shepherdr-mcp` stays as it is), never an SSE server or an HTTP one with a sign-in
  (a folder's HTTP server without one goes behind `shepherdr-mcp --url`, as above), and a restart takes
  the last start's wrap out before adding it again. The generated `--mcp-config` files are kept in the service's
  folder (`mcp-apps/launch/`, readable only by you: a server's env may hold a key).
- MCP Apps off: agents start as they are. Other machines hear it from the service (`shepherdr-mcp --switch on|off`, sent
  when it changes, and again every minute until a machine that was offline gets it).

How: each start runs `shepherdr-mcp --wrap -- <agent command>` in the agent's folder on its machine just before the agent
starts (`service/mcp/wrap.ts`); without `shepherdr-mcp` there, or if anything fails, the agent starts as it was.

### Servers over HTTP

A server over Streamable HTTP that needs no sign-in (one you run yourself, a public one) goes behind `shepherdr-mcp` with
`--url` instead of a command:

```bash
claude mcp add --scope user board -- shepherdr-mcp board --url http://127.0.0.1:8080/mcp
codex mcp add board -- shepherdr-mcp board --url http://127.0.0.1:8080/mcp
```

The agent starts `shepherdr-mcp` on stdio and it talks HTTP to the server, sending nothing of the agent's: no token, header
or cookie. It refuses an address with a user, a password or a query in it (where a key often sits, like a
`?connection=` link), and a server that answers 401 or 403 fails the call with a note to leave it to the agent. A
folder's `.mcp.json` HTTP server is put behind it at each start (Claude Code only) when its entry has nothing of a
sign-in (no `headers`, `headersHelper`, `oauth`, `${VAR}` or query) and it answers an `initialize` with none
(`shepherdr-mcp --probe <address>`, the agent's own first request, ended at once); any other stays the agent's.

### On another machine

The same commands work on a machine the Shepherdr service reaches over its machine links (a VM): `shepherdr-task
machines sync` (and every update) puts `shepherdr-mcp` there with the other tools, in `~/.local/bin`. It runs on Bun, or
on Node when there is no Bun. Views from agents there show in the chat like any other: the service reads them over
the machine link, and a view's own calls go back to that machine's gateway after the same yes.

## What you see

- A card under the call: the server and tool, then the view, as high as the view asks.
- Full screen, as Claude shows it (Claude's "interactive connectors", Nov 2026): on a computer or tablet the view opens
  in a panel beside the chat, which keeps working (you write, the agent answers, the view keeps its state and keeps
  getting its results). Drag the edge to size it (half the window until you do; kept on the device); its X or the
  card's shrink button brings it back into the chat. One panel at a time: another view's expand takes it. On a phone
  the view takes the screen, with the message box at its foot and the agent's newest reply above it (tap it, or the
  shrink button, for the chat). The view always hears `displayMode: "fullscreen"` and its real size
  (`containerDimensions`), live.
- A view goes full screen only right after a click in it (as hosts ask); back into the chat at any time.
- A view that prefers it (`_meta.ui.preferredDisplayMode: "fullscreen"` on its resource's content, Claude's extension)
  opens beside the chat on its own once, when the agent has just called it and it didn't fail, on a wide window, while
  the panel is free or shows the same server's view (a new call of the same server replaces it), and not after you
  closed the panel in that chat. A view with no inline mode shows as a card that opens it.
- **App tools**: a view can have tools of its own (it answers `tools/list` and `tools/call`, and says
  `notifications/tools/list_changed`). While it is open, the agent that made it can use them. The agent's tool list
  stays as small as the server made it (no tool per view tool), in Code Mode, as Singular's search, execute, show:
  - a server with its own `search` and `execute`: `search`'s answer also lists the open view's tools (`view.<name>`);
    code given to `execute` that uses `view.` runs in `shepherdr-mcp`, `await view.add_card({...})` going to the view;
    code without it goes to the server as before;
  - any other server that shows views gets one tool more, `view_execute`: the same code, with `view.search("words")`.
  Each call asks you in the chat first, like Claude: the tool's name (the view's own title beside it), its input,
  **No**, **Always allow** (that tool of that server, from then on) or **Allow once**. Claude's limits: 64 tools, 1 MiB
  of definitions, names of letters, digits, `.`, `_`, `-`, object input schemas (64 KiB at most), 45 s for the view's
  answer after your yes, 100,000 characters of answer. A closed view's tools go after 45 s; the agent hears so.
- **Embedded sites**: a view may show a site inside it (`_meta.ui.csp.frameDomains`): `https` only, an exact host (a
  port if it likes) or `*.domain`; never an IP address, `localhost`, a private-network name (`app.internal`,
  `nas.local`, one word) or a wildcard over a shared suffix (`*.co.uk`, Tailscale's own suffix, `*.github.io`). A machine on
  your own tailnet (its MagicDNS name) is fine: only you can reach it.
- **An origin of its own** (`_meta.ui.domain`, and any view that embeds sites): the server's views run at a private
  tailnet origin of their own, `https://<this machine>:<port>` (21000 and up, tailnet only, never funnel), the same
  every time, so their storage stays and a site they embed can name it in `frame-ancestors`. Still sandboxed (no
  moving the app's page, no dialogs or downloads of their own), framed only by the app. Cookies don't keep to a port:
  another server's view with an origin of its own on the same machine could read a cookie one sets. Views that need
  neither stay in the sandbox with no origin, as before. Without Tailscale they stay there too.
- **Downloads** (`ui/download-file`): the view's files (text or base64, never a link) are saved once you say
  **Download**; a file type that runs on its own (`.exe`, `.dmg`, `.js`, `.jar`…) refuses the whole request.
- A view that has nothing to show for a call (it reports no height) folds away.
- A view that wants to run a tool asks first: **Allow once**, **Always** (that tool, from then on) or **No**.
- A view's words for the chat go into the message box for you to send; a link it opens asks first when the browser
  blocks it.
- A link to a server on the agent's own machine (`http://127.0.0.1:<port>`, `localhost`, `[::1]`; "Open as page", or a
  plain link in the view) opens on any of your devices: Shepherdr shares that server privately on its own tailnet
  HTTPS port (20480 and up, tailnet only, never funnel) with the app's sign-in check. Nothing answering there: the
  card says so in plain words instead of opening a dead link. Any other address opens as it is.
- Once the agent stops, its views stay, read only: their own calls need the agent's link to the server.
- **Always** is per server and machine: the same server name on another machine asks again.

## How it works

```text
agent ──stdio── shepherdr-mcp ──stdio── the MCP server
                   │ keeps each call to a tool with a view, and the view's HTML (resources/read)
                   │ listens on a socket for the view's own calls
Shepherdr service ─┘ /api/mcp-apps/<id>: the call, its HTML, its sandbox, the view's calls
web app: the chat finds the call by server, tool, input and time; draws the view in a sandbox

agent on another machine ── shepherdr-mcp there (keeps its calls there)
                               │ shepherdr-mcp --list / --get / --html / --call, run there over herdr-core's machine link
Shepherdr service ─────────────┘ /api/mcp-apps/on/<machine>/<id>: the same, read there; the yes is asked here
```

- `service/mcp/gateway.ts`: the gateway. Its initialize says the host shows `text/html;profile=mcp-app` views
  (`capabilities.extensions["io.modelcontextprotocol/ui"]`); `tools/list` leaves out tools only a view may call
  (`visibility: ["app"]`). Calls are kept in the service's folder (`mcp-apps/`), 30 days.
- `service/mcp-apps.ts`: the routes. The sandbox proxy is served with a CSP `sandbox` header and no
  `allow-same-origin`, so it has no origin of its own and can't reach the app's. The view runs in its inner frame under
  the CSP its resource declares (`_meta.ui.csp`), never wider than the spec's restrictive default plus those origins.
  Only clipboard writing is granted of the permissions a view may ask for.
- `web/plugins/mcp-apps/bridge.ts`: the host's side of the postMessage bridge: `ui/initialize` (host capabilities,
  theme, display modes, size), tool input and result, `tools/call` and `resources/read` through the gateway,
  `ui/open-link`, `ui/message`, `ui/request-display-mode`, size changes and teardown.
- `service/mcp/remote.ts`: another machine's calls. Every 10 s, while a page is open, it asks each linked machine for
  the calls started since the last it saw (`shepherdr-mcp --list <since>`), so that machine's chats find their views; a
  view's data, HTML and calls are read there when the page asks. Over herdr-core's `machine.exec` only, the link
  the service already uses for other machines' tasks and artifacts: private, never public.
- `service/local-pages.ts`: "Open as page". `POST /api/mcp-apps/<id>/page {url}` checks the link is loopback, that
  something answers there (on the view's own machine), then gives that (machine, port) a tailnet HTTPS port of its own
  (`tailscale serve --bg --https=<p>` to one listener on 127.0.0.1), so the page keeps its own origin: its absolute
  paths and cookies work and it can't reach the app. The listener lets in only the machine owner's Tailscale login on a
  connection tailscaled opened, on that port's host; only the page itself sends (its origin), another site only links
  to it. Requests go to 127.0.0.1 there, or over `machine.exec` (curl, the body on stdin) for another machine; the
  server's own address in its answers becomes the page's. Not passed on: WebSockets.
- `shepherdr-mcp` on other machines: `bun run build` makes `web/dist/shepherdr-mcp.mjs`, one file with no Bun in it;
  `shepherdr-task machines sync` copies it and the launcher to `~/.local/share/shepherdr-tools/mcp/`, linked from `~/.local/bin`.
- `service/mcp/http.ts`: the Streamable HTTP link for `shepherdr-mcp --url` (POST each message, JSON or event-stream
  replies, the server's GET stream, DELETE at the end) and `--probe`.
- `service/mcp/app-tools.ts`: app tools. The page lists the open view's tools to the agent's gateway
  (`POST /api/mcp-apps/<id>/app {op:"tools"}`), waits for the agent's calls (`{op:"next"}`, 20 s at a time) and sends
  the view's answers (`{op:"answer"}`); the same goes over `shepherdr-mcp --call` for another machine. The agent's code
  for a view runs in a worker thread of `shepherdr-mcp`, ended when its time is up, in a context of its own that holds
  nothing of `shepherdr-mcp`'s: only strings cross, and eval is off.
- `service/view-origins.ts`: a server's views' own origin, shared on the tailnet as "Open as page" is.
- `web/demo/board/`: a small server with a view that uses all of this (search, execute, show; app tools, full screen it
  prefers, an embedded site, a download, a link and a message): `shepherdr-mcp board -- node web/demo/board/server.mjs`.
- Not yet: `ui/update-model-context` reaching the agent, and plugins that the wrap leaves as they are (a
  repository's Claude Code plugin, one with saved options or its own data folder, a Codex plugin server using
  `${PLUGIN_ROOT}`). Never: servers with a sign-in (above).

## The matrix

`bun test service/mcp/matrix.test.ts` runs every row of the table (GitHub runs it on each pull request) with real
processes: the real `shepherdr-mcp --wrap`, the real gateway, a stand-in server with a view (`service/mcp/standin.ts`, on
stdio or HTTP on 127.0.0.1, with and without a sign-in), and a stand-in agent that starts the servers its config names
the way Claude Code or Codex does. Each case checks the call shows in `shepherdr-mcp --list` and the service hands the chat
its view (its HTML, and the view's own call through the gateway), on this machine and on a VM read over a stand-in
machine link (`shepherdr-mcp --list/--html/--call`, as `service/mcp/remote.ts` does).

What CI can't run is the real agents. The manual run, on a Mac and on a linked VM, with MCP Apps on:

1. `bun service/mcp/standin.ts --http` (note its port), and in a scratch folder a `.mcp.json` with
   `{"mcpServers":{"sv":{"type":"http","url":"http://127.0.0.1:<port>/mcp"},"st":{"command":"bun","args":["<repo>/service/mcp/standin.ts"]}}}`,
   approved in Claude Code; for Codex the same two in that folder's `.codex/config.toml` (trusted).
2. Start a task there from Shepherdr with Claude Code, then one with Codex. Ask each: "call the show tool on st and
   on sv".
3. Check: `shepherdr-mcp --list 0` on that machine has both calls (Codex: only `st`, as the table says), and the chat shows
   the "Stand-in board" card under each; its view's own call (the `refresh` tool) asks first.
4. Again with `--token k` on the stand-in: no view, and the agent signs in itself (or fails) as it would without
   Shepherdr.

The switch: Settings › Plugins › MCP Apps.
