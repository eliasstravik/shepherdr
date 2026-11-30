# Plugins

Every feature of the app is a plugin. A plugin fills named places in the shell, so one can be added without touching
the rest. [`web/plugins.json`](../web/plugins.json) is the list, in order.

| Plugin | Switch | What it is | Off means |
|---|---|---|---|
| chat | always on | A chat's messages, cards and message box | |
| tasks | always on | The Tasks pane, a task's thread, the review card | |
| artifacts | always on | The Artifacts pane, a page's tile in a chat, Mark up | |
| search | always on | The command palette: finds anything and runs any command (⌘K, Ctrl+K) | |
| shortcuts | always on | The shortcuts sheet (?), Settings › Shortcuts and the app's own commands ([shortcuts.md](shortcuts.md)) | |
| alerts | always on | Push alerts, one choice per device | |
| analytics | always on | Settings › Personal analytics, kept only on your machines ([analytics.md](analytics.md)); its own switch turns recording off | |
| terminal | yes | Your own terminal in a space or a task, and "View as terminal" | No Terminal menu items |
| screens | yes | An agent's browser and desktop: watch, Take over, Hand back | No Screen menu item, live picture or card |
| voice | yes | Voice over the whole app, dictation in the message box, and Settings › Voice (the ElevenLabs key) | No voice or mic button, no Voice page |
| schedules | yes | Tasks › Scheduled | No Scheduled tab |
| reactions | yes | Emoji reactions on messages | No emoji row in a message's menu |
| mcp-apps | yes | MCP Apps: the view of an MCP tool an agent called, drawn in the chat ([mcp-apps.md](mcp-apps.md)) | Calls show as plain steps |
| recaps | yes | Recap in a chat's menu and the palette: a short recap, asked only when you pick it | No Recap row (an agent's own recaps still show) |
| files | yes, off until switched on | Files: the shown space's folder as a tree, on its machine ([below](#files)) | No Files button, pane or bar item |
| diff | yes, off until switched on | Diff viewer: the Changes pane beside Tasks and Artifacts. What a task changed against its base, or what isn't committed in a space's folder, file by file; read only. A Ready card's files open there | No Changes button, pane or menu row |

Settings › Plugins has the switches. They are kept as `everywhere.plugins_off` in `~/.config/shepherdr/settings.json`
(`service/next.ts` `PLUGINS`). A plugin marked `offByDefault` there stays off until switched on, kept as
`everywhere.plugins_on`. An open page starts again when a switch flips.

## Files

- Off until you switch it on in Settings › Plugins. Then Files sits beside Artifacts and Tasks (the folder button in a
  chat's header, Files in a phone's bottom bar, G F).
- It shows the shown space's folder on the machine the space lives on, as a tree. Tap a file to read it (text, and
  pictures). Drop files from your computer on a folder to put them there; drag a file or folder onto another folder to
  move it (on a computer). A right click, or a long press on a phone, has Download: a file as it is, a folder as a zip.
- Only inside the space's folder: a path never leaves it, and a link that leads out of it is shown greyed and never
  followed. `.git` is left out of the tree and of a zip. Dropped folders aren't uploaded: zip them first.
- Sizes: text shows its first 400 KB. On the machine that serves Shepherdr, an upload is at most 100 MB. On another
  machine, a file or zip is at most 8 MB either way (what herdr-core carries in one call).
- Each step runs a small Python program on the space's machine through herdr-core (`service/files.ts`); nothing is
  public, the same private link as the rest of the app.

## Diff viewer

- Off until you switch it on in Settings › Plugins. Then Changes sits beside Artifacts and Tasks (the branch button in a
  chat's header, Changes in a phone's bottom bar), and a task's menu has Changes.
- Pick a task (what it changed against its base, committed or not) or a space's folder (what isn't committed). Tap a
  file for its lines. A Ready card's changed files open here too. Read only: nothing is staged, committed or edited.
- git runs on the task's or space's machine through herdr-core (`service/worktree.ts`, `GET /api/worktree`).

## Screens

- Each space has one browser with one profile, so its agents share the sign-ins. Each chat and each task has its own
  page in it: `shepherdr-browser <agent-browser command>`.
- Each agent has a desktop too: `shepherdr-desktop <agent-desktop command>`. On Linux it is the agent's own virtual
  display (Xvnc, or Xvfb with x11vnc). A Mac has one real screen, shared by its agents one at a time.
- You watch a screen live and Take over; the agent's commands are refused until you Hand back. An agent asks for a
  step only a person can do with `shepherdr-browser hands "<what>"`.
- For now, live views and actions work only for agents on the machine that serves Shepherdr.
- The streams listen on the machine itself only (127.0.0.1) and reach the page through the Shepherdr service.

## The places

`Registry` in [`web/src/kernel.ts`](../web/src/kernel.ts) names every place a plugin can fill. The shell
(`web/src/App.tsx`) only lays them out.

| Place | What goes there |
|---|---|
| `views` | The parts of a thread: `messages`, `box`, `taskHead`, `taskTop`, `scheduled`, `tile`, `search` |
| `header`, `taskHeader` | Buttons in a chat's or a task's header (Artifacts, then Tasks last where its pane's Close lands; Terminal and Screen are menu rows) |
| `panes` | What the right-hand pane can show |
| `bar` | The phone's bottom bar |
| `spaceMenu`, `taskMenu`, `messageMenu` | Rows of a space's, a task's and a message's menu |
| `messageParts`, `messageEdge` | Drawn under a message, and the reaction chips on its bubble's lower edge |
| `messageQuick` | First in the quick bar a tap or a mouse over a message shows (add a reaction) |
| `chatCards`, `chatTail`, `chatBody` | Cards put in a chat from a task's status, what follows the messages, what takes the chat's place |
| `aboveBox`, `boxButtons`, `drawer` | Above the message box, inside its bar, and under the column |
| `sideHead`, `middle`, `overlays`, `topBars` | The list's top row, the whole middle column, whole-screen layers, thin lines at the top |
| `settings` | Sections of the settings window, for everything, a space, or both |
| `commands` | What the palette lists and the shortcuts run: each with its default keys ([shortcuts.md](shortcuts.md)) |
| `keys` | Raw key handlers that run before the commands' shortcuts |

## Add one

1. Make `web/plugins/<name>/client.tsx`. Its default export is `definePlugin({ name, setup(reg) { ... } })`. In
   `setup`, push into the places it fills. Give each entry an `order`.
2. Add `<name>` to `web/plugins.json`.
3. Run `bun web/build-plugins.ts`. It writes `web/generated/client-plugins.ts`, which the app imports.
4. For a switch, add it to `PLUGINS` in `service/next.ts` without `always`. In the plugin, `has('<name>')` from the
   kernel says whether another plugin is on.

A plugin reads the server's data with `useSnap()` and `useChat(key)`, what is on screen with `useUI()`, and acts
with `act()` or `tryAct()`. What the person sees for a status comes from `web/shared/view.ts`, by plain rules.
