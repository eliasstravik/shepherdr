// The view model every source (live herdr, demo) fills and the screen draws.
// Plain JSON both ways: the server sends a Snapshot and chat contents; the client sends Actions.
import type { BrowserNote } from './browser.ts'
import type { ChatPatch, SnapPatch } from './patch.ts'

/** Status marks: red needs you, green ready, green turning ring merging, amber working, grey ring idle or to do, grey
 * clock queued, grey check done, dashed ring unreachable. */
export type Status = 'need' | 'ready' | 'merging' | 'work' | 'idle' | 'queued' | 'scheduled' | 'todo' | 'done' | 'off'
/** A chat's final segment is its role; the task ID may itself contain a machine qualifier. */
export function taskChatId(chat: string) { const at = chat.lastIndexOf('/'); return at < 0 ? undefined : chat.slice(0, at) }

/** the longest name a space can be given, as Slack's channels */
export const NAME_MAX = 80

/** a machine's emoji as given: one emoji, its skin tone and joins kept; '' none; null anything else */
export function asEmoji(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const e = v.trim()
  if (!e) return ''
  const one = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(e)].length === 1
  return one && e.length <= 16 && /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(e) ? e : null
}

/** a space's name as Slack's channel rules have it: lowercase letters, numbers, hyphens and underscores, no spaces.
 *  What was typed, turned into one ("My Project" → "my-project"); '' when nothing of it is left */
export function slugify(name: string) {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, NAME_MAX)
    .replace(/-+$/, '')
}

/** why a space's name can't be (it breaks a rule, or another space on its machine has it), or undefined */
export function nameProblem(name: string, taken: string[] = []): string | undefined {
  if (!name) return 'Give it a name.'
  if (name.length > NAME_MAX) return `At most ${NAME_MAX} characters.`
  if (/[A-Z]/.test(name)) return 'Lowercase only.'
  if (/\s/.test(name)) return 'No spaces: use - or _.'
  if (!/^[a-z0-9_-]+$/.test(name)) return 'Only letters, numbers, - and _.'
  if (taken.includes(name)) return 'Another space on this machine has that name.'
  return undefined
}

/** A space: a folder on a machine with a name and its own coordinator, as herdr's spaces. A machine's home space (its
 *  home folder, ~) is a space like any other: renamed, grouped, archived or removed (New space at ~ brings it back);
 *  while it is there its coordinator also keeps an eye on the machine. On the main machine Everything works there and
 *  stays; with other machines it has a ~ space of its own beside Everything too (3.2.8).
 *  Spaces are the only places with a chat. */
export interface Place {
  /** 3.2: archived: out of the list (the filter shows it again), its schedules stopped, nothing deleted */
  archived?: boolean
  /** 3.2: its chat's own agent needs the person (it asks, waits at a prompt, or stopped): counts for the space */
  needs?: boolean
  id: string
  /** nobody named it: Herdr names it after its folder (its Rename field starts empty, this name its placeholder) */
  unnamed?: boolean
  /** Shepherdr 3: the space's icon, an emoji the person picked (none: #) */
  emoji?: string
  /** Shepherdr 3: the space is a git worktree of another (Remove worktree) */
  worktree?: boolean
  /** its name, Slack-channel style ("my-project"), unique on its machine: the slug its links and commands use */
  name: string
  /** the machine it is on (its key: herdr's label for it) */
  machine: string
  /** the machine's home space */
  home?: boolean
  /** what its Tasks and Artifacts list: 2 its own; 1 its machine's (a home space); 0 every machine's (the main
   *  machine's home space, where there are more machines) */
  level: 0 | 1 | 2
  status: Status
  /** chat key of this space's coordinator */
  chat: string
  /** what its chat's agent runs on (its Assistant's own, else what its first message starts it on), known before its
   *  chat arrives (SHEP-298) */
  agent?: ChatAgent
  /** its machine can't be reached: when it went quiet, as shown ("14:02") */
  unreachableSince?: string
  /** its machine hasn't been reached yet since Shepherdr started (an update): what it showed last, while it connects */
  connecting?: boolean
  /** does its repo have a GitHub remote */
  githubRemote?: boolean
  /** herdr on its machine isn't answering, since then ("14:02"): its agents can't hear anything */
  herdrDown?: string
  /** its folder's git, as the window's sidebar reads it: a repo's own folder (main) or one of its worktrees (linked) */
  git?: 'main' | 'linked'
  /** its repo (the common .git folder): worktree spaces nest under their repo's main space */
  repo?: string
  /** its chat's header under its name, as 3.0's pane header: "Assistant · Claude Code", and the folder it works in */
  header?: string
  /** its folder as it shows: its own machine's home as ~ ("~/dev/shop") */
  where?: string
  /** its folder, the whole path on its machine (SHEP-302) */
  folder?: string
  /** the folder its Assistant works in now, as the window's pane header shows it (`where` until it has one) */
  cwd?: string
  /** where its artifacts are kept (its repo's main folder, else its own) and that folder's name, as the window's
   *  Artifacts header ("~" at home) */
  store?: { folder: string; name: string; key?: string }
  /** when its Assistant last changed state (ms) */
  changedAt?: number
  /** its repo's name and branch (null: detached), as the window's row */
  gitName?: string
  branch?: string | null
}

/** A machine, as a heading over its spaces in the sidebar: no chat, nothing to open. How it is doing shows on it and in
 *  its home space. */
/** a section of the sidebar that only organizes spaces: Pinned (id 'pinned') or one the human made (s:<id>), at the top
 *  (any machine's spaces) or inside a machine (its key: only its spaces) */
export interface Section {
  id: string
  name: string
  emoji?: string
  machine?: string
  /** the spaces in it, in order */
  spaces: string[]
}

export interface Machine {
  /** Core native display name, before a Shepherdr-only rename. */
  ownName?: string
  /** m:<its key>: what its spaces' order and its fold are kept under */
  id: string
  /** its key: herdr's label for it */
  machine: string
  /** the name the human reads */
  name: string
  /** the emoji the human gave it, before its name as a Slack section's (none: a server icon) */
  emoji?: string
  /** off: Shepherdr can't reach it */
  status: 'idle' | 'off'
  unreachableSince?: string
  connecting?: boolean
  /** why it can't be reached when that isn't just the network, in plain words with what to do (SHEP-310: its link
   *  holds another herdr-core's id) */
  linkWhy?: string
  /** how it is doing, sampled every 30 seconds */
  health?: MachineHealth
  /** what is left of the plans its CLIs are signed in to: each machine has its own sign-ins */
  limits?: MachineLimits
  herdrDown?: string
  /** the machine Shepherdr runs on ("This computer"): a monitor in the sidebar, the others a server */
  here?: boolean
  /** its reads as the window keeps them (shared "machines.stats"): its header's meter and red dot and its popup read
   *  them with core/machines.js, as the window's do */
  stats?: MachineStats
}

/** one machine's reads, the window's shape (lib/machines.js): health and limits as machine.py gives them */
export interface MachineStats {
  /** when it was last read (ms) */
  at?: number
  /** why the last read failed: the header's red dot */
  error?: string
  limitsAt?: number
  hold?: Record<string, number | null>
  health?: Record<string, unknown>
  limits?: Record<string, { state: string; at: number; windows?: { name: string; used: number; resets_at?: number; resets?: string }[]; plan?: string; account?: string; why?: string; failed?: string }>
  /** the agent CLIs installed there (one without a usage source says "No usage info.") */
  agents?: { key: string; name: string }[]
}

/** one window of a plan, as its CLI reports it: `used` is a share of it, 0-100 */
export interface LimitWindow {
  /** 5-hour, Weekly, Weekly (all models) */
  name: string
  used: number
  /** when it refills (ms) */
  resetsAt?: number
  /** the CLI's own words, where they name no moment Shepherdr can read */
  resets?: string
}

/** ok: read. no-plan: an API key or the like, with no plan to run out of. unknown: never a guess; why says what happened */
export type CliLimits = { state: 'ok'; windows: LimitWindow[]; plan?: string } | { state: 'signed-out' | 'no-plan' } | { state: 'unknown' | 'no-access'; why: string }

/** at: when this was read (ms). failed: a later read didn't work, so what is here is that old */
export type CliLimitsRead = CliLimits & { at: number; failed?: string }

/** a CLI this machine doesn't have is left out; so are those with no such data (Pi) */
export interface MachineLimits {
  claude?: CliLimitsRead
  codex?: CliLimitsRead
}

/** what Shepherdr measures on a machine, as one level each: a share of what it has (CPU: its 1-minute load over its
 *  cores, so over 100 means more work than cores) */
export type HealthLevel = 'ok' | 'busy' | 'over'

export interface HealthMeter {
  /** CPU, Memory, Disk, GPU */
  name: string
  /** 0-100, or above for a CPU loaded past its cores */
  pct: number
  /** the numbers behind it, in a few words ("load 13.2 on 16 cores", "10 of 31 GB", "home 22% · /tmp 22%") */
  detail: string
  /** ok; busy: new tasks wait (start limit); over: past the alert limit, and the coordinator was told */
  level: HealthLevel
}

export interface MachineHealth {
  /** Underlying process service; legacy omits this. */
  engine?: 'core'
  /** CPU, Memory, Disk, and GPU where the machine has one */
  meters: HealthMeter[]
  /** herdr answers */
  herdr: boolean
  /** tasks at work now, and how many may be (none: no limit by number) */
  working: number
  max?: number
  /** tasks Shepherdr holds until there is room, and why the first one waits */
  held: number
  heldWhy?: string
  /** when it was sampled ("08:41") */
  at: string
}

/** The most characters a task's title may have: with its id it fits one line of the tasks list on a 390 px phone. */
export const TITLE_MAX = 32

/** The most characters an agent's status line may have: one line of a task row on a 375 px phone. */
export const STATUS_MAX = 40

/** The most characters a task's summary may have: what changed for the human, in two or three lines of its card on a
    phone. More detail goes in its agent's chat or its proof, the facts (PR, commit, checks…) in the record, not on the card. */
export const SUMMARY_MAX = 160

/** a summary and its facts line apart: older summaries carried it at their end ("… Facts: PR #3 · commit 1a2b3c4") */
export function splitFacts(said: string, facts?: string): { said: string; facts?: string } {
  const at = said.search(/(^|\s)Facts:\s/)
  if (at < 0) return { said: said.trim(), facts: facts?.trim() || undefined }
  const tail = said.slice(at).replace(/^\s*Facts:\s*/, '').trim()
  return { said: said.slice(0, at).trim(), facts: facts?.trim() || tail || undefined }
}

/** What a task's agent last reported of its job (shepherdr status): a status line, how far through it is, the minutes left. */
export interface Report {
  /** at most STATUS_MAX characters: what it is doing right now */
  msg: string
  /** 0-100: how far through the whole task it is; none when its agent gave no % */
  progress?: number
  /** minutes left, counted down while it works; 0 for under a minute; none when it gave none */
  eta?: number
  /** the agent waits on you or is blocked: the report stays as it was */
  paused?: boolean
}

/** need: its agent asks or waits for you; ready: finished, waits for you to merge it; merging: finished and on its way
 * into main, nothing for you to do (GitHub's checks run, it is rebased or merged); work: its agent is at it; queued:
 * it waits for other tasks to be done, then Shepherdr tells its agent to go; todo: its agent waits for a go, or is
 * starting and not yet at work on its brief; done: merged */
export type TaskStatus = 'need' | 'ready' | 'merging' | 'work' | 'queued' | 'scheduled' | 'todo' | 'done'

/** the Tasks panel's Status groups, in its order (who has to act first; Done last): the web app's groups and the glance
 *  feed's (service/glance.ts) both come from here, so phone, watch and app list them alike */
export const GROUPS: [TaskStatus, string][] = [
  ['need', 'Needs you'],
  ['ready', 'Ready'],
  ['merging', 'Merging'],
  ['work', 'Working'],
  ['queued', 'Queued'],
  ['scheduled', 'Scheduled'],
  ['todo', 'To do'],
  ['done', 'Done'],
]

/** A task's one agent: tapping the task opens its chat. */
export interface TaskAgent {
  /** chat key */
  chat: string
  /** What the worker runs on, available before its chat is opened. */
  settings?: ChatAgent
  role: string
  cli: string
  /** Task status, or off when core cannot confirm the agent's machine; workflow remains separate. */
  status: Status
  /** its process is up: a To do task may still have an agent to stop */
  running?: boolean
  age: string
  note: string
}

export interface Task {
  /** 3.2, facts the status is worked out from (web/shared/view.ts), never guessed from a screen: */
  /** the agent stopped: by the person (Stop), by an error or a crash, or at its plan's limit; why, in its own words */
  stopped?: { by: 'you' | 'error' | 'limit'; why?: string }
  /** what kind of block the agent reports (OSC 7501): none when it gives no kind */
  blocked?: 'permission' | 'question' | 'auth' | 'prompt'
  /** it waits for a Mac's one desktop, which another agent is using */
  waitsDesktop?: boolean
  /** Questions the person can answer while the agent keeps working. */
  queuedQuestions?: number
  /** done: its work was merged into the base branch */
  merged?: boolean
  /** done: a schedule's run that had nothing to do, or that only had something to say (posted in its space's chat) */
  quiet?: 'nothing' | 'told'
  /** done: a few words after "Done and merged" ("1 link fixed") */
  doneNote?: string
  /** the schedule whose run it is */
  schedule?: string
  /** since when it has needed the person (ms) */
  needsAt?: number
  /** done: when it was handed in for review (its card's place in a chat, now one quiet line) */
  needsAtWas?: number
  /** the last merge failed: why, in one line */
  mergeFailed?: string
  /** it is in a git repository, on its own branch or worktree ("branch"), or changed the folder itself ("folder") */
  repo?: 'branch' | 'folder'
  /** the task it waits for, by title */
  afterTitle?: string
  /** how many more tasks it waits for besides afterTitle's */
  afterMore?: number
  /** short name, as people say it: GTM-15 */
  id: string
  name: string
  /** the folder whose tasks it is (shepherdr-task's --folder), on its machine: an @-mention names it (core/mentions.js) */
  taskFolder?: string
  status: TaskStatus
  /** project place id */
  place: string
  /** second line in lists */
  sub?: string
  /** Working: the minutes left under its row's dot, in the window's words ("6m", "<1m", "2h"), once its agent gave them;
   *  Scheduled: the time until it starts ("6h", "2d") */
  left?: string
  /** Scheduled (SHEP-38, shepherdr-task --at/--in): when it starts by itself (ms) */
  startsAt?: number
  /** Ready, its accept under way from the window's Accept card: its row and header say "Accepting…" */
  accepting?: boolean
  /** still Working, its turn over: what Shepherdr itself knows it waits for */
  waitsFor?: 'review'
  age: string
  /** when its first agent started (ms): a task that ran never says it hasn't started */
  started?: number
  /** what its agent said when it was ready (shepherdr-task ready --summary, --details) */
  summary?: string
  details?: string
  /** when a Done task finished (ms): the Done group shows newest first */
  doneAt?: number
  /** its latest news (ms): started, ready or done, as Jump orders tasks */
  at?: number
  branch?: string
  /** destination captured when this task was added */
  base?: string
  /** the agent's plan, when it posted one */
  plan?: string[]
  /** none until the task's agent starts */
  agent?: TaskAgent
  /** Its saved launch choices, including any overrides on the task. */
  plannedAgent?: AgentPick
  /** the ids of the artifacts its agent and its helpers made or updated (SHEP-60): its proof first, then newest first */
  artifacts?: string[]
  /** its proof artifact's id (shepherdr-task ready --proof) */
  proof?: string
  /** its last recorded review round: passed (or the agent's own round on its final commit), or changes asked; none: no
   *  round (Review off) */
  review?: 'passed' | 'changes'
  reviewerNotice?: string
  /** its worker's own helper agents (SHEP-54: a reviewer it started), newest last */
  subagents?: { chat: string; title: string; status: 'working' | 'needs' | 'done'; at: number; ended?: number }[]
  desc?: string
  said?: string
  /** its facts line when done: PR, commit, checks, review, what is not proven */
  facts?: string
  state: string
  on: string
  created: string
  /** its agent's job, while it works or pauses; none once it is done */
  report?: Report
  /** its pull request on GitHub, once one is open; its checks in one word (SHEP-348: the mark on its row), closed on
   *  GitHub without merging */
  pr?: { number: number; url: string; checks?: 'running' | 'failed' | 'passed'; closed?: boolean }
  /** SHEP-348: it works in its own git worktree (a folder of its own), not in its list's folder */
  worktree?: boolean
  /** queued: the tasks it still waits for ("SHE-12", "vm-str:SHE-12" on another machine) */
  after?: string[]
  /** how it ended, for a task queued after it: done (merged, or closed with nothing to merge), stopped, failed */
  outcome?: 'done' | 'stopped' | 'failed'
  /** when it was archived (ms): out of every list and count, only search and its place's Archived view show it */
  archived?: number
  /** when it was pinned (ms): it shows in the Pinned group at the top of its lists */
  pinned?: number
  /** the shared browser (the browser plugin), for a task not merged: whether it works on its machine, and if not why */
  browser?: { ready: boolean; hint?: string }
  /** what its row says it is in (3.0's Tasks): the space working in its list's folder, else the list's name */
  listName?: string
  /** SHEP-325: where it works, on its machine (`on`): its list's name (the repo's or folder's, ~ for the home folder),
   *  its folder (`short`: as it shows, its machine's home as ~), and whether that folder is a git repo */
  work?: { name: string; folder: string; short?: string; repo: boolean }
  /** SHEP-325: the space whose Assistant asked for it (still there); its news and cards go to that chat */
  asked?: string
  /** SHEP-325: the other spaces whose Tasks hold it besides `place`: those working in its folder on its machine */
  also?: string[]
}

/** An automation as a project's Tasks lists it: its name, when it runs, the task it adds */
export interface Automation {
  /** 3.2: its id within its space's list, and the space it runs in */
  id?: string
  place?: string
  /** when it last ran, and how that run ended, in a few words ("today 9:00 · nothing to do") */
  last?: string
  /** when it runs next, in a few words ("in 12 min") */
  nextWords?: string
  /** it runs once and then leaves the list */
  once?: boolean
  /** the agent its tasks run on, when not the space's own */
  agent?: AgentPick
  name: string
  /** its trigger in words: "Monday to Friday at 9:00 (Stockholm)", "When a task is merged" */
  when: string
  /** the title of the task it adds */
  what: string
  /** the brief of the task it adds */
  brief?: string
  /** off: paused */
  on: boolean
  /** its trigger as kept, for agents: its time rule (an RRULE, or "once …") and its event rules ("ready, merged") */
  time?: string
  events?: string
  /** its next runs by its time rule, in words ("Tomorrow 9:00"); none while paused or without one */
  next: string[]
  /** its latest runs, newest first: when (ms), and the task it added or why it couldn't */
  runs?: { at: number; task?: string; error?: string }[]
  /** why it didn't run as planned (its last error's message), and which way: it didn't run, didn't start its task, or
   *  the folder it watches on another machine (--from) hasn't answered for a while ("Can't reach vm-b since 23:03") */
  error?: string
  failed?: 'fire' | 'start' | 'from'
  /** when it runs next (ms): none while paused or failed */
  nextAt?: number
  /** the task it added last (its id): a tap on its row opens it */
  task?: string
  /** where it is, as its row says it: the space in its folder, else its list's name; and its machine (none: this computer) */
  listName?: string
  machine?: string | null
  /** set off by another folder's task events (--from): that folder's machine (none: this computer), its space's name
   *  there (else the folder's last part), and the events ("merged", "ready"…) */
  from?: { machine: string | null; place: string; events: string[] }
}

/** A question card: built-in choice cards, a CLI's own menus, plans. */
export interface Choice {
  label: string
  /** its words on a notification's or a watch's button, when label is too long for one ("Trust and start") */
  short?: string
  description?: string
  /** the agent marked it (Recommended) */
  recommended?: boolean
  /** what the agent drew to compare the options (a mockup, code), shown as its prompt shows it (SHEP-139) */
  preview?: string
}

/** An agent needs signing in: the person runs `how` in its own terminal (Shepherdr never signs in for them). */
export interface SignIn {
  cli: string
  connector?: string
  how: string
  terminal?: string
}

export interface Question {
  /** Answer from its card while the rest of the chat carries on. */
  queued?: boolean
  /** 3.2: a permission request: the command (or what it wants to do) in the agent's own words; choice 0 allows once */
  command?: string
  id: string
  title: string
  kind: 'Form' | 'Question' | 'Plan'
  steps?: string[]
  /** several questions on one card (3.0's): a step for each, then one to check the answers and Submit */
  parts?: { title: string; header?: string; multi?: boolean; choices: Choice[] }[]
  /** a plan in the CLI's own words, in Markdown */
  plan?: string
  /** CLI prompt context, read from its visible screen. */
  screen?: string
  login?: SignIn
  terminal?: boolean
  /** The helper's terminal when its menu is shown in another agent's chat. */
  terminalChat?: string
  /** A CLI's own menu, answered in the terminal. */
  press?: boolean
  /** #1441: a CLI's folder-trust screen, as its own card: choice 0 trusts the folder and starts, 1 says no. cli: who
   *  asks; folder: the folder it names; waits and allows: its two plain lines */
  trust?: { cli: string; folder?: string; waits: string; allows: string }
  /** a task worker's ask in its Assistant's chat (3.0's): headed by its task, "Open chat" goes to its own chat */
  by?: { ref: string; title?: string; chat: string }
  /** A terminal checkbox prompt can be declined without enabling any of its choices. */
  reject?: string
  choices: Choice[]
  multi?: boolean
  /** an "Other" answer with free text */
  other?: boolean
  /** which choice needs a note to be sent (a plan sent back) */
  noteRequiredFor?: number
  /** which choice allows this for good, as the CLI offered it: never on an alert's button, where its words don't fit */
  always?: number
  /** no note box at all */
  noNote?: boolean
  to: string
  /** index of the choice sent, once answered; -1 answered without a pick */
  sent?: number
  /** Closed without a human answer (expired/interrupted/replaced); never present this as a sent answer. */
  closed?: string
  /** answered without a pick: the words it was answered with (an Other answer, or the message that answered it) */
  said?: string
  /** answered without a pick, and not on the card: by a message in the chat, or in the CLI's own terminal */
  via?: 'chat' | 'terminal' | 'voice'
  /** who asks, when it is not the agent's own message ("Claude Code asks") */
  asks?: string
  /** answered on its other copy (a task's question and its copy in its space's chat): where, and a link to that chat */
  elsewhere?: { label: string; chat: string; name: string }
  /** a merge card: what the human approves, from Git, GitHub and the task's artifacts, never the agent's own words */
  evidence?: MergeEvidence
}

/** what a merge card shows of the exact commit it approves */
export interface MergeEvidence {
  /** the commit, shortened */
  commit: string
  /** what the agent said changed */
  summary?: string
  /** none when Git could not say */
  diff?: { files: number; added: number; removed: number; list: { path: string; added: number; removed: number }[] }
  /** GitHub's checks on this commit, in words; failed and running say so, so a green one is never assumed */
  checks: { state: 'passed' | 'failed' | 'running' | 'none' | 'unknown'; text: string }
  /** the task's proof artifact */
  proof?: { id: string; title: string }
}

/** an artifact: what an agent shows beyond words, kept in its place and updated as new versions */
export interface Artifact {
  /** 3.2: made as a task's proof: it stays on its task's card and thread until kept (not in Artifacts) */
  proof?: boolean
  /** 3.2: pinned to the top of Artifacts */
  pinned?: boolean
  id: string
  title: string
  /** Shepherdr 3.1: recipe (recipe.json, drawn here as HTML) or gpui (a custom panel only the Herdr window runs: the
   *  web shows its picture); none: 2.1's HTML page. Its latest version's; each version says its own. */
  kind?: 'recipe' | 'gpui'
  /** the place it lives in */
  place: string
  /** its latest version, and when that came (ms) */
  v: number
  at: number
  /** when that came, short ("2m"), and who made it ("SHE-56 agent") */
  when: string
  by: string
  /** who its Send, notes and messages go to: the agent that made the latest version, or the place's coordinator once
   *  that agent's task is over */
  keeper: string
  /** the folder it is kept for, and that folder's name ("~" at home): the list's All shows it */
  folder?: string
  folderName?: string
  /** "<machine>|<folder>": the store it is in, as a space's store.key names it */
  store?: string
  /** the machine it is kept on, when another (its files come from there) */
  machine?: string
  /** the task whose agent made it (SHEP-7) */
  task?: string
  /** the check's picture of it, for the list */
  thumb?: boolean
  /** the chats its kept versions came from (a chat's ⋯ → Artifacts) */
  chats?: string[]
  /** newest first */
  versions: ArtifactVersion[]
}

export interface ArtifactVersion {
  n: number
  /** when it came (ms) */
  at?: number
  when: string
  by: string
  note?: string
  /** the version whose HTML it shows: one that only brought new data shows the HTML before it */
  html: number
  /** what it brought, when not a new page: only data, or only a title */
  what?: 'data' | 'title'
  /** this version's kind, when it differs over its versions (a converted one: gpui before, recipe after) */
  kind?: 'recipe' | 'gpui'
  /** a gpui version: when the window last took its picture (ms; the web shows it in its place) */
  picture?: number
}

/** an artifact as posted in a chat: the version it came with. A message of its own (words posted with it come just
 *  before it), so it takes reactions and replies like any message */
export interface ArtifactPost {
  id: string
  v: number
}

/** how a reaction or a reply names an artifact: its title and the version posted ("Weekly board · v2") */
export const artifactQuote = (title: string, v: number) => `${title} · v${v}`

/** an artifact posted with words becomes a message of its own right after them, as a file does; a question that came
 *  with it goes after it, the last thing the chat waits on */
export const apart = (msgs: Message[]): Message[] =>
  msgs.flatMap((m) => {
    if (!m.artifact || !(m.text || m.question || m.file)) return [m]
    const { artifact, question, ...words } = m
    const card = { id: `${m.id}:art`, who: m.who, at: m.at, artifact }
    if (!question) return [words, card]
    return words.text || words.file ? [words, card, { id: `${m.id}:q`, who: m.who, at: m.at, question }] : [{ ...card, id: m.id }, { id: `${m.id}:q`, who: m.who, at: m.at, question }]
  })

export interface Reaction {
  emoji: string
  by: 'me' | 'them' | 'both'
  /** sent while the agent shows a menu or is starting: waits like a typed message */
  pending?: boolean
}

export interface Message {
  id: string
  who: 'you' | 'agent'
  /** a `!` command you ran in the agent's own shell (its text is the command, with its `!`): running until what it
   *  printed comes back, then done or failed; out: what it printed (its end, when long) */
  command?: { state: 'running' | 'done' | 'failed'; out?: string }
  /** This answer was given through the voice call. */
  byVoice?: boolean
  /** the agent's first suggested reply (an older page's single suggestion; suggests holds them all) */
  suggest?: string
  /** the agent's suggested replies (its reply's last lines, best first, at most 5): bubbles above the box (SHEP-186) */
  suggests?: string[]
  /** a live row: when it last changed; at keeps its place in the chat */
  updated?: number
  /** plain text (yours) or markdown (the agent's) */
  text?: string
  /** "Answered “Rerun CI on main?”" */
  answered?: string
  /** answered on the question's copy in a space's chat: a link there */
  elsewhere?: Question['elsewhere']
  artifact?: ArtifactPost
  /** a call to an MCP tool that has a view (MCP Apps): the view, drawn in the chat (the mcp-apps plugin) */
  app?: { id: string; server: string; tool: string; machine?: string }
  question?: Question
  reactions?: Reaction[]
  /** really held: the agent shows a menu or permission prompt, is still starting, or is out of reach (a busy one takes
   *  it at once, so an ordinary message never has this) */
  waiting?: boolean
  /** why it waits: a menu is up (typed text could pick an option), the agent is starting, a CLI command waits for the
   *  turn to end, it is in the CLI's own queue until its next step, or nothing here: its machine is out of reach */
  waitsFor?: 'menu' | 'start' | 'turn' | 'queue'
  /** an attached file: each one is a message of its own, right after the text it came with; an agent's picture or
   *  video named in its words (core/chat-view.js mediaIn) comes the same way, with its Markdown words as alt */
  file?: { name: string; path: string; alt?: string }
  /** the id the screen gave what you sent: it showed it at once, and this message takes its place */
  cid?: string
  /** what it answers: a short quote of that message, and its id while the chat still has it (a tap jumps to it) */
  reply?: ReplyQuote
  /** a thin "New session" divider before this message */
  newSession?: boolean
  /** Shepherdr's update card about a task, drawn as the card; its text ("SHE-4 is done: …") is what a reaction or a
   *  reply quotes */
  card?: UpdateCard
  /** a turn's tool steps, as a few rows in plain words, just before its last reply */
  activity?: TurnActivity
  /** a secret the agent asked for (shepherdr secret ask): a masked box to give it in */
  secret?: SecretAsk
  /** 3.0's quiet row for a message the person didn't type: a launch brief ("New session", "Task brief") or one
   *  another agent sent ("Message from Reviewer"); its words (text) open under it. bare: no preview (a fresh start);
   *  from: who sent it ("Reviewer", "Assistant on m3"), only on a message from another agent, drawn as a message;
   *  to: whom, on a message this chat's own agent sent another (from is then itself: "Assistant" → "SHEP-4") */
  brief?: { label: string; bare?: boolean; from?: string; to?: string }
  /** a message between agents (SHEP-368), as one quiet row that opens to its words (text): to whom this chat's agent
   *  sent it (dir "to": "Message to #root on vm-demo", "Message to Fix login") or who sent it here (dir "from").
   *  how: what sent it (hc, assistant, reply, fix); state: whether it got there, once its sender's command said
   *  (delivered; waiting: held for later, as the person is writing to it or its agent stopped; failed: not delivered,
   *  why in words); files: the names of the files it came with */
  relay?: Relay
  /** a task's brief, the first message of its chat (SHEP-330): what its agent was given, from the moment the task exists */
  taskBrief?: TaskBrief
  /** 3.0's task news line in an Assistant's chat (core/chat-view.js newsWords): its mark, what happened, the rest;
   *  live: still needs you (red); accept: the newest ready line of a task still Ready */
  news?: { task: string; ref: string; event?: string; mark: 'started' | 'needs' | 'ready' | 'done' | 'other'; what: string; text: string; live?: boolean; accept?: boolean }
  /** the agent's own question as the log has it (3.0's "Asked you" box): open, answered, or closed without one */
  asked?: 'open' | 'answered' | 'dismissed'
  /** a short recap of what happened while you were away (the CLI's own, or its answer to the Recap ask), or a
   *  heads-up note its CLI wrote: a quiet block of its own, never a bubble */
  recap?: 'recap' | 'heads'
  /** an error the CLI wrote: red words, no bubble */
  error?: boolean
  /** images sent with it that the chat can't show, as 3.0's paperclip line ("1 image") */
  images?: number
  /** a publish the artifacts' registry doesn't list yet ("Publishing an artifact…") */
  publishing?: boolean
  /** 3.0's quiet line for an ask or start screen that closed: what it asked and how it went ("Run: npm test · Allowed
   *  in the chat") */
  ended?: string
  /** the tasks your message mentions (#HAT-1), as 3.0's chips under it: a press opens the task */
  mentions?: { task: string; ref: string; title: string }[]
  at?: number
}

/** a message between agents, drawn as one quiet row (Message.relay) */
export interface Relay {
  dir: 'to' | 'from'
  name: string
  how?: 'hc' | 'assistant' | 'reply' | 'fix'
  state?: 'delivered' | 'waiting' | 'failed'
  why?: string
  files?: string[]
}

/** a secret an agent asked for by name: the human types or pastes it in a masked box, for one of the levels offered;
 *  only its name ever shows, never its value */
export interface SecretAsk {
  id: string
  name: string
  /** a task worker's, in its Assistant's chat: its task */
  by?: { ref: string; title?: string; chat: string }
  /** why the agent needs it, in its words */
  why?: string
  /** where it may be kept, the agent's space first: a level's id (p:<machine>:<space>, m:<machine>, all) and its name */
  levels: { id: string; label: string }[]
  /** saved: where, by its level's name */
  saved?: string
}

/** what kind of step a tool call is, for its icon and its row */
export type StepKind = 'run' | 'read' | 'edit' | 'search' | 'web' | 'agent' | 'other'

/** What a tool call did, in plain words, from its tool and input (the agent's own short description where it gave one) */
export interface StepWords {
  /** once over: "Checked the task list", "Read app.ts", "Searched the code for “review”" */
  title: string
  /** while it runs: "Checking the task list" */
  doing: string
  /** until it runs: "Wants to check the task list". A step logged before this came has none, and says what it is doing */
  wants?: string
  /** what it is on, to group by: a file's name (read, edit), a search's words; may be empty */
  target: string
  /** the raw thing, one tap deeper: the command, a file's path, the pattern, the address */
  detail?: string
  /** an edit's lines added and removed */
  added?: number
  removed?: number
  /** a test run: its outcome ("41 passed") reads from its output once over */
  test?: boolean
}

/** One tool call of an agent's turn: what it did, on what */
export interface Step extends StepWords {
  id: string
  kind: StepKind
  /** the tool's own name: Bash, Read, exec_command */
  tool: string
  at: number
  /** when it ended; none while it runs */
  end?: number
  failed?: boolean
  /** it has not run: it waits for your yes, or was refused. Its words already say so */
  unrun?: boolean
  /** a test run's outcome: "41 passed", "2 failed, 39 passed" */
  result?: string
  /** it started this background job (Job.id) */
  job?: string
  /** its raw output can be read (activityOf, what: 'output') */
  output?: boolean
  /** 3.0's open tools row: the first lines it printed (core/chat-reader.js results) */
  out?: string
}

/** A turn's steps grouped into rows that read at a glance: "Edited 2 files: app.ts, panel.tsx", "Ran tests: 41 passed" */
export interface StepRow {
  /** the same row whether it came with the turn or from its steps */
  key: string
  kind: StepKind
  text: string
  added?: number
  removed?: number
  /** how many of its steps failed */
  failed?: number
  /** its steps (Step.id), in order */
  steps: string[]
}

/** A turn's steps as the chat shows them: a few rows at a glance; all its steps come when it opens (activityOf, what:
 *  'turn') */
export interface TurnActivity {
  /** the turn's id, to ask for its steps */
  id: string
  at: number
  /** when it ended; none while it runs */
  end?: number
  /** the rows that say most, at most three, in the order they happened */
  rows: StepRow[]
  /** how many rows more it has */
  more?: number
  /** how many steps */
  steps: number
  /** the step it is on now (a live turn only) */
  now?: Step
  /** how many failed */
  failed?: number
  /** 3.0's tools row, closed: "Read 3 files, ran 2 commands" (core/chat-log.js summary) */
  summary?: string
}

/** Work an agent started in the background that still runs */
export interface Job {
  id: string
  /** child: its own helper agent in herdr (SHEP-54: a reviewer it started), a chat of its own */
  kind: 'agent' | 'shell' | 'monitor' | 'headless' | 'child'
  /** what it is: a subagent's description, a shell's command, a headless CLI's words */
  title: string
  at: number
  /** what it does now: its latest step, or its output's last line */
  now?: string
  /** its own steps (a subagent, a headless agent) or its output (a shell) can be read (activityOf, what: 'job') */
  more?: 'steps' | 'output'
  /** a shell's or watcher's command line */
  command?: string
  /** it can be stopped from here (action stop-job) */
  stop?: boolean
  /** a child: its chat's key (t:<address>), working / needs / done, its role and CLI, when it ended */
  chat?: string
  status?: 'working' | 'needs' | 'done'
  role?: string
  cli?: string
  ended?: number
}

/** what the screen asks of a chat's activity: a turn's steps, a step's raw output, a background job's steps or output */
export interface ActivityAsk {
  chat: string
  what: 'turn' | 'output' | 'job'
  id: string
}

export type ActivityAnswer = { steps: Step[]; more?: number; catchingUp?: boolean; warning?: string } | { output: string; cut?: boolean } | { error: string }

/** A reply's quote of the message it answers */
export interface ReplyQuote {
  /** none when that message is no longer in the chat (only the quote is known) */
  id?: string
  who?: 'you' | 'agent'
  /** the start of its words, a file's name, or an artifact's title and version */
  text: string
  file?: boolean
  artifact?: boolean
  /** a reply to a task (its row's Reply in chat, or a slide on it): the task's id; text is its title */
  task?: string
}

/** One small update card Shepherdr posts in a project's coordinator chat. */
export interface UpdateCard {
  id: string
  /** the task it is about */
  task?: string
  /** the task's state when last updated */
  status?: TaskStatus
  /** a few words on one line ("Started"), or a task's state and its summary ("Ready: Dark mode works"); a task has one
      such row in a chat, updated where it stands */
  text: string
  /** the task's pull request, linked from the card */
  pr?: { number: number; url: string }
  /** a machine health card: what crossed its limit (or came back under it); text says it in words */
  health?: { level: HealthLevel; machine: string }
  /** the project's base branch went red on GitHub ("main"); text says which checks failed */
  red?: string
  /** its agent started again (text: "Restarted on Codex (GPT-6-Sol, high)") */
  restart?: boolean
  /** a task that needs you: a record of what it asks. It is answered in Needs you or its own chat, never here */
  ask?: CardAsk
}

/** what a needs-you card asks, from its task's chat: its question cards, or the agent's plain question */
export interface CardAsk {
  /** the task's chat, where the answer goes */
  chat: string
  /** its question cards, as asked; on screen each as it stands in the task's chat */
  questions?: Question[]
  /** a plain question with no choices: the agent's words, answered with a reply */
  reply?: { id: string; text: string }
  /** once answered: where (older cards: 'space', answered on the card) and the words, if known */
  answered?: { where: 'space' | 'task' | 'terminal'; text?: string }
  /** on screen: it still waits, so the card leads to Needs you */
  open?: boolean
}

/** One thing waiting on the human, from any agent on any machine: its own card, never a forwarded copy. */
export interface Need {
  /** the request's id in its chat; 'attention' when the agent waits with no card */
  id: string
  /** the agent's chat, where the answer goes */
  chat: string
  place: string
  /** the task it belongs to; none for a coordinator */
  task?: string
  /** when it began to wait (ms) */
  at: number
  question?: Question
  secret?: SecretAsk
  /** An inferred task wait the space's Assistant handles first. It stays visible in the app. */
  assistantFirst?: true
  /** A step the person needs to take in the agent's browser or desktop. */
  hands?: true
  /** no card: what the agent last said, or why it waits, answered with a reply */
  text?: string
  /** no card: the message that text is, for the reply to quote */
  reply?: string
}

/** Done tasks newest first, at the end; the rest keep their order (a stable sort) */
/** a machine's name as the human reads it ("Mac mini"), from its key, a place's machine ("Mac") */
export const machineName = (machines: Machine[] | undefined, machine?: string) => machines?.find((m) => m.machine === machine)?.name ?? machine ?? ''

export const doneNewestFirst = <T extends Pick<Task, 'status' | 'doneAt'>>(ts: T[]): T[] =>
  [...ts.filter((t) => t.status !== 'done'), ...ts.filter((t) => t.status === 'done').sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0))]

/** a typed /model: the words after it ('' for none); anything else: nothing. A CLI saves its own /model as the device's
 *  default for every later agent, so it never reaches one: it opens Restart, which changes this agent only */
export const modelCommand = (text: string) => /^\/model(?:\s+([^]*))?$/i.exec(text.trim())?.[1]?.trim() ?? (/^\/model$/i.test(text.trim()) ? '' : undefined)

/** an update card as a message in the chat: its words are what a reaction or a reply quotes */
export const cardMessage = (card: UpdateCard, at?: number): Message => ({
  id: card.id,
  who: 'agent',
  at,
  text: `${card.task ?? card.health?.machine ?? card.red ?? ''} ${card.text}`,
  card,
})

/** The brief a task's agent was given, drawn as the first message of its chat (core/chat-view.js taskBrief) */
export interface TaskBrief {
  title: string
  /** the prompt as the space's Assistant wrote it */
  text: string
  /** its Settings block's lines ("Review: off"), folded away */
  settings?: string[]
  /** who wrote it: "Assistant" */
  from: string
  /** waiting: no agent yet; sent: its agent started and hasn't taken it in yet; read: its agent took it in */
  state: 'waiting' | 'sent' | 'read'
}

export interface Chat {
  key: string
  /** A change to a running chat's settings, while the agent applies it. */
  settingsUpdate?: string
  /** the agent's and yours, and Shepherdr's update cards among them */
  messages: Message[]
  /** herdr says the agent works: the CLI takes what you send at its next step */
  working?: boolean
  /** it works, but no message you will see is on its way: its turn is over and only background work runs (a subagent,
   *  a shell), or in a turn it started itself (news, background work waking it) no reply has shown yet; no dots then */
  background?: boolean
  /** what a screen sent (by its Message.cid) that waited for the agent and then couldn't go in, and why */
  failed?: { cid: string; error: string }[]
  /** finished agent: writing resumes it */
  finished?: boolean
  /** 3.0's first row: the log is read from its start ("Start of conversation"), or earlier pages are left to load
   *  as the chat scrolls up ("Loading earlier…") */
  top?: boolean
  earlier?: boolean
  /** 3.0's working line over the box: what it does now (empty: "Working"); waits: only waiting (a clock, no spinner) */
  doing?: string
  waits?: boolean
  /** 3.0's Needs you card over the box: it asks in its terminal and no card here asks for it; what it says it waits
   *  for, or empty */
  blocked?: string
  /** a note at the conversation's end (a lost session being started again) */
  note?: string
  /** its turn is over but work of its own still runs in the background ("1 background command running"): a quiet
   *  line under its last message, no dots and no Stop */
  bgNote?: string
  /** a space's Assistant that hasn't started (SHEP-263): nothing said yet, and `agent` is what its first message
   *  starts it on (its model menu changes that choice, nothing runs yet) */
  fresh?: boolean
  /** 3.0's notice instead of the conversation: opening it, not a chat agent, its log not found, its agent ended */
  notice?: 'opening' | 'unsupported' | 'none' | 'ended' | 'gone'
  /** the turn that runs now: how far it got and its step on now, drawn as one quiet line at the end of the chat */
  live?: TurnActivity
  /** what it started in the background that still runs: subagents, shells, headless agents */
  jobs?: Job[]
  cli: string
  /** what this CLI lets the + menu change; only what it supports is listed */
  controls?: ChatControls
  /** Recorded launch values, never inferred from Settings. Missing values are CLI defaults, not observed telemetry. */
  agent?: ChatAgent
  /** Settings for its role now say something else than what its agent runs on: a calm hint offers a restart */
  restart?: RestartHint
}

/** What a chat's agent runs on (SHEP-298: its terminal's arguments and log, never Settings), or, with planned, what its
 *  first message starts it on */
export interface ChatAgent { kind: string; model?: string; modelLabel?: string; effort?: string; speed?: string; perm?: string; runtime?: AgentRuntime; planned?: PlannedAgent; /** the window's model button: "Opus 5.5 · High" */ words?: string
    /** #1222: the extra flags it was started with, one word each ("--advisor=opus") */ flags?: string[]
    /** a newer version of its CLI it can update to (Update <agent>: service/agent-update.ts) */ update?: string }

/** no agent yet: what Settings will start it on, said as that and never as what runs (docs/runtime-state.md) */
export interface PlannedAgent {
  model?: string
  modelLabel?: string
  effort?: string
}

/** "Runs on {on} · Settings now say {want}", by the first that differs: the CLI, the model or the effort */
export interface RestartHint {
  on: string
  want: string
}

/** a CLI the restart sheet offers; models and efforts where Shepherdr passes them (none: it runs on its own) */
export interface RestartCli {
  kind: string
  name: string
  models?: { id: string; label: string; efforts: string[]; defaultEffort?: string }[]
  /** the levels its own default model takes */
  efforts?: string[]
  defaultModel?: string
  defaultEffort?: string
  /** the speeds it can start on: normal, fast, ultrafast (Codex, SHEP-258) */
  speeds?: string[]
  /** its permission modes (Settings › Agents), and the one a new agent gets unless picked */
  perms?: { id: string; label: string }[]
  permDefault?: string
}

/** what the restart sheet shows: what its agent runs on now and what Settings say for its role (what it restarts with
 *  unless changed), each a CLI kind with a model id and level (none: the CLI's own) */
/** CLI-reported state, kept separate from the selected next-launch policy. */
export interface AgentRuntime {
  model?: string
  modelLabel?: string
  effort?: string
  effortUnsupported?: boolean
  /** its record says it set no effort: the model's own default runs */
  effortDefault?: boolean
  /** normal, fast or ultrafast; another word as the CLI logged it */
  speed?: string
  source: 'session' | 'hook'
  at: number
}

export interface RestartInfo {
  role: 'task' | 'coordinator'
  /** its space, whose Settings a save changes */
  space?: string
  on: { kind: string; model?: string; effort?: string; speed?: string }
  /** False if no launch record exists; on is then only a proposed starting configuration. */
  onKnown?: boolean
  onWords: string
  want: { kind: string; model?: string; effort?: string }
  clis: RestartCli[]
  /** its agent is mid-turn: a restart interrupts it first */
  working: boolean
}

export interface ChatControls {
  /** the models its CLI offers, by name (Opus 5.5) */
  models: string[]
  model: number
  /** the effort levels the model it is on takes, as the CLI names them (low, xhigh) */
  efforts: string[]
  effort: number
}

export interface SettingRow {
  label: string
  key: string
  value: string
  /** free text instead of a pick list */
  text?: boolean
  /** private instruction text, saved explicitly without a repository file */
  multiline?: boolean
  /** a trigger's time rule or event rules (Autopilot's heartbeat): shown in words, never as written */
  trigger?: TriggerRow
  /** a whole file's words (a coordinator's HEARTBEAT.md), in a box as wide as the page */
  doc?: boolean
  /** a command (Tasks › Before the agent starts, When a task is accepted): its box in monospace */
  mono?: boolean
  /** Complete generated launch settings, plain text after the editable Heartbeat. */
  instructions?: string
  /** read-only row (plugins, machines) */
  fixed?: boolean
  /** a line under the row's label (a plugin of yours replaces the built-in one) */
  hint?: string
  /** a refusal or a fault shown under the row */
  warn?: string
  /** pick list values */
  options?: string[]
  /** a role's agent (Settings › Agents): its button opens the agent picker; pick: what is set, null for the default */
  agent?: RoleAgent
  /** on Everywhere: the spaces that set their own (3.0's "2 spaces use their own", each opening its settings) */
  others?: { id: string; name: string }[]
  /** on all machines: how many machines set their own ("1 machine uses its own") */
  machinesOwn?: number
  /** shown only once the row that reveals this opens it (a machine's own limits, behind Set its own) */
  hidden?: string
  /** a row that is one button (its words): pressing it sets the row's key back (null), as the window's Reset rows */
  button?: string
  /** its control can't be used now */
  disabled?: boolean
  /** a "Set its own" row: it opens the rows hidden under this name */
  reveals?: string
  /** a file edited in a sheet (an instructions template): its name */
  file?: string
  /** several picks at once, saved comma-joined (Autopilot's events) */
  multi?: { value: string; label: string }[]
  /** a number from min to max (step: what it goes up by, 1 when none), with its unit (plural, and one: singular);
   *  off: it may be left empty for off, zero: 0 is off */
  num?: { min: number; max: number; step?: number; unit?: string; one?: string; off?: boolean; zero?: boolean }
  /** the small heading it sits under (Tasks, Coordinators) */
  group?: string
  /** not set at this level: where its value comes from (All machines, a machine's name) */
  from?: string
  /** set at this level: the value a reset goes back to, and where that comes from (Default at All machines) */
  inherits?: { value: string; from: string }
  /** the exact line it adds to every new brief's Settings block, as it is set now (What agents are told) */
  line?: string
  /** the window's stepper: − and + step through these words, low to high (stepFrom: where a value off the list
   *  starts from) */
  steps?: string[]
  stepFrom?: string
  /** what an empty box says, dim (a note's example, Base branch's "Its branch now: main") */
  placeholder?: string
  /** a button beside its control (Home Assistant's Make home space): pressing it sets key to "on" */
  extra?: { label: string; key: string }
  /** words a Copy button beside it copies (Web's link) */
  copy?: string
  /** a machine's block starts here (Settings › Machines): its health and plans first ("local": this computer) */
  details?: string
}

/** Settings › Agents: a role's model button. sel: what it shows and the menu starts from; unset: no choice of its own
 *  (it runs the CLI's defaults, or the Reviewer the other CLI); other: "Use other CLI" shows beside it */
export interface RoleAgent {
  role: string
  pick: AgentPick | null
  sel?: AgentPick | null
  unset?: boolean
  other?: boolean
}
/** fast: true (Fast), false (standard) or 'ultrafast' (Codex's Ultrafast tier) */
export interface AgentPick { agent: string; model?: string | null; effort?: string | null; fast?: boolean | 'ultrafast'; perm?: string | null }

/** Settings › Agents' model menu, as the window's (mods/chat-models, settings mode; core/agents.js menuFor) */
export interface ModelMenus {
  menus: Record<string, { name: string; models: { id: string; name: string; efforts: string[]; defaultEffort?: string | null; fast?: boolean; ultrafast?: boolean }[]; perms: { id: string; label: string }[] }>
  permDefault: Record<string, string>
}

/** a trigger setting as Settings shows it: in plain words, its next runs (a time rule's), and a few ready-made values
 *  to pick; anything else the coordinator writes from the human's words */
export interface TriggerRow {
  words: string
  next: string[]
  presets: { label: string; value: string }[]
}

export interface SettingSection {
  name: string
  rows: SettingRow[]
  /** one line on what the section is for, above its rows */
  about?: string
  /** text shown under the rows as it is (the lines every new brief ends with) */
  note?: string
  /** the note's heading ("Every new brief ends with" when none) */
  noteTitle?: string
  /** the machine whose level it is (a machine's or one of its projects'); none: All machines */
  machine?: string
  /** the level its defaults are set at, as a place id: all (All machines), m:<machine> or p:<machine>:<project> */
  level?: string
  /** one for all machines and projects (alerts, voice): shown once, whatever level is picked */
  global?: boolean
  /** only words in agents' prompts (What agents are told), not how Shepherdr runs */
  told?: boolean
  /** the secrets kept at its level, by name (Secrets): added, replaced and removed in masked boxes */
  secrets?: { name: string; at: number }[]
  /** Settings › Secrets, as the window's: every kept secret with where it is kept, and the agents waiting on one */
  vault?: { name: string; at: number; scope: 'everywhere' | 'machine' | 'space'; machine: string | null; space: string | null; where: string }[]
  asks?: { address: string; name: string; why: string; who: string; scope: string }[]
  /** Secrets: the machine that keeps them (name null: this one; "" not linked), and the machines they can move to */
  kept?: { here: boolean; set: boolean; auto?: boolean; serve?: string | null; name: string | null; reachable: boolean; choices: { name: string; here: boolean; state: string }[]; moving: string | null; error: string | null }
  /** Web: its QR code (an SVG picture's data URL) and the words over it */
  qr?: string
  qrTitle?: string
}

export interface Alert {
  id: string
  from: string
  title: string
  body: string
  /** where tapping it goes; focus: the message or card (by its id, or its question's) brought into view and lit up */
  go: { place: string; task?: string; focus?: string }
  /** one alert per task (its id) or coordinator question: a newer one with the same tag takes the old one's place */
  tag?: string
  /** the card it is about: where a device shows buttons on alerts, they answer it */
  card?: { chat: string; question: string; choices: { label: string; choice: number }[] }
  /** a new message in a coordinator's chat, nothing more: it buzzes only where Notify is All */
  message?: true
  /** about a task (from its agent, or what it needs): it buzzes whatever its place's Notify, which is its coordinator's */
  task?: true
  /** nothing new: what this chat waited on is over, and its alert goes without a sound */
  clear?: true
}

/** A folder on a machine, for adding a space from the sidebar (home only) */
export interface FolderEntry {
  name: string
  /** as the human writes it: ~/dev/shepherdr */
  path: string
  /** has its own .git */
  repo: boolean
  /** a space already */
  added?: boolean
}

/** What a typed path is on that machine, and the folders in it */
export interface Folders {
  path: string
  exists: boolean
  /** a folder (not a file) */
  dir: boolean
  /** the repo it is in (its top folder), if any */
  repo: string | null
  added?: boolean
  entries: FolderEntry[]
  /** more folders than listed */
  more?: boolean
  /** at home: repos it likely is, the latest worked in first */
  likely?: FolderEntry[]
}

/** Adding a space from the sidebar: an existing repo, or (create) a new one made there first; its name as given */
export interface AddSpace {
  machine: string
  path: string
  name?: string
  create?: boolean
}

/* ---------- a task's worktree, read only, for its side panel ---------- */

/** the files in a task's worktree: tracked ones and new ones git doesn't ignore */
export interface TreeFiles {
  files: string[]
  /** more files than listed */
  more?: boolean
}

/** one file of a task's worktree */
export interface FileText {
  path: string
  size: number
  text?: string
  binary?: boolean
  /** only its start is shown */
  tooBig?: boolean
}

/** one file a task changed against its base */
export interface DiffFile {
  path: string
  /** a renamed file's old path */
  from?: string
  status: 'added' | 'modified' | 'deleted' | 'renamed'
  /** lines added and taken out */
  add: number
  del: number
  binary?: boolean
}

/** what a task changed against its base (main): committed or not */
export interface Diff {
  base: string
  /** what it is compared with, as the window's Changes says it ("Against main"); none: only what isn't committed */
  against?: string | null
  files: DiffFile[]
  add: number
  del: number
}

/** one changed file's unified diff */
export interface Patch {
  path: string
  text: string
  binary?: boolean
  tooBig?: boolean
}

export interface PrCheck {
  name: string
  state: 'pass' | 'fail' | 'pending' | 'skip'
  url?: string
  /** its workflow's name, on hover after its word */
  workflow?: string
}

/** a task's pull request on GitHub */
export interface PullRequest {
  number: number
  title: string
  state: 'open' | 'draft' | 'merged' | 'closed'
  url: string
  /** its branch and where it merges ("task/7 → main"), and the size of the change */
  head?: string
  base?: string
  add?: number
  del?: number
  files?: number
  checks: PrCheck[]
  /** Missing access or unreadable checks is different from no checks reported. */
  checksError?: string
}

/** what the side panel asks of a task's worktree */
export type WorktreeAsk = { task: string } & ({ what: 'dir'; path?: string } | { what: 'marks' } | { what: 'files' } | { what: 'file'; path: string } | { what: 'diff' } | { what: 'patch'; path: string } | { what: 'pr' })

export interface Snapshot {
  /** 3.2: each chat's and task's screen where its agent has one open or needs the person's hands, by "chat:<space>",
   *  "task:<id>" or "machine:<key>" (none: idle, and yours to use) */
  screens?: Record<string, ScreenInfo>
  /** 3.2: what Settings shows, for everything and for each space that set its own */
  config?: Config
  /** 3.2: the root space's id: one agent in a home folder on the serving machine */
  everything?: string
  /** 3.2: warnings for the line above Everything's message box: a plan over 75%, a machine running low or out of reach */
  warnings?: { id: string; kind: 'usage' | 'machine'; text: string }[]
  terminalTransport?: 'core'
  name: string
  /** Main machine's stable key; its human-facing name is in machines. */
  host: string
  /** every space, in the sidebar's order: each machine's home space first */
  places: Place[]
  /** the machines, as headings over their spaces, in the sidebar's order */
  machines: Machine[]
  tasks: Task[]
  automations: Record<string, Automation[]>
  /** every artifact, of every machine */
  artifacts: Artifact[]
  /** open coordinator questions, by place id (a choice card's id, or "blocked" on the CLI's own menu): counted as waiting on you */
  asks: Record<string, string>
  /** everything waiting on the human, oldest first, each once: what the Needs you view lists and every count counts */
  needs: Need[]
  settings: SettingSection[]
  /** the web app's plugins left out (switched off in Settings › Plugins): a page started with others reloads */
  off?: string[]
  /** a source like demo marks its data as fictional */
  demo?: boolean
  /** where the human's name in chat lines comes from */
  user: string
  /** when each chat (by its key) last had something new from its agent or Shepherdr (ms): it shows bold until read */
  last?: Record<string, number>
  /** how far you have read each chat (ms), the same on every device; '*': since when read marks are kept, so anything
   *  older counts as read */
  read?: Record<string, number>
  /** the agents' own alerts (shepherdr-task alert), one per agent, as the window's toasts say them (service/push.ts
   *  agentAlerts): "HERD-4 · <title>" over its body, its chat, and whether it reaches the person (its space's Notify) */
  alerts?: { id: string; at: number; title: string; /** its own words, without who sent it (#1561) */ what?: string; body: string; chat?: string; /** the task it is about (SHEP-255): its row shows it; none: no task's, not in Tasks */ task?: string; place?: string; notify: boolean; ended?: true; machine?: string | null; memory?: true; /** #1545: Restart all (the restart-all action) */ restart?: true }[]
  /** the sidebar's sections, as Slack's, each with its spaces in the human's order: the top ones first (Pinned, id
   *  'pinned', among them), then each machine's, its machine in order (shared/order.ts) */
  sections?: Section[]
}

export type Action =
  | { type: 'plugin'; plugin: string; method: string; input?: unknown; cid: string }
  /** read every machine's plan limits again, unless they were read a moment ago */
  | { type: 'limits-check' }
  | { type: 'voice-check' }
  /** cid: the screen's own id for what it sent, which comes back on the message (Message.cid); reply: the id of the
      message it answers; human: said in the app itself, the only kind of message that can take back a merge yes. Scripts
      leave it off */
  | { type: 'send'; chat: string; text: string; attachments?: string[]; cid?: string; reply?: string; replyTask?: string; human?: boolean }
  | { type: 'react'; chat: string; message: string; emoji: string }
  /** a secret kept at a level (all, m:<machine>, p:<machine>:<space>), or removed (null); kept on the main machine, so
      it names no chat or place to be passed on by. card: the agent's ask it answers, told once it is kept */
  | { type: 'secret'; level: string; name: string; value: string | null; card?: { chat: string; id: string } }
  /** the main machine kept a secret an agent asked for: its card says so, and its agent is told (no value) */
  | { type: 'secret-saved'; chat: string; card: string; name: string; level: string }
  /** fromAlert: a notification's button, which answers only the card the chat still waits on (an old alert's can't
      answer what came after, or a card already settled in words) */
  | { type: 'answer'; chat: string; question: string; choice: number; choices?: number[]; note?: string; other?: string; fromAlert?: boolean }
  | { type: 'page-send'; chat: string; page: string; text: string }
  | { type: 'page-note'; chat: string; page: string; note: string; target?: string }
  /** an artifact's page sent something, you noted on it, or wrote about it in its viewer: to its keeper. By its place,
      so another machine's goes there */
  | { type: 'artifact-send'; place: string; artifact: string; v: number; text: string }
  | { type: 'artifact-note'; place: string; artifact: string; v: number; note: string; target?: string }
  | { type: 'artifact-say'; place: string; artifact: string; v: number; text: string }
  | { type: 'artifact-delete'; place: string; artifact: string }
  /** Mark up's notes from the shared browser, sent together into the task's chat */
  | { type: 'browser-notes'; cid?: string; chat: string; url: string; title?: string; viewport?: { w: number; h: number }; notes: BrowserNote[] }
  /** a project's automation: pause or go on, run now, remove. Only agents add or change one, through the command. By
      its place, so another machine's goes there */
  | { type: 'automation'; cid?: string; place: string; op: 'pause' | 'resume' | 'run' | 'remove'; name: string }
  | { type: 'model'; chat: string; model: string }
  | { type: 'effort'; chat: string; effort: string }
  | { type: 'keys'; chat: string; keys: string[] }
  /** ask the chat's agent for a recap (auto: the page's own, when you come back to it; never an error) */
  | { type: 'recap'; chat: string }
  | { type: 'text'; chat: string; text: string }
  | { type: 'call'; chat: string; on: boolean }
  /** place: the level it is set at, as a place id (all when none); a machine's or project's goes to that machine */
  | { type: 'setting'; key: string; value: string | null; place?: string }
  /** archive a task (on: true; its agent stops first) or bring it back; chat is its agent's key (ID/Agent) */
  | { type: 'archive'; chat: string; on: boolean }
  /** pin a task to the top of its lists (on: true) or unpin it */
  | { type: 'pin'; chat: string; on: boolean }
  /** pause a working task: its agent is interrupted (it stays alive) and the task is To do until written to */
  | { type: 'pause'; chat: string }
  /** its agent goes and the task is To do; its work stays */
  | { type: 'stop'; chat: string }
  /** Stop on a background shell or watcher over the box (Job.id) */
  | { type: 'stop-job'; chat: string; job: string }
  /** what the restart sheet shows for a coordinator (chat: its place id) or a task's agent (ID/Agent): RestartInfo */
  | { type: 'restart-info'; chat: string }
  /** Update <agent>: its CLI's own update, then the chat reopens on the same conversation */
  | { type: 'agent-update'; chat: string }
  /** start a coordinator or a task's agent again on this CLI, model and effort (none: the CLI's own; no kind: all as
      Settings say for its role); save: as its space's Settings for its role too */
  /** speed: normal, fast or ultrafast, '' for the CLI's own; left out keeps what it was started on. It lasts as long as this chat, and save leaves it out of Settings. */
  | { type: 'restart'; chat: string; kind?: string; model?: string; effort?: string; speed?: string; save?: boolean }
  /** mark a task done with nothing merged (shepherdr task close); refused (held) while it holds unmerged work, unless force */
  | { type: 'close'; chat: string; force?: boolean }
  /** undo done or ready (shepherdr-task reopen): a voice call's act reopen */
  | { type: 'reopen'; chat: string }
  /** SHEP-38: start a task that hasn't started by itself later (shepherdr-task edit --at / --in, the words as typed), take that
   *  back (off: back to To do) or start a scheduled one now */
  | { type: 'schedule'; chat: string; at?: string; in?: string; off?: boolean; now?: boolean }
  /** delete a task: its agent, herdr space, worktree, branch, chat and record; refused while it holds work, unless force */
  | { type: 'delete'; chat: string; force?: boolean }
  /** forget a space (shepherdr space remove): its folder and code stay on disk, its coordinator closes, and its open
      tasks and chat come back if it is added again; refused while one of its tasks is working */
  | { type: 'space-remove'; place: string }
  /** the sidebar's order, dragged by the human: the machines (under 'all'), or one machine's spaces
      (under its id), or a section's (under its id), or the sections at the top ('sections') or in a
      machine ('sections:<machine id>'). Kept by the machine the screen talks to, never sent on to another */
  | { type: 'order'; under: string; ids: string[] }
  /** a space into a section, or back under its machine (to: the machine's id), before another there or last */
  | { type: 'move'; id: string; to: string; before?: string }
  /** a section of the sidebar made (at the top, or inside a machine: its key) or deleted (its spaces go back under their
      machines); renamed with 'rename'. Kept as the order is */
  | { type: 'section'; op: 'new'; name: string; emoji?: string; machine?: string }
  | { type: 'section'; op: 'delete'; id: string }
  /** the last section deleted, back in its place (its toast's Undo) */
  | { type: 'section'; op: 'restore' }
  /** a machine's or space's name as it shows everywhere ('' gives it back its own); kept by the main machine (id,
      not place: never sent on to another), and nothing else changes: its folder, repo, herdr space and task ids stay */
  /** a machine's or section's emoji too: '' takes it away, none leaves it */
  | { type: 'rename'; id: string; name: string; emoji?: string }
  /** chats you have read, each up to its Snapshot.last as the screen saw it. Kept by the machine the screen talks to,
      never sent on to another */
  | { type: 'read'; chats: Record<string, number> }

/** an agent's terminal as herdr draws it: its recent lines (ANSI), and the pane's size in cells (none from an older
 *  machine) */
export interface TermScreen {
  ansi: string
  cols?: number
  rows?: number
}

export type ServerEvent =
  | { type: 'snapshot'; snapshot: Snapshot }
  | { type: 'chat'; chat: Chat }
  /** what changed since the snapshot and the chat the page has (web/shared/patch.ts, #1468) */
  | { type: 'patch'; patch: SnapPatch }
  | ({ type: 'chatp'; key: string } & ChatPatch)
  /** a page off screen hears only this: how many things need the person (its title and app icon) */
  | { type: 'needs'; n: number }
  | ({ type: 'terminal'; chat: string } & TermScreen)
  | { type: 'offline'; since: number }
  /** the build of the web app the server serves, and its version: a screen on another build updates (SHEP-337) */
  | { type: 'build'; id: string; version?: string }
  | { type: 'update'; update: UpdateStatus | null }
  /** the answer to a screen's ping: its link still works */
  | { type: 'pong' }
  /** an agent shows the person an artifact (shepherdr-artifact open): this screen, the one they used last, opens it, or
   *  says so when it shows something else than that agent's chat (#1767) */
  | { type: 'show'; artifact: string; chat?: string }
  /** a wake word was heard on this screen's device (SHEP-240): it starts a voice call, or shows the one on */
  | { type: 'voice' }
  /** a tap on the phone app's alert (POST /api/open, SHEP-246): this screen goes where it points, in place */
  | { type: 'go'; url: string }

/** how Shepherdr's last update of itself went (update.json in its folder, written by the supervisor) */
export interface UpdateStatus {
  /** ok: running the newest commit; failed: kept the running version; restarting: about to come back on a new one */
  state: 'ok' | 'failed' | 'restarting'
  /** the commit tried last, and its subject line */
  commit: string
  subject: string
  /** the commit the running build was made from */
  built: string | null
  /** the release folder (in .releases) the server runs from */
  release?: string
  error?: string
  at: number
}

/* ---------- 3.2: the picker's lists, read from each agent's own catalog on a machine, never written into Shepherdr ---------- */

/** a model an agent offers: its speeds (service tiers) where it has more than one, its provider where an agent has several */
export interface CatalogModel {
  id: string
  name: string
  aliases?: string[]
  group?: string
  /** 'regular' first; also 'fast', 'ultrafast' */
  speeds?: string[]
  efforts?: string[]
  defaultEffort?: string | null
}

/** an agent (a harness) herdr-core can run, on one machine */
export interface CatalogAgent {
  id: string
  name: string
  installed: boolean
  /** why it can't be picked there, when it is missing */
  why?: string
  models: CatalogModel[]
  /** the effort levels it has (none: no Effort switch) */
  efforts: string[]
  /** its permission modes, each with one line saying what it lets the agent do without asking (none: no row) */
  perms: { id: string; label: string; about: string }[]
  permDefault?: string
  defaultModel?: string
  defaultEffort?: string
}

export interface Catalog {
  machine: string
  agents: CatalogAgent[]
}

/* ---------- 3.2: settings, as the settings window shows them ---------- */

/** what one level sets: everything's, or a space's own on top of it */
export interface LevelConfig {
  /** what chats, tasks and reviews run on */
  agents: { Chats: AgentPick; Tasks: AgentPick; Reviews: AgentPick }
  /** a second agent reviews each task before it is handed in */
  review: boolean
  /** both Claude Code and Codex review each task, in parallel; it passes only when both pass it */
  reviewBoth: boolean
  /** when a finished task merges: when I mark it as done, when its checks pass, or right away */
  merge: 'done' | 'checks' | 'now'
  /** the agent attaches proof whenever there is something to show */
  proof: boolean
}

export interface RepoConfig extends LevelConfig {
  /** its key in the settings file's repos: its folder here, "<machine>:<folder>" on another machine */
  key: string
  folder: string
  /** its machine; none: the one serving the app */
  machine: string | null
  /** its folder's last part */
  name: string
  /** the spaces sitting on it */
  spaces: string[]
  /** how many tasks work in it */
  tasks: number
  /** the rows it sets itself ("agents.Tasks", "merge", …): the rest are Everywhere's */
  own: string[]
}

export interface Config {
  all: LevelConfig
  /** a space's own values, and which of them it set itself ("agents.Chats", "merge", …): the rest are Everything's */
  spaces: Record<string, LevelConfig & { own: string[] }>
  /** SHEP-335: the repos and folders tasks work in (or a space sits on), per machine, with their task settings (what
   *  shapes a task: Tasks and Reviews run on, Review, Merge, Proof), and which of them each set itself */
  repos?: RepoConfig[]
  /** secrets by name (never their values): for every space, or one space */
  secrets: { name: string; scope: string; at?: number }[]
  /** every feature is a plugin: the optional ones and whether each is on */
  plugins: { id: string; name: string; on: boolean; always?: boolean }[]
  /** each agent subscription's use for its current windows */
  plans: { name: string; windows: { name: string; used: number; resets?: string }[] }[]
  /** the one command to run on a new machine to link it */
  addMachine?: string
  /** machines with a real screen whose desktop can be opened (Settings › Machines) */
  desktops?: string[]
  /** Settings › Shortcuts: the shortcuts the person changed (a command's id to its keys; empty: none), and whether
   *  single-letter keys work; the same on every device */
  shortcuts?: { keys: Record<string, string[]>; letters: boolean }
  /** SHEP-565: Settings › Agents › Codex permission (Everywhere's only): what a Codex with no mode picked starts in
   *  ("auto": Shepherdr's default) */
  codexPerm?: string
}

/* ---------- 3.2: screens, an agent's browser and desktop ---------- */

export interface ScreenInfo {
  /** its tab in the space's browser: the address it shows */
  b?: { url: string; title?: string }
  /** its desktop: on which machine, its own virtual display or the Mac's one real screen (shared) */
  d?: { of: string; own: boolean; busy?: string }
  /** the agent is using it now (else it is idle: yours to use, with no bar at the bottom) */
  active?: boolean
  /** who drives: the agent, or the person after Take over */
  driver?: 'agent' | 'you'
  /** the agent is stuck on a step only a person can do: what, in a few words; settled: how it ended */
  hands?: { what: string; settled?: 'done' | 'skip' }
}
