# Shared browser

- Every task has a shared browser, the Browser item of its side panel (a full-screen sheet on a phone). A space has one
  too, in its own side panel beside its coordinator chat: Browser and Files tabs on a desktop, rows of that chat's ⋯ menu
  on a phone or tablet. Its session is named for the space (`space_<machine>~<space>`, in the `shepherdr` namespace, with
  a profile in `~/.shepherdr/browser/<session>`), never a task's, and it runs on the machine that runs the space: a space
  on another machine asks that machine over the peer link. It opens the same Servers list, whose ports are that
  machine's, and it closes on the same idle rule; there is no agent to take it over from or hand it back to, so the bar
  says Nobody is driving. Two browsers open at once (a task's and a space's) keep separate sessions and profiles.
- Files there is read only and rooted at the space's folder (its repo, or the home folder for a home space, walked
  without git: no `.git`, no `node_modules`): the same
  tree and the same rendering as a task's Files (Markdown as prose, HTML sealed in a frame, code as code), no diff, no
  writes, no uploads. It refuses anything outside that folder, exactly as a task's worktree does: git must list the file
  there and its real path must lie inside the folder, so `..`, an absolute path or a symlink leading out is refused.
  A space on another machine reads it over the peer link too, never by reading that machine's disk here.
- Every task's Browser item, below, is unchanged: its agent drives it with Shepherdr's `bin/agent-browser`, to check its app or sign in to a site, and you watch it live. Take
  over at any time (your mouse, keys, touches and the address bar go in; the agent is told to hold off) and hand it
  back. Fit sizes the page to the panel; Desktop goes back to 1280×720. Mark up: tap elements, write a note
  on each, and send them together into the task's chat; numbered pins mark them on the page, and the agent gets each
  element's selector, text, React components, box, key styles and a cropped shot. It runs on the task's machine: one
  [agent-browser](https://github.com/vercel-labs/agent-browser) session per task (named after it, in the `shepherdr`
  namespace, with a profile in `~/.shepherdr/browser/<task>` that keeps its sign-ins), started when either side first
  uses it. agent-browser streams it on 127.0.0.1 only; the server relays that stream to the app, so the browser is as
  private as the app itself. A task that is Ready keeps it, to review in; stopping or archiving the task closes it
  (until you write to the task again), and merging, closing or deleting it also forgets its sign-ins. One left with no
  agent command and no one watching it in the panel closes too, sign-ins kept: Settings → Browser → Close idle browser
  after (`browser.idleClose`: 10 min, or off; per machine or space). The agent's next command or opening the panel
  starts it again. Its pages see `prefers-reduced-motion: reduce` (Chrome draws them in software, so an animation
  costs a core); an agent whose page must move turns that off with `set media no-preference`. **Servers** (the server
  icon beside the address) lists what that machine listens on: this user's loopback ports, each with its process and,
  when it can be read, its directory — the task's own worktree marked *This task* (a space's own folder, *This space*). A press takes over if the agent has
  the browser and opens `http://127.0.0.1:<port>` (`[::1]` when that is where it listens); Refresh reads the machine again. Nothing is kept between reads, no
  address other than loopback is shown (the server reads `/proc/net/tcp{,6}` and the pids' directories, never their
  command lines), and nothing on the machine is changed. agent-browser is
  pinned in package.json (`bin/agent-browser` runs that version, for agents too: they are told its full path, since a
  shell's start-up files can put another version first on the PATH, and two versions on one session keep restarting
  its daemon); it needs Chrome on the main machine once (`bin/agent-browser install`); other machines get it with
  their helper. Without it the item is greyed, with a
  hint. A browser that won't start says why over the panel, with Try again.
