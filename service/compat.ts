import type { SignInCard, SignInWatch } from "./sign-in.ts";
import { signInWords } from "./sign-in-screen.ts";
// The web app is Shepherdr 2.1's screen (its design, phone layout and motion, kept as they were), fed with
// Shepherdr 3's data: this turns what the service builds with the shared core (spaces, tasks, chats) into the
// shapes 2.1's screen reads (web/shared/types.ts: Snapshot, Chat), and its chat keys back into terminals.
//   a space's chat (its Assistant):  p:<space id, "/" as ":">     a task's chat:  <task id>/worker
// A task id is its ref ("SHEP-7"), "<machine>:<ref>" on another machine, as 2.1 wrote them.
import { failedOf } from "./send-once.ts";
import type { Snapshot, Place, Task, Need, Section, Machine, Chat, Message, Status, TaskStatus, StepKind, ActivityAnswer, Question, Artifact, SettingSection, Job } from "../web/shared/types.ts";
import * as T from "../core/tasks.js";
import { STALE_LINK, staleLink } from "../web/shared/view.ts";
import * as SPc from "../core/spaces.js";
import { kindOf as kindOfTerm } from "../core/chat-reader.js";
import * as CL from "../core/chat-log.js";
import * as CV from "../core/chat-view.js";
import { taskArtifacts, titleInTask } from "../core/task-artifacts.js";
const { summary, names } = CL as any;
const { senderName, briefLabel, firstUser, firstKeys, newsTimeline, resolveArtifacts, unsigned, fromName, sentTo, selfName, subagentsOf, isHelper, parentAddr } = CV as any;
import { mentionedIn } from "../core/send.js";
import * as MEc from "../core/mentions.js";
import * as SCc from "../core/screens.js";
import { codexChoice } from "../core/asks.js";
import type { QueuedQuestion } from "./codex-queue.ts";
const { SCREEN, TRUST, trustOf } = SCc as any;
import { readFileSync } from "node:fs";
import { join } from "node:path";
const CLI_NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex" };
import * as MNc from "../core/menus.js";
const { machineLabel } = MNc as any;
import { HOME, appHome } from "./paths.ts";
import { matchCall } from "./mcp/records.ts";
const { spaceName } = SPc as any;
import type { Where } from "./worktree.ts";
import * as AGc from "../core/agents.js";
const { liveAgent } = AGc as any;

const { ago } = T as any;

export type Row = any;
export type Space = any;

const SECTION: Record<string, TaskStatus> = { needs: "need", working: "work", merging: "merging", ready: "ready", queued: "queued", scheduled: "scheduled", todo: "todo", done: "done" };
const AGENT: Record<string, Status> = { blocked: "need", working: "work", done: "idle", idle: "idle" };

export const placeKey = (spaceId: string) => `p:${spaceId.replace("/", ":")}`;
export const taskId = (r: Row) => (r.machine ? `${r.machine}:${r.ref}` : r.ref);

/** What a space's tasks give its Assistant's news lines (newsTimeline: their status, ready and done): a chat is only
 *  read again when its conversation moves, so a task accepted or done since shows by this changing (SHEP-29: a
 *  Ready line kept its Accept after the task was done) */
export const newsKey = (rows: Row[]) => JSON.stringify(rows.filter((r) => r.space && r.ref).map((r) => [r.space, r.ref, r.section, r.ready_at, r.done_at]));

// a news event's dot: what the task was at that moment
const NEWS: Record<string, TaskStatus> = { added: "todo", queued: "queued", started: "work", needs: "need", asks: "need", stalled: "need", failed: "need", ready: "ready", merging: "merging", merged: "done", done: "done", closed: "done" };
type Sent = { cid: string; text: string; files: string[]; at: number };
// (the tag lines a send puts before the words, if a log keeps them: the message it answers, the tasks it mentions)
const said = (v: string) => v.replace(/^\s*!\s+/, "!").replace(/^\s*<hc\b[^>]*\/>\s*$/gm, "").replace(/^\s*<hc task=[^\n]*<\/hc>\s*$/gm, "").replace(/\s+/g, " ").trim();
/** how much earlier than the service's clock another machine's log may stamp a message (its clock may differ) */
const CLOCKS = 60_000;
const base = (p: string) => p.split("/").pop() ?? p;

/** The page's id for one of the person's messages in the log: what it sent lately with the same words (the paths of
 *  its files after them taken off; pictures come as markers Claude Code took out), read from when it began to go in.
 *  Each send is one message (taken). */
export function sentAs(sends: Sent[], x: { text?: string; at?: number; images?: number; paths?: string[] }, taken: Set<string>): string | undefined {
  const at = x.at ?? 0;
  const s = sends.find((s) => {
    if (taken.has(s.cid) || at < s.at - CLOCKS || at - s.at > 30 * 60_000) return false;
    const names = new Set(s.files.map(base));
    const lines = String(x.text ?? "").split("\n");
    const words = said(lines.filter((l) => !(/^[/~]/.test(l.trim()) && names.has(base(l.trim())))).join("\n"));
    // (files alone: no words on either side)
    return words === said(s.text) && (!!words || s.files.length > 0);
  });
  if (s) taken.add(s.cid);
  return s?.cid;
}

/** The page's sends a message in the log is made of, when the agent got several as one (two sent in a row while it
 *  worked, joined in its box, with a blank line or glued): 2+ of them in the order sent, their words together being its
 *  words. Words alone (no files); each send is one message (taken). */
export function sentParts(sends: Sent[], x: { text?: string; at?: number; images?: number; paths?: string[] }, taken: Set<string>): Sent[] | undefined {
  if (!x.text || x.images || x.paths?.length) return;
  const at = x.at ?? 0, bare = (v: string) => said(v).replace(/\s+/g, "");
  const want = bare(x.text);
  const open = sends.filter((s) => !taken.has(s.cid) && !s.files.length && bare(s.text) && at >= s.at - CLOCKS && at - s.at <= 30 * 60_000).sort((p, q) => p.at - q.at);
  for (let i = 0; i < open.length; i++) {
    let got = "";
    for (let j = i; j < open.length; j++) {
      got += bare(open[j].text);
      if (!want.startsWith(got)) break;
      if (got === want && j > i) {
        const parts = open.slice(i, j + 1);
        for (const p of parts) taken.add(p.cid);
        return parts;
      }
    }
  }
}

// a message's reactions as 2.1 shows them: yours, the agent's, or both
function reactionsOf(list?: { emoji: string; by: string }[]) {
  if (!list?.length) return {};
  const by = new Map<string, Set<string>>();
  for (const r of list) (by.get(r.emoji) ?? by.set(r.emoji, new Set()).get(r.emoji)!).add(r.by);
  return { reactions: [...by].map(([emoji, s]) => ({ emoji, by: s.size > 1 ? "both" : s.has("you") ? "me" : "them" })) as any[] };
}
const STEP: Record<string, StepKind> = { run: "run", read: "read", edit: "edit", search: "search", web: "web", agent: "agent" };
const stepRow = (s: any, i: number) => ({ key: `${s.id ?? i}`, kind: STEP[s.kind] ?? "other", text: s.count > 1 ? `${s.line} ×${s.count}` : s.line, steps: [`${s.id ?? i}`] });

/** A tools row opened (GET api/activity?chat&what=turn&id): each step's line and what it printed, read from the log
 *  only now, as the window's open row (mods/chat loadResults). */
export async function activity(reader: any, id: string): Promise<ActivityAnswer> {
  const x = (reader?.conv?.items ?? []).find((i: any) => i.id === id && i.kind === "tools");
  if (!x) return { error: "That turn isn't in the chat any more." };
  // (a call that only sent a message is that message's own row: not here)
  const steps = x.steps.filter((s: any) => !s.relay);
  const outs: Map<string, string> = await reader.results?.(steps).catch(() => new Map()) ?? new Map();
  return { steps: steps.map((s: any, i: number) => ({ id: `${s.id ?? i}`, kind: STEP[s.kind] ?? "other", tool: s.kind, at: 0, end: 1, title: s.line, doing: s.line, target: "", ...(outs.has(s.id) ? { out: outs.get(s.id) } : {}) })) };
}

/** An artifact (shepherdr-artifact list) as 2.1's: its versions newest first, which space it belongs to (its folder's,
 *  here), and whether the web can draw it (a recipe) or only the window (an older GPUI one). */
/** shepherdr-task's automations as each space's (by its folder): the window's row words, its name, Paused or Didn't
 *  start, and when it runs next */
export function automationsBySpace(list: any[], spaces: Space[], spaceName: (s: Space) => string = (s) => s.name) {
  const out: Record<string, any[]> = {};
  for (const a of list) {
    // a list no space works in: under its folder's own key, named by its list (as the window's row)
    const s = spaces.find((x) => (x.machine ?? null) === (a.machine ?? null) && x.folder === a.folder);
    const next = !a.last_error && !a.paused && a.next_run ? [new Date(a.next_run).toLocaleString("en", { weekday: "short", hour: "numeric", minute: "2-digit" })] : [];
    // as the window's automation row (mods/tasks autoRow): its name, why it won't run as planned, when it runs next,
    // its last task (a tap opens it), where it is
    const ref = typeof a.last_task === "string" ? a.last_task : null;
    (out[s?.id ?? `${a.machine ?? ""}:${a.folder}`] ??= []).push({ name: a.title ?? a.id, when: a.last_error ? (a.last_error.kind === "from" ? String(a.last_error.message ?? "") : "Didn't start") : a.paused ? "Paused" : a.when ?? "", what: a.title ?? "", on: !a.paused, next,
      ...(a.last_error ? { error: String(a.last_error.message ?? ""), failed: a.last_error.kind === "fire" || a.last_error.kind === "from" ? a.last_error.kind : "start" } : {}),
      ...(!a.last_error && !a.paused && a.next_run ? { nextAt: a.next_run } : {}),
      ...(ref ? { task: a.machine ? `${a.machine}:${ref}` : ref } : {}),
      listName: s ? spaceName(s) : a.list ?? a.folder, machine: a.machine ?? null,
      // --from (SHEP-14): the folder whose task events set it off, by its space's name there (else its last part),
      // and its machine (none: the automation's own)
      ...(a.from?.folder ? { from: fromOf(a, spaces, spaceName) } : {}) });
  }
  return out;
}

/** an automation's --from as its row says it: the other folder's machine (its own when none), that folder's space's
 *  name there (else the folder's last part) and the events it listens for */
export function fromOf(a: any, spaces: Space[], spaceName: (s: Space) => string = (s) => s.name) {
  const machine = a.from.machine ?? a.machine ?? null, folder = String(a.from.folder);
  const s = spaces.find((x) => (x.machine ?? null) === machine && x.folder === folder);
  return { machine, place: s ? spaceName(s) : folder.split("/").filter(Boolean).pop() ?? folder, events: Array.isArray(a.on) ? a.on.map(String) : [] };
}

/** Where a space's artifacts are kept, as shepherdr-artifact's locate(): a repo's main folder (a worktree's too), else its
 *  own folder; named by its last part ("~" at home), as the window's Artifacts header names it. */
export function artifactStore(s: { folder: string; machine?: string | null; git?: { repo?: string } | null }, home = HOME) {
  const repo = s.git?.repo ?? "";
  const folder = repo.endsWith("/.git") ? repo.slice(0, -5) : s.folder;
  // another machine's home: /home/<user>, /Users/<user> or /root, as shepherdr-artifact there names it "~"
  const atHome = s.machine ? /^\/(home\/[^/]+|Users\/[^/]+|root)\/?$/.test(folder) : folder === home;
  return { folder, key: `${s.machine ?? ""}|${folder}`, name: !repo && atHome ? "~" : folder.split("/").filter(Boolean).pop() ?? "/" };
}

/** unread: a space's chat counts as new until its Assistant's turn is read (core label shepherdr.chat.read). last is that
 *  turn, so a page's read mark (web/src/read-marks.ts) knows a newer reply from the one it marked: a fixed "new" (2)
 *  once made a page that had read a space never mark it again, and its row stayed bold (SHEP-19). */
export function unreadMarks(spaces: Space[], keyOf: (id: string) => string) {
  const last: Record<string, number> = {}, read: Record<string, number> = { "*": 0 };
  for (const s of spaces) {
    const k = keyOf(s.id), turn = Math.max(Number(s.turn) || 0, s.unread ? 1 : 0);
    last[k] = turn;
    read[k] = s.unread ? turn - 1 : turn;
  }
  return { last, read };
}

const artifactTaskKey = (machine: string | null, folder: string, ref: string) =>
  JSON.stringify([machine, folder, String(ref).toUpperCase()]);

export function artifactOf(a: any, spaces: Space[], program: (addr: string) => string | null = () => null, taskSpace?: string): Artifact {
  // A task's own space can differ from its store. Otherwise use the store's folder, preferring it to its worktrees.
  // An artifact with no matching space still shows in Everything.
  const m = a.machine ?? null;
  const mine = taskSpace ? [] : spaces.filter((s) => (s.machine ?? null) === m && artifactStore(s).folder === a.folder);
  const place = taskSpace ?? (mine.find((s) => s.folder === a.folder) ?? mine[0])?.id ?? "";
  // its row: "v3 · Claude Code · 2h ago": the program of the agent that published it while it runs, else nothing;
  // a note on it goes to that agent ("the agent" when it isn't known)
  const by = (a.publisher && program(m ? `${m}/${a.publisher}` : a.publisher)) || "";
  // its folder's name as its registry has it (another machine's), else as shepherdr-artifact names it
  const name = a.folderName || (!m && a.folder === HOME ? "~" : String(a.folder ?? "").split("/").filter(Boolean).pop() ?? "");
  const versions: any[] = Array.isArray(a.versions) ? a.versions : [];
  // one kind only (3.2): a web page. A task's proof stays on its task until kept; its picture is its newest version's
  return {
    // SHEP-322: an older title's task key in front ("SHEP-60: Coverage") never shows
    id: a.id, title: a.task ? titleInTask(a.title, a.task) : a.title, place, v: a.version, at: a.at, when: ago(a.at, false), by, keeper: by,
    folder: a.folder ?? "", folderName: name, store: `${m ?? ""}|${a.folder ?? ""}`, ...(m ? { machine: m } : {}), ...(a.task ? { task: a.task } : {}),
    ...(a.proof ? { proof: true } : {}), ...(a.pinned ? { pinned: true } : {}), ...(a.thumb ?? versions[versions.length - 1]?.thumb ? { thumb: true } : {}),
    versions: [...versions].reverse().map((x: any) => ({ n: x.v, at: x.at, when: ago(x.at, false), by, html: x.v, ...(x.note ? { note: x.note } : {}) })),
  };
}

/** Codex's own questions (a log's ask item with its questions) as a question card: its id cq:<item id>, answered on
 *  Codex's screen (service/actions.ts, core/asks.js codexSteps). */
/** Cards the chat's log doesn't hold (an agent's open question, a secret it asks for, a start screen, how each closed),
 *  each where it was asked among the messages, never held at the end: newer messages come under it. Each goes before
 *  the first message timed after it; messages with no time stay where they are. */
export function placeByTime(messages: Message[], cards: Message[]): Message[] {
  const out = [...messages];
  for (const c of [...cards].sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity))) {
    const next = typeof c.at === "number" ? out.findIndex((m) => typeof m.at === "number" && m.at > c.at!) : -1;
    out.splice(next < 0 ? out.length : next, 0, c);
  }
  return out;
}

export function codexQuestion(x: any, key: string): Question {
  const qs: any[] = x.questions ?? [];
  const choices = (q: any) => q.choices.map(codexChoice);
  // no note: its picker has nowhere for one beside a pick
  if (qs.length > 1)
    return { id: `cq:${x.id}`, title: `${qs.length} questions`, kind: "Question", to: key, choices: [], other: true, noNote: true,
      parts: qs.map((q) => ({ title: q.text, header: q.header || undefined, choices: choices(q) })) };
  return { id: `cq:${x.id}`, title: qs[0].text, kind: "Question", to: key, other: true, noNote: true, choices: choices(qs[0]) };
}

export const queuedQuestionId = (q: QueuedQuestion) => `cqa:${encodeURIComponent(q.id)}`;

function queuedQuestion(q: QueuedQuestion, key: string): Question {
  return { id: queuedQuestionId(q), title: q.text, kind: "Question", to: key, queued: true, other: true, noNote: true,
    choices: q.choices.map((label) => codexChoice({ label })) };
}

export class Compat {
  /** another machine's key -> the name people read for it (who sent a message: core/chat-view.js fromName) */
  machineNames = new Map<string, string>();
  /** chat key -> terminal address, from the last build */
  private chats = new Map<string, string>();
  /** task id -> where shepherdr-task finds it */
  private tasks = new Map<string, { ref: string; folder: string; machine: string | null; key: string; pin: string; where: Where }>();

  taskOf(id: string) { return this.tasks.get(id) ?? null; }

  private rows: Row[] = [];
  /** the artifacts' registries as shepherdr-artifact lists them (versions with who published them), for a chat's publishes */
  private rawArts: any[] = [];
  /** the artifact ids each chat log says were published (service/task-logs.ts), set by main */
  taskLogs: { ids(path: string): string[] } | null = null;
  private spaceList: Space[] = [];
  /** A space by its id: its folder and machine. */
  spaceOf(id: string) { const s = this.spaceList.find((x) => x.id === id); return s ? { id: s.id, folder: s.folder, machine: s.machine ?? null } : null; }
  /** Every space: its folder and machine (the worktree dialog's "open" marks). */
  allSpaces() { return this.spaceList.map((s) => ({ id: s.id as string, folder: s.folder as string, machine: (s.machine ?? null) as string | null })); }

  /** The tasks a chat's messages can mention (#HAT-1): its folder's, on its machine, as the window's chat has them. */
  tasksFor(chatKey: string) {
    const t = chatKey.endsWith("/worker") ? this.rows.find((r) => taskId(r) === chatKey.slice(0, -7)) : null;
    const s = !t ? this.spaceList.find((x) => placeKey(x.id) === chatKey) : null;
    const machine = t ? t.machine ?? null : s?.machine ?? null, folder = t ? t.folder : s?.folder;
    return this.rows.filter((r) => (r.machine ?? null) === machine && r.folder === folder)
      .map((r) => ({ ref: r.ref, id: r.id, title: r.title, status_text: r.sub ?? r.section, why: r.why, folder: r.folder, prompt: r.prompt, state: r.section }));
  }

  /** One task as a mention's tag line wants it (tasksFor's shape), by its id, wherever it is: what a reply to a task
   *  (its row's Reply in chat) quotes. */
  replyTaskOf(id: string) {
    const r = this.rows.find((x) => taskId(x) === id);
    return r ? { ref: r.ref, id: r.id, title: r.title, status_text: r.sub ?? r.section, why: r.why, folder: r.folder, prompt: r.prompt, state: r.section } : null;
  }

  /** The person's shared choices (service/store.ts, its document) and their values now, set by main. */
  shared: { value(key: string): any; set(key: string, value: unknown): Promise<unknown> } | null = null;
  host = "";

  /** A machine's health and plan limits (service/machines.ts), set by main. */
  machineStats: ((m: string | null) => any) | null = null;

  /** Update <agent> (service/agent-update.ts), set by main. */
  updates: { available(kind: string, t: any, meta: any, machine: string | null): string | null; update(addr: string, reader: any): Promise<{ terminal: string; version: string; words: string }> } | null = null;
  /** The model menu and restarts (service/agents.ts), set by main. */
  /** The agent Shepherdr settings choose for a space's Assistant (main.ts: Settings.role), for a start from the web. */
  assistantPick: ((space: string) => any) | null = null;
  /** A space's Assistant chat with no Assistant yet (SHEP-263): nothing said, and what its first message starts it
   *  on, as the window's chat says it on its model button before then (the choice kept for the space, else Shepherdr
   *  settings' Assistant, else the CLI's own), with its CLI. null: the key is no space's, or its Assistant runs. */
  /** Each task's whole prompt by its key (service/model.ts prompts), set by main. */
  promptOf: ((key: string) => string | null) | null = null;

  /** The task whose chat this is ("<task id>/worker"), else null. */
  private taskRowOf(key: string) { return key.endsWith("/worker") ? this.rows.find((r) => taskId(r) === key.slice(0, -7)) ?? null : null; }

  /** A task's brief as the first message of its chat (SHEP-330, core/chat-view.js taskBrief). launch: the text its
   *  agent was started with, as its log has it. */
  briefMessage(r: Row, id: string, state: "waiting" | "sent" | "read", launch = "", at?: number): Message {
    const tb = CV.taskBrief({ title: r.title, prompt: this.promptOf?.(r.key) ?? r.prompt ?? "", launch, from: "Assistant", state });
    return { id, who: "you", ...(at ? { at } : {}), text: tb.text, taskBrief: tb } as Message;
  }

  freshChat(key: string): Chat | null {
    // a task whose agent hasn't started (queued, scheduled, to do, starting): its brief, waiting to go
    const r = this.taskRowOf(key);
    if (r) return { key, messages: [this.briefMessage(r, `brief:${taskId(r)}`, "waiting")], cli: "claude", working: false, top: true } as Chat;
    const s = this.spaceList.find((x) => placeKey(x.id) === key);
    if (!s || s.assistant || !(this.agents as any)?.fresh) return null;
    const f = (this.agents as any).fresh(s.machine ?? null, this.assistantPick?.(s.id) ?? null);
    const kind = f.sel.agent === "codex" ? "codex" : "claude";
    return { key, fresh: true, messages: [], cli: kind, working: false,
      agent: { kind, words: f.words, speed: f.sel.fast === "ultrafast" ? "ultrafast" : f.sel.fast ? "fast" : "normal", ...(f.sel.perm ? { perm: f.sel.perm } : {}), planned: { ...(f.sel.model ? { model: f.sel.model } : {}), ...(f.label ? { modelLabel: f.label } : {}), ...(f.effort ? { effort: f.effort } : {}) } } } as Chat;
  }
  /** What an agent's terminal t runs on now (core/agents.js liveAgent): its arguments, its log's meta, its CLI's own
   *  settings on its machine for the rest. */
  agentNow(kind: string, t: any, meta: any, machine: string | null, addr?: string | null) {
    const agents = this.agents as any;
    return liveAgent(kind, t, (addr ? agents?.meta?.(addr, t, meta) : meta) ?? {}, agents?.cached?.(kind, machine) ?? {});
  }
  terminalAgent(addr: string, machine: string | null): Chat["agent"] {
    try {
      const t: any = (this as any).terminalsOf?.(addr);
      if (!t) return;
      const kind = kindOfTerm(t) ?? JSON.parse(t.labels?.["shepherdr.resume"] || "{}").kind;
      if (kind !== "claude" && kind !== "codex") return;
      const { flags: _, ...agent } = this.agentNow(kind, t, this.reader?.(addr)?.conv?.meta, machine, addr);
      return agent;
    } catch { return undefined; }
  }
  /** What a space's Assistant runs on, for its place (SHEP-298: the chat's model button said Settings' Assistant until
   *  the chat itself came): the Assistant's own (live, else the one that ended, whose chat it reads), else what its
   *  first message starts (freshChat: the choice kept for it, else Settings'). null: not known. */
  placeAgent(s: Space, key: string): Chat["agent"] | null {
    try {
      if (s.assistant) return this.terminalAgent(s.assistant, s.machine ?? null) ?? null;
      return this.freshChat(key)?.agent ?? null;
    } catch { return null; }
  }
  agents: { info(addr: string, reader: any): Promise<unknown>; restart(addr: string, reader: any, pick: any, route?: ReturnType<Compat["taskOf"]>): Promise<string>; revive?(addr: string, reader: any): Promise<string>; choices(machine: string | null): Promise<unknown>; ownDefaults(): Promise<{ claude: unknown; codex: unknown }> } | null = null;

  /** Agents' secret asks (service/secrets.ts), set by main. */
  secrets: { asks(): { address: string; name: string; why: string; id: string; at: number }[]; endsOf?(address: string): { id: string; name: string; at: number; how: string }[] } | null = null;

  /** A secret ask as 2.1's masked card: kept for this space, this machine, or Everywhere. */
  secretAsk(a: { address: string; name: string; why: string }) {
    const t: any = (this as any).terminalsOf?.(a.address);
    const sp = ["shepherdr.space", "shepherdr.task.space", "shepherdr.coordinator.space"].map((k) => t?.labels?.[k]).find(Boolean);
    const m = a.address.includes("/") ? a.address.split("/")[0] : "";
    return { id: `secret:${a.address}:${a.name}`, name: a.name, ...(a.why ? { why: a.why } : {}),
      levels: [...(sp ? [{ id: `p:${m}:${sp}`, label: "This space" }] : []), { id: `m:${m}`, label: m || "This computer" }, { id: "all", label: "Everywhere" }] };
  }

  /** The reader of a chat someone follows now (service/chats.ts), set by main. */
  reader: ((addr: string) => any) | null = null;
  queued: ((addr: string) => QueuedQuestion[]) | null = null;
  refreshQuestions: ((addr: string) => Promise<void>) | null = null;
  questionScreen: ((addr: string) => Promise<string | null>) | null = null;

  /** This machine's artifacts (service/artifacts.ts), set by main: notes and answers go through it. */
  artifacts: { say(id: string, v: number, text: string, spot?: string): Promise<unknown> } | null = null;

  /** Open hook asks (service/asks.ts), set by main: they show as cards in their chat and in Needs you. */
  asks: { of(terminal: string): any[]; open: Map<string, any> } | null = null;

  /** A hook ask as 2.1's question card (core/asks.js words: a permission, a plan, or a question). */
  question(a: any, key: string): Question {
    const w = a.words;
    if (w.kind === "questions") {
      const q = w.questions[0];
      const choices = (x: any) => x.options.map((o: any) => ({ label: o.name, ...(o.description ? { description: o.description } : {}), ...(o.recommended ? { recommended: true } : {}), ...(o.preview ? { preview: o.preview } : {}) }));
      // several questions: one card with a step for each, then one to check the answers (3.0's card)
      if (w.questions.length > 1)
        return { id: a.id, title: `${w.questions.length} questions`, kind: "Question", to: key, choices: [], other: true,
          parts: w.questions.map((x: any) => ({ title: x.text, header: x.header || undefined, multi: x.multi, choices: choices(x) })) };
      return { id: a.id, title: q.text, kind: "Question", to: key, multi: q.multi, other: true, choices: choices(q) };
    }
    // the request word for word in a code block whose fence no run of backticks in it can close; one too long to show
    // whole says so (and can't be allowed from here: service/asks.ts)
    const fence = "`".repeat(Math.max(3, ...[...String(w.detail ?? "").matchAll(/`+/g)].map((m) => m[0].length + 1)));
    // cut short: the window's card's words (mods/chat cards.js)
    const cut = "\n\nSome of it is too long for the chat; the terminal shows it all.";
    const detail = w.detail ? `${fence}text\n${w.detail}\n${fence}${w.cut ? cut : ""}` : undefined;
    return w.kind === "plan"
      ? { id: a.id, title: w.title, kind: "Plan", to: key, plan: `${w.detail ?? ""}${w.cut ? cut : ""}`, choices: [{ label: "Approve" }, { label: "Keep planning" }], noteRequiredFor: 1 }
      : { id: a.id, title: /^Run: /.test(w.title) ? "Run a command" : w.title, kind: "Question", to: key, ...(detail ? { plan: detail } : {}),
        // 3.2's permission card: the request in the agent's own words, Decline and Allow once
        command: `${w.detail || w.title}${w.cut ? cut : ""}`, choices: [{ label: "Allow once" }, { label: "Decline" }] };
  }
  last: Snapshot | null = null;
  /** chat key -> the files its messages show (a chat's images): the only ones /api/file serves for it */
  files = new Map<string, Set<string>>();
  fileOf(key: string, path: string) { return this.files.get(key)?.has(path) ? path : null; }
  /** agent address -> what pages sent it lately (service/actions.ts): a message waiting in its CLI's queue is known
   *  again by its words, and shows with the page's id and files */
  sends = new Map<string, Sent[]>();
  noteSend(addr: string, s: Sent) {
    this.sends.set(addr, [...(this.sends.get(addr) ?? []).filter((x) => x.cid !== s.cid && Date.now() - x.at < 30 * 60_000), s].slice(-20));
  }

  historyOf(key: string): string | null {
    if (!key.startsWith("p:")) return null;
    const space = key.slice(2).replace(":", "/");
    const h = this.shared?.value("chat.history")?.[space];
    if (!h || typeof h.path !== "string" || !h.path.startsWith("/") || !["claude", "codex"].includes(h.kind)) return null;
    const machine = space.includes("/") ? space.split("/")[0] : "";
    return `log:${machine}|${h.kind}|${h.path}`;
  }

  addrOf(key: string) { return this.chats.get(key) ?? null; }

  /** Whether this agent is a task's worker whose task has finished (Ready, merging, done or archived): what it asked
   *  for no longer waits (Secrets.sweep). */
  workerFinished(addr: string, at = 0) {
    const r = this.rows.find((x) => x.worker === addr);
    if (!r) return false;
    // #1748: a task handed in can still ask for something: only what it asked before it was ready is over
    return !!r.archived || r.section === "done" || (["ready", "merging"].includes(r.section) && at <= (r.ready_at ?? Infinity));
  }

  /** The agent whose chat shows a secret ask: its own, or for a helper agent (no chat of its own in the lists) the
   *  agent that started it (#1748: such an ask was shown nowhere). */
  private asker(addr: string, known: (a: string) => boolean): string {
    const all: any[] = (this as any).terminalsAll?.() ?? [];
    for (let a: string | null = addr, n = 0; a && n < 5; n++) {
      if (known(a)) return a;
      const t = all.find((k) => k?.address === a);
      a = t ? parentAddr(t) : null;
    }
    return addr;
  }

  snapshot(input: { host: string; user: string; machines: { name: string; here: boolean; state: string; why?: string }[]; spaces: Space[]; sections: any[]; rows: Row[]; artifacts?: any[]; settings?: SettingSection[]; offPlugins?: string[]; automations?: any[] }): Snapshot {
    const { host, spaces, rows } = input;
    this.host = host;
    this.rows = rows;
    this.rawArts = input.artifacts ?? [];
    this.spaceList = spaces;
    const chats = new Map<string, string>();
    this.machineNames = new Map();
    const machines: Machine[] = input.machines.map((m) => {
      // named as the window's sidebar names it: the person's name for it, else its own; this computer "This computer"
      const key = m.here ? host : m.name, look = (this.shared?.value("spaces-chat") ?? {}).machines?.[m.here ? "" : m.name] ?? {};
      if (!m.here) this.machineNames.set(m.name, machineLabel(m.name, look.name));
      return { id: `m:${key}`, machine: key, name: machineLabel(m.here ? null : m.name, look.name), ownName: m.here ? "This computer" : m.name, ...(look.icon ? { emoji: look.icon } : {}), status: m.state === "connected" ? "idle" : "off", ...(m.here ? { here: true } : {}), ...(m.state === "connecting" ? { connecting: true } : {}), ...(m.state !== "connected" && staleLink(m.why) ? { linkWhy: STALE_LINK } : {}), ...(this.machineStats?.(m.here ? null : m.name) ?? {}) } as Machine;
    });
    // a task's space: the one that started it (shepherdr-task keeps it), else the one in its folder, as the window places it
    // what its row says it is in, as the window's Tasks: the space working in its list's folder, else the list's name
    // in the home folder here: Everything's, never this computer's own ~ space beside it (3.2.8) unless that one started it
    const tildeId = SPc.tildeOf(spaces, HOME)?.id;
    const inFolder = (r: Row) => spaces.find((s) => s.id !== tildeId && (s.machine ?? null) === (r.machine ?? null) && s.folder === r.folder);
    const placeName = (r: Row) => places.find((p) => p.id === inFolder(r)?.id)?.name ?? r.list ?? "";
    const spaceIds = new Set(spaces.map((s) => s.id));
    const placeOf = (r: Row) => (spaceIds.has(r.space) ? r.space : inFolder(r)?.id ?? "");
    // Old completed tasks may be off the screen while their artifacts are still kept.
    const artifactTaskSpaces = new Map<string, string>();
    for (const r of rows) {
      if (r.ref && r.folder && spaceIds.has(r.space)) {
        artifactTaskSpaces.set(artifactTaskKey(r.machine ?? null, r.folder, r.ref), r.space);
      }
    }
    // SHEP-325: the spaces working in its folder on its machine: their Tasks list it too (the window's rule, core inSpace)
    const folderSpaces = (r: Row) => (r.folder ? spaces.filter((s) => (s.machine ?? null) === (r.machine ?? null) && s.folder === r.folder).map((s) => s.id) : []);

    const places: Place[] = spaces.map((s) => {
      const key = placeKey(s.id);
      if (s.assistant) chats.set(key, s.assistant);
      const shortHome = (p: string | null | undefined) => (!p ? "" : s.machine ? p : p === HOME ? "~" : p.startsWith(HOME + "/") ? `~${p.slice(HOME.length)}` : p);
      const ak: any = s.assistant ? (this as any).terminalsOf?.(s.assistant) : null;
      const name = spaceName(s, { home: s.machine ? null : HOME, repo: s.git?.name ?? null });
      // what 3.0's pane header says under it: "Assistant · Claude Code" (just "Assistant" until it has started), and the
      // folder it works in, home shortened to ~
      const kind = s.assistant ? kindOfTerm((this as any).terminalsOf?.(s.assistant)) : null;
      const header = `Assistant${kind ? ` · ${CLI_NAMES[kind] ?? kind}` : ""}`;
      // its folder with its own machine's home as ~ (another machine's home by its usual place, never this one's)
      const where = s.machine ? SPc.tilde(s.folder) : s.folder === HOME ? "~" : s.folder.startsWith(HOME + "/") ? `~${s.folder.slice(HOME.length)}` : s.folder;
      // the folder the header shows, as the window's (mods/pane-chat): where its Assistant works now, home as ~ (another
      // machine's too, as its own window shows it); the space's folder until it has one
      const live = ak?.foreground?.cwd ?? ak?.cwd;
      const cwd = live ? (s.machine ? SPc.tilde(live) : shortHome(live)) : null;
      return { id: s.id, name, ...(!s.name || s.name === "~" ? { unnamed: true } : {}), ...(s.icon ? { emoji: s.icon } : {}),...(s.git ? { git: s.git.linked ? "linked" : "main", repo: s.git.repo, gitName: s.git.name, branch: s.git.branch ?? null } : {}), ...(s.git?.linked ? { worktree: true } : {}), machine: s.machine ?? host, level: 0, status: AGENT[s.assistantStatus] ?? "idle", chat: key, header, where, folder: s.folder, ...(cwd ? { cwd } : {}), store: artifactStore(s as any), ...((s as any).changedAt ? { changedAt: (s as any).changedAt } : {}), ...((a) => (a ? { agent: a } : {}))(this.placeAgent(s, key)) };
    });

    // every agent's own helper agents (SHEP-54): their chats open by t:<address>
    for (const k of (this as any).terminalsAll?.() ?? []) if (isHelper(k)) chats.set(`t:${k.address}`, k.address);
    this.tasks = new Map(rows.map((r) => [taskId(r), { ref: r.ref, folder: r.folder, machine: r.machine ?? null, key: `${r.slug}#${r.id}`, pin: r.key,
      where: { folder: r.worktree, machine: r.machine ?? null, base: r.base, start: r.start, branch: r.branch, pr: r.pr } }]));
    const tasks: Task[] = rows.filter((r) => r.section !== "done" || (r.done_at && Date.now() - r.done_at < 7 * 86400000)).map((r) => {
      const id = taskId(r);
      const queued = r.worker ? this.queued?.(r.worker)?.length ?? 0 : 0;
      if (r.worker) chats.set(`${id}/worker`, r.worker);
      else if (r.lastLog) chats.set(`${id}/worker`, `log:${r.machine ?? ""}|${r.lastLog.kind}|${r.lastLog.path}`);
      const t: Task = {
        id, name: r.title, status: SECTION[r.section] ?? "todo", place: placeOf(r), listName: placeName(r), age: r.started ? ago(r.started, false) : "",
        state: r.section, on: r.machine ?? host, created: "", ...(r.folder ? { taskFolder: r.folder } : {}),
        ...(queued ? { queuedQuestions: queued } : {}),
        // SHEP-325: where it works (its list: the repo's or folder's name), the space that asked for it, and the other
        // spaces whose Tasks hold it
        ...(r.folder ? { work: { name: r.list || base(r.folder) || r.folder, folder: r.folder, repo: r.kind === "repo",
          short: r.machine ? SPc.tilde(r.folder) : r.folder === HOME ? "~" : r.folder.startsWith(HOME + "/") ? `~${r.folder.slice(HOME.length)}` : r.folder } } : {}),
        ...(spaceIds.has(r.space) ? { asked: r.space } : {}),
        ...((also) => (also.length ? { also } : {}))(folderSpaces(r).filter((id) => id !== placeOf(r))),
        // its latest news (ms), as Jump orders tasks newest first
        at: Math.max(0, ...[r.done_at, r.ready_at, r.started].filter((x: unknown): x is number => typeof x === "number")),
        ...(r.sub ? { sub: r.sub } : {}),
        // its worker's own helper agents (SHEP-54), named in its detail's header; each one's row is over its chat's box
        ...(r.subagents?.length ? { subagents: r.subagents.map((x: any) => ({ chat: `t:${x.address}`, title: x.title, status: x.status, at: x.at, ...(x.ended ? { ended: x.ended } : {}) })) } : {}),
        // the minutes left under a Working row's dot, as the window writes them (core/tasks.js leftOf: "6m", "<1m", "2h")
        ...(r.left ? { left: r.left } : {}),
        ...(r.scheduled_for ? { startsAt: r.scheduled_for } : {}),
        ...(r.done_at ? { doneAt: r.done_at } : {}),
        // it ran (an agent once started): never "hasn't started", its summary when its chat is gone (SHEP-26)
        ...(r.started ? { started: r.started } : {}), ...(r.summary ? { summary: r.summary } : {}), ...(r.details ? { details: r.details } : {}),
        ...(r.pr ? { pr: { number: r.pr.number, url: r.pr.url, ...(["running", "failed", "passed"].includes(r.pr.checks) ? { checks: r.pr.checks } : {}), ...(r.pr.closed ? { closed: true } : {}) } } : {}),
        ...(r.worktree && r.folder && r.worktree !== r.folder ? { worktree: true } : {}),
        ...(r.branch ? { branch: r.branch } : {}), ...(r.base ? { base: r.base } : {}),
        // its Artifacts tab (SHEP-60): its proof first, then newest first; its chat logs as the fallback (this machine's)
        ...((arts) => (arts.length ? { artifacts: arts } : {}))(taskArtifacts(this.rawArts, { ref: r.ref, folder: r.folder, machine: r.machine ?? null, agents: r.agents, proof: r.proof },
          r.machine ? [] : (r.logs ?? []).flatMap((p: string) => this.taskLogs?.ids(p) ?? []))),
        ...(r.proof ? { proof: r.proof } : {}),
        ...(r.review ? { review: r.review } : {}),
        ...(r.reviewerNotice ? { reviewerNotice: r.reviewerNotice } : {}),
        // the task's browser (agent-browser), relayed for this machine's tasks
        ...(r.machine ? { browser: { ready: false, hint: `This task runs on ${r.machine}. Its browser can be watched only on that machine for now.` } } : { browser: { ready: true } }),
        ...(r.pinned ? { pinned: 1 } : {}),
        ...(r.archived ? { archived: r.done_at ?? 1 } : {}),
        // what its agent last said, as the window's task header (mods/chat/panel.js reportLine): working, its words (a
        // provider retry's line first) and minutes left; needing you, frozen with the % it stopped at
        ...(r.said ? { report: { msg: r.section === "working" && r.why ? r.why : r.said.text, ...(r.said.done != null ? { progress: r.said.done } : {}),
          ...(r.said.left != null && !r.said.paused ? { eta: r.said.left } : {}), ...(r.said.paused ? { paused: true } : {}) } }
          : r.section === "working" && r.why ? { report: { msg: r.why, ...(r.pct != null ? { progress: r.pct } : {}) } } : {}),
        ...(r.worker ? { agent: { chat: `${id}/worker`, role: "worker", cli: "claude", settings: this.terminalAgent(r.worker, r.machine ?? null), status: r.section === "needs" ? "need" : "work", running: true, age: "", note: "" } } : {}),
        ...(!r.worker && r.lastLog ? { agent: { chat: `${id}/worker`, role: "worker", cli: r.lastLog.kind, status: "idle", running: false, age: "", note: "" } } : {}),
      };
      return t;
    });

    const needs: Need[] = [
      ...rows.filter((r) => r.section === "needs" && !r.archived).map((r) => ({
        id: "attention", chat: `${taskId(r)}/worker`, place: placeOf(r), task: taskId(r), at: r.started ?? Date.now(), text: r.sub ?? "",
        ...(r.needs !== "asks" ? { assistantFirst: true as const } : {}),
      })),
      ...spaces.filter((s) => ["blocked", "stopped"].includes(s.assistantStatus)).map((s) => ({ id: "attention", chat: placeKey(s.id), place: s.id, at: Date.now(), text: s.assistantStatus === "stopped" ? "Stopped" : "Waits for you" })),
    ];

    // hook asks waiting on the person: each a Need with its card
    const keyOf = new Map([...chats].map(([k, a]) => [a, k]));
    for (const [addr, key] of keyOf) {
      const task = key.endsWith("/worker") ? tasks.find((x) => x.id === key.slice(0, -7)) : undefined;
      if (task?.archived || task?.status === "done") continue;
      const place = task?.place ?? places.find((p) => p.chat === key)?.id;
      if (place === undefined) continue;
      for (const q of this.queued?.(addr) ?? []) {
        const question = queuedQuestion(q, key);
        needs.push({ id: question.id, chat: key, place, ...(task ? { task: task.id } : {}), at: q.at, question });
      }
    }
    for (const a of this.asks?.open.values() ?? []) {
      const key = keyOf.get(a.terminal);
      if (!key) continue;
      const task = key.endsWith("/worker") ? key.slice(0, -7) : undefined;
      const place = task ? tasks.find((x) => x.id === task)?.place ?? "" : places.find((p) => p.chat === key)?.id ?? "";
      needs.push({ id: a.id, chat: key, place, ...(task ? { task } : {}), at: a.at, question: this.question(a, key) });
    }

    for (const a of this.secrets?.asks() ?? []) {
      const key = keyOf.get(this.asker(a.address, (x) => keyOf.has(x)));
      if (!key) continue;
      const task = key.endsWith("/worker") ? key.slice(0, -7) : undefined;
      const place = task ? tasks.find((x) => x.id === task)?.place ?? "" : places.find((p) => p.chat === key)?.id ?? "";
      needs.push({ id: a.id, chat: key, place, ...(task ? { task } : {}), at: a.at, secret: this.secretAsk(a) });
    }

    const startup = new Map<string, Need & { question: Question }>();
    for (const card of (this as any).watch?.openCards?.() ?? []) {
      const w = this.trustWho(card.addr, chats);
      if (!w) continue;
      const place = w.task ? tasks.find((x) => x.id === w.task)?.place ?? "" : places.find((p) => p.chat === w.chat)?.id ?? "";
      const question = this.screenQuestion(card, w.chat, undefined, chats.get(w.chat) === card.addr ? undefined : `t:${card.addr}`);
      const need = { id: card.id, chat: w.chat, place, ...(w.task ? { task: w.task } : {}), at: card.opened, question };
      needs.push(need);
      if (w.task) startup.set(w.task, need);
    }

    for (const card of this.loginWatch()?.needs() ?? []) {
      const w = this.trustWho(card.addr, chats);
      if (!w) continue;
      const place = w.task ? tasks.find((x) => x.id === w.task)?.place ?? "" : places.find((p) => p.chat === w.chat)?.id ?? "";
      const need = { id: card.id, chat: w.chat, place, ...(w.task ? { task: w.task } : {}), at: card.opened, question: this.loginQuestion(card, w.chat, undefined, chats.get(w.chat) ?? null) };
      needs.push(need);
      if (w.task) startup.set(w.task, need);
    }

    for (const task of tasks) {
      const need = startup.get(task.id);
      if (!need || task.archived || !["working", "ready", "needs"].includes(task.state ?? "")) continue;
      task.state = "needs";
      task.status = SECTION.needs;
      task.sub = need.question.title;
      task.needsAt = need.at;
      delete task.left;
      if (task.report) task.report = { msg: task.sub, progress: task.report.progress, paused: true };
      if (task.agent) task.agent.status = "need";
    }

    // 'attention' is an agent waiting with no card: one whose chat has a card (its question, a secret) needs you once,
    // not twice (one toast, one alert, one in the counts)
    const carded = new Set(needs.filter((x) => x.id !== "attention" && !x.question?.queued).map((x) => x.chat));
    for (let i = needs.length - 1; i >= 0; i--) if (needs[i].id === "attention" && carded.has(needs[i].chat)) needs.splice(i, 1);

    // the groups (shared "spaces-chat" sections)
    const sections: Section[] = [
      ...input.sections.map((x: any) => ({ id: `s:${x.id}`, name: x.name, ...(x.icon ? { emoji: x.icon } : {}), machine: x.machine ?? host, spaces: x.spaces ?? [] })),
    ];

    const { last, read } = unreadMarks(spaces, placeKey);


    this.chats = chats;
    this.last = {
      terminalTransport: "core", name: "Shepherdr", host, user: input.user, places, machines, tasks, automations: automationsBySpace(input.automations ?? [], spaces, (s) => places.find((p) => p.id === s.id)?.name ?? s.name), asks: {}, needs, settings: input.settings ?? [],
      artifacts: this.rawArts.map((a) => {
        const taskSpace = a.task ? artifactTaskSpaces.get(artifactTaskKey(a.machine ?? null, a.folder, a.task)) : undefined;
        return artifactOf(a, spaces, (addr) => {
          const k = kindOfTerm((this as any).terminalsOf?.(addr));
          return k ? CLI_NAMES[k] ?? k : null;
        }, taskSpace);
      }),
      sections, last, read, off: input.offPlugins ?? [],
    };
    return this.last;
  }

  /** An Assistant's tasks' workers (its space's tasks with an agent), by the Assistant's address: [{ addr, ref }]. */
  workersOf(addr: string) {
    const key = [...this.chats].find(([k, a]) => a === addr && k.startsWith("p:"))?.[0];
    if (!key) return [];
    const space = key.slice(2).replace(":", "/");
    return this.rows.filter((r) => r.space === space && r.worker && r.ref).map((r) => ({ addr: r.worker as string, ref: r.ref as string }));
  }

  /** What the person asked an Assistant started from its chat (the window's data/chat-first/<slot>.txt), else null. */
  private firsts = new Map<string, { at: number; text: string | null }>();
  firstTask(t: any, addr?: string | null) {
    const safe = (s: string) => String(s).replace(/[^\w.-]/g, "_");
    const names = firstKeys({ labels: t?.labels, addr }).map((n: string) => join(appHome(), "data", "chat-first", `${safe(n)}.txt`));
    for (const f of names) {
      const was = this.firsts.get(f);
      if (was && Date.now() - was.at < 10_000) { if (was.text) return was.text; continue; }
      let text: string | null = null;
      try { text = readFileSync(f, "utf8"); } catch {}
      this.firsts.set(f, { at: Date.now(), text });
      if (text) return text;
    }
    return null;
  }

  /** Whose an agent at a start screen is (#1441): its chat, and its task when it is a task's worker (worker: true) or
   *  that worker's helper (a reviewer); null when it is no chat's. */
  trustWho(addr: string, chats = this.chats): { chat: string; task?: string; worker?: boolean } | null {
    const row = this.rows.find((r) => r.worker === addr);
    if (row) return { chat: `${taskId(row)}/worker`, task: taskId(row), worker: true };
    const k = (this as any).terminalsOf?.(addr);
    const parent = k && isHelper(k) ? parentAddr(k) : null;
    const of = parent ? this.rows.find((r) => r.worker === parent) : null;
    if (of) return { chat: `${taskId(of)}/worker`, task: taskId(of) };
    const key = [...chats].find(([, a]) => a === addr)?.[0];
    return key ? { chat: key } : null;
  }

  loginWatch(): SignInWatch | undefined { return (this as any).watch?.login; }

  /** An agent that needs signing in, as a card that says what to run in its own terminal (no taps sign in). */
  private loginQuestion(card: SignInCard, key: string, by?: Question["by"], address = this.addrOf(key)): Question {
    const { title, how } = signInWords(card.need);
    const terminal = address === card.addr ? key : `t:${card.addr}`;
    return { id: card.id, to: key, title, kind: "Question", choices: card.choices ?? [], ...(by ? { by } : {}),
      login: { ...card.need, how: card.choices ? "Choose how to sign in from its terminal." : how, terminal } };
  }

  /** Show what the CLI asks and open the exact terminal where the person can answer. */
  screenQuestion(c: any, key: string, by?: Question["by"], terminalChat?: string): Question {
    const trust = trustOf(c);
    const choices = (c.choices ?? []).map((x: any) => ({ label: x.label, ...(x.description ? { description: x.description } : {}) }));
    const common = { id: c.id, kind: "Question" as const, to: key, press: true, choices, ...(by ? { by } : {}), ...(terminalChat ? { terminalChat } : {}) };
    if (trust) {
      return { ...common, title: TRUST.title,
        trust: { cli: c.cli, ...(trust.folder ? { folder: trust.folder } : {}), waits: TRUST.waits(c.cli, trust.folder), allows: TRUST.allows } };
    }
    const hooks = c.cli === "Codex" && /^\s*Hooks need review\s*$/m.test(c.all);
    return { ...common, title: hooks ? "Hooks need review" : c.dialog ? SCREEN.dialog(c.cli) : SCREEN.title(c.cli), ...(c.words ? { screen: c.words } : {}) };
  }

  /** A followed conversation (core/chat-reader.js) as 2.1's Chat. A run of tool calls (3.0's tools row) is 2.1's turn
   *  rows: the first three, then "N more" (activity()). */
  chat(key: string, reader: any, t: any): Chat {
    const messages: Message[] = [];
    let at = 0;
    const items: any[] = reader.conv?.items ?? [];
    const machine = reader.machine ?? null;
    const term = (a: string) => (this as any).terminalsOf?.(a) ?? null;
    // an Assistant's chat: its space's tasks (as the window's newsLines(): Herdr's news in place, a start, ready or done
    // it never said from the task's own record), and their workers, by address, for who sent a message
    const space = key.startsWith("p:") ? key.slice(2).replace(":", "/") : null;
    const spaceRows = space ? this.rows.filter((r) => r.space === space && r.ref) : [];
    // SHEP-322: a task's agent goes by its task's title
    const workerOf = new Map<string, string>(this.rows.filter((r) => r.worker).map((r) => [r.worker, r.title || "Task"]));
    // here: this machine's name in herdr-core (another machine's agent writes ours as "<here>/t75")
    const here = (this as any).coreName?.() ?? null;
    const sender = (from: string, text: string) => senderName(from, text, { find: term, machine, taskOf: (a: string) => workerOf.get(a) ?? null, here, machineName: (m: string) => this.machineNames.get(m) ?? null });
    // agent to agent as a group chat (SHEP-27): who sent a message (another Assistant by its machine and space), and
    // who this chat's own agent is when it sends one ("Assistant → SHEP-4")
    const taskLabel = String(t?.labels?.["shepherdr.task"] ?? "");
    const peers = { machineName: (m: string) => this.machineNames.get(m) ?? null, here: machine ?? here };
    // a reply or a fix the chat's agent sent a task, by its id ("4", "#4", "SHOP-4"): that task's title
    const taskTitle = (id: string) => {
      const v = String(id ?? "").replace(/^#/, "").toLowerCase();
      const is = (r: any) => String(r.ref ?? "").toLowerCase() === v || String(r.id ?? "") === v;
      return (spaceRows.find(is) ?? this.rows.find(is))?.title ?? null;
    };
    const self = selfName({ assistant: key.startsWith("p:"), task: taskLabel ? workerOf.get(this.chats.get(key) ?? "") ?? (/^[a-z]+-\d+$/i.test(taskLabel) ? "Task" : null) : null, kind: reader.kind });
    const news = space ? newsTimeline(items, new Map(spaceRows.map((r) => [r.ref, { ...r, status: r.section }])), { start: reader.start }) : [];
    const newsLine = (e: any): Message => {
      const task = machine ? `${machine}:${e.ref}` : e.ref;
      return { id: e.id, who: "agent", at: e.at, news: { task, ref: e.ref, event: e.event, mark: e.mark, what: e.what, text: e.text, ...(e.live ? { live: true } : {}), ...(e.accept ? { accept: true } : {}) } };
    };
    const inline = new Map(news.filter((e: any) => !e.made).map((e: any) => [e.id, e]));
    const made = news.filter((e: any) => e.made);
    let mi = 0;
    // which artifact each publish made (core/chat-view.js resolveArtifacts, as the window's chat)
    const arts = resolveArtifacts(items, this.rawArts.filter((a: any) => (a.machine ?? null) === machine), String(reader.addr ?? "").split("/").pop());
    // a task's chat: its brief is its first message (SHEP-330), read once its log has it (a finished task's log too,
    // whose terminal is gone)
    const taskRow = this.taskRowOf(key);
    const template = t?.template ?? null, task = Boolean(t?.labels?.["shepherdr.task"]) || !!taskRow;
    let briefShown = false;
    const mentionable = this.tasksFor(key);
    const own = this.chats.get(key);
    // what pages sent it, known again in the log: the page's id comes back on it
    const sends = (own && this.sends.get(own)) || [], takenSends = new Set<string>();
    const asking = !!own && (this.asks?.of(own) ?? []).some((a: any) => a.words?.kind === "questions");
    // Codex's own questions (request_user_input) waiting on its screen: a card that answers them there (SHEP-91), at
    // the end, in place of its "Asked you" box
    const codexAsk = reader.kind === "codex" && t?.status?.state === "blocked"
      ? [...items].reverse().find((x: any) => x.kind === "ask") : null;
    const codexCard = codexAsk && !codexAsk.closed && codexAsk.questions?.length ? codexAsk : null;
    const queued = new Set<string>(own && !reader.pinned ? (this.queued?.(own) ?? []).map((q) => q.id) : []);
    // an Assistant started from its chat with the person's words: what they asked (data/chat-first, as the window's)
    // the session's first message: the first user item (core/chat-view.js firstUser)
    const fi = firstUser(items);
    // the calls shepherdr-mcp kept of tools with a view (MCP Apps), for this chat's MCP steps (main sets mcpCalls)
    // (an agent on another machine: the calls its gateway kept there, read over the machine link, mcp/remote.ts)
    const mcpCalls: any[] = (machine ? (this as any).mcpCallsOn?.(machine) : (this as any).mcpCalls?.()) ?? [];
    const takenCalls = new Set<string>();
    const ownTerm = String(reader.addr ?? "").split("/").pop() || null;
    const ft = reader.start === 0 && fi >= 0 ? this.firstTask(t, own)?.trim() : null;
    for (const [i, raw] of items.entries()) {
      let x = raw;
      if (x.at) at = x.at;
      while (mi < made.length && x.at && made[mi].at < x.at) messages.push(newsLine(made[mi++]));
      const reactions = reactionsOf(reader.conv?.reactions?.get(x.id));
      // the template's part a quiet "New session" row, the person's words their own message
      const first = i === fi && !!ft && x.kind === "user" && String(x.text ?? "").trim().endsWith(ft);
      if (first) {
        const body = String(x.text).trim().slice(0, -ft!.length).trim();
        if (body) messages.push({ id: `${x.id}:b`, who: "you", at: x.at, text: body, brief: { label: "New session" } });
        x = { ...x, text: ft };
      }
      // not typed by the person: a launch brief or another agent's message, as one quiet row
      const brief = x.kind === "user" && !first ? briefLabel(x, i, { start: reader.start, template, task, sender, ...peers, first: fi }) : null;
      if (brief === "Task brief" && taskRow) {
        messages.push(this.briefMessage(taskRow, x.id, "read", String(x.text ?? ""), x.at));
        briefShown = true;
      } else if (brief) {
        const restart = /^<restart>/.test(x.text ?? "");
        // another agent's message: its row says who sent it, opening to its words and the files it came with
        const from = x.from ? fromName(x, sender, peers) : null;
        const files = (x.paths ?? []).map((f: string) => f.split("/").pop());
        messages.push({ id: x.id, who: "you", at: x.at, text: restart ? x.text.replace(/<\/?restart>/g, "") : x.from ? unsigned(x.text) : x.text, brief: { label: brief, ...(restart ? { bare: true } : {}), ...(from ? { from } : {}) },
          ...(from ? { relay: { dir: "from", name: from, ...(files.length ? { files } : {}) } } : {}) } as Message);
      } else if (x.kind === "user" && (x.text || x.paths?.length || x.images)) {
        const sentCid = sends.length && !x.from ? sentAs(sends, x, takenSends) : undefined;
        // several sent in a row that the agent got as one: each shows as sent, on its own, with its id
        const parts = !sentCid && sends.length > 1 && !x.from && !x.replyTo ? sentParts(sends, x, takenSends) : undefined;
        if (parts) {
          parts.forEach((p, n) => messages.push({ id: n ? `${x.id}:c${n}` : x.id, who: "you", text: p.text, at: x.at, cid: p.cid, ...(n ? {} : reactions) } as Message));
          continue;
        }
        const cid = sentCid ? { cid: sentCid } : {};
        // the tasks it mentions, as chips under it (core/send.js: the same matching as the window's)
        // one picked with @ already draws as a chip in its words (core/mentions.js): not again under them
        const inline = new Set((MEc as any).split(x.text ?? "").filter((p: any) => p.task).map((p: any) => p.task.ref.toLowerCase()));
        const chips = x.text ? mentionedIn(x.text, mentionable).filter((r: any) => !inline.has(String(r.ref ?? "").toLowerCase())) : [];
        const mentions = chips.length ? { mentions: chips.map((r: any) => ({ task: machine ? `${machine}:${r.ref}` : r.ref, ref: r.ref ?? `#${r.id}`, title: r.title })) } : {};
        // what it replies to: the message it names, which a press on its line brings into view (the window's goTo)
        const to = x.replyTo && !x.replyTask ? items.slice(0, i).reverse().find((y: any) => (y.kind === "user" || y.kind === "agent") && y.text && names(y.text, String(x.replyTo).slice(0, 60))) : null;
        if (x.text) messages.push({ id: x.id, who: "you", text: x.text, at: x.at, ...cid, ...(x.replyTo ? { reply: x.replyTask ? { text: x.replyTo, task: String(x.replyTask) } : { text: x.replyTo, ...(to ? { id: to.id, who: to.kind === "user" ? "you" : "agent" } : {}) } } : {}), ...reactions, ...mentions } as Message);
        // the images sent with it, under its words as the window shows them; only files a chat names are ever served
        // (fileOf)
        for (const [n, path] of (x.paths ?? []).entries()) {
          (this.files.get(key) ?? this.files.set(key, new Set()).get(key)!).add(path);
          messages.push({ id: `${x.id}:f${n}`, who: "you", at: x.at, ...cid, file: { name: path.split("/").pop() ?? "image", path } } as Message);
        }
        // images Claude Code didn't say the source of: how many, as the window's paperclip line
        const unseen = (x.images ?? 0) - (x.paths?.length ?? 0);
        if (unseen > 0) messages.push({ id: `${x.id}:n`, who: "you", at: x.at, ...cid, images: unseen } as Message);
      }
      else if (x.kind === "sent" && x.text) {
        // a message it sent another agent: "Assistant → SHEP-4", a quiet row that opens to its words
        const to = sentTo(x, (a: string) => sender(a, ""), taskTitle);
        messages.push({ id: x.id, who: "agent", at: x.at, text: unsigned(x.text), brief: { label: `Message to ${to}`, from: self, to },
          relay: { dir: "to", name: to, how: x.how, ...(x.state ? { state: x.state } : {}), ...(x.why ? { why: x.why } : {}) } } as Message);
      }
      else if (x.kind === "agent" && x.text) {
        // the pictures and videos it put in its words (core/chat-view.js mediaIn), each right under them as a file of
        // its own, as the person's are; only files a chat names are ever served (fileOf)
        const md = (CV as any).mediaIn(x.text, { cwd: t?.foreground?.cwd ?? t?.cwd ?? null, home: machine ? null : HOME }) as { text: string; media: { path: string; name: string; alt: string }[] };
        // the suggested replies it ends with (SHEP-186): bubbles above the box until the person writes or it replies
        // again (suggest: the first, for an older page)
        const sg: string[] | undefined = x.suggests?.length ? x.suggests : undefined;
        if (md.text || !md.media.length) messages.push({ id: x.id, who: "agent", text: md.text || x.text, at: x.at, ...reactions, ...(sg ? { suggest: sg[0], suggests: sg } : {}) });
        for (const [n, m] of md.media.entries()) {
          (this.files.get(key) ?? this.files.set(key, new Set()).get(key)!).add(m.path);
          messages.push({ id: `${x.id}:m${n}`, who: "agent", at: x.at, file: { name: m.name, path: m.path, ...(m.alt ? { alt: m.alt } : {}) }, ...(md.text || n ? {} : reactions) } as Message);
        }
      }
      else if (x.kind === "command" && x.text) {
        // a `!` command the person ran in the agent's shell: its row, with its state and what it printed; the page's
        // send of it known again by its words
        const text = `!${x.text}`;
        const sentCid = sends.length ? sentAs(sends, { text, at: x.at }, takenSends) : undefined;
        messages.push({ id: x.id, who: "you", at: x.at, text, ...(sentCid ? { cid: sentCid } : {}), command: { state: x.state, ...(x.out ? { out: x.out } : {}) } } as Message);
      }
      else if (x.kind === "error" && x.text) messages.push({ id: x.id, who: "agent", text: x.text, at: x.at, error: true });
      // a recap of what happened (the CLI's own, or the answer to the Recap ask), and a CLI's heads-up: quiet rows
      else if ((x.kind === "recap" || x.kind === "heads") && x.text) messages.push({ id: x.id, who: "agent", text: x.text, at: x.at, recap: x.kind === "heads" ? "heads" : "recap" } as Message);
      // its own question asked now shows as its card (at the end), in place of its "Asked you" box, as the window's
      else if (x.kind === "ask" && !x.closed && (asking || x === codexCard)) continue;
      else if (x.kind === "ask" && x.text) messages.push({ id: x.id, who: "agent", text: x.text, at: x.at, asked: x.closed === "answered" ? "answered" : x.closed ? "dismissed" : "open" });
      else if (x.kind === "async-ask") messages.push({ id: queuedQuestionId(x), who: "agent", at: x.at,
        ...(queued.has(x.id) && !x.closed ? { question: queuedQuestion(x, key) } : { text: x.text, asked: x.closed === "answered" ? "answered" : "dismissed" }) });
      else if (x.kind === "news" && x.ref) {
        // a task's news line in its Assistant's chat (<shepherdr-news task=… event=…>), as it was said
        const e = inline.get(x.id);
        if (e) messages.push(newsLine(e));
      // (kind "pilot": an older log's Autopilot wake, which no chat shows)
      } else if (x.kind === "app") {
        // a call to an MCP tool: its view, when shepherdr-mcp kept the call (service/mcp-apps.ts)
        const id = mcpCalls.length ? matchCall(mcpCalls, { server: x.server, tool: x.tool, input: x.input, at: x.at ?? 0 }, machine ? null : ownTerm, takenCalls) : null;
        if (id) {
          takenCalls.add(id);
          messages.push({ id: x.id, who: "agent", at: x.at, app: { id, server: x.server, tool: x.tool, ...(machine ? { machine } : {}) } });
        }
      } else if (x.kind === "artifact") {
        // a publish: its card (the latest of it) or line, as the artifacts plugin draws it; a quiet line while the
        // registry doesn't list it yet
        const r = arts.get(x.id);
        if (r) messages.push({ id: x.id, who: "agent", at: x.at, artifact: { id: r.id, v: r.v } });
        else if (Date.now() - (x.at ?? 0) < 180000) messages.push({ id: x.id, who: "agent", at: x.at, publishing: true });
      } else if (x.kind === "tools" && x.steps?.length) {
        // 3.0's tools row: one quiet line ("Ran a command"), opening to each step's line and what it printed
        // a call that only sent another agent a message is that message's own row, not a command here too
        const steps = x.steps.filter((s: any) => !s.relay);
        if (!steps.length) continue;
        const rows = steps.map(stepRow);
        messages.push({ id: x.id, who: "agent", at, activity: { id: x.id, at, end: at, rows, steps: steps.length, summary: summary(steps) } });
      }
    }
    while (mi < made.length) messages.push(newsLine(made[mi++]));
    // its agent started but its log doesn't have the brief yet (still opening, or not found): the brief, sent. Not when
    // the log has a conversation that starts elsewhere (a later page, a restart, a handoff).
    const said = items.some((x: any) => ["user", "agent", "tools", "sent", "ask", "artifact"].includes(x.kind));
    if (taskRow && !briefShown && !said && !reader.start) messages.unshift(this.briefMessage(taskRow, `brief:${taskId(taskRow)}`, "sent"));
    const addr = this.chats.get(key);
    // what was typed while it works, waiting in its CLI's queue until it takes it (at its next step): shown at once,
    // quietly; one a page sent comes back with its id and files
    const busy = t?.status?.state === "working" || t?.status?.state === "blocked";
    for (const q of busy ? reader.conv?.queued?.() ?? [] : []) {
      const words = (v: string) => v.replace(/\s+/g, " ").trim();
      const s = (this.sends.get(addr ?? "") ?? []).find((x) => words(x.text) === words(q.text) && x.at <= q.at + 5000 && q.at - x.at < 10 * 60_000);
      const mark = { who: "you" as const, at: q.at, waiting: true, waitsFor: "queue" as const, ...(s ? { cid: s.cid } : {}) };
      // several sent in a row, queued as one: each waits on its own
      const parts = !s && q.text && !q.images ? sentParts(this.sends.get(addr ?? "") ?? [], q, new Set()) : undefined;
      if (parts) {
        parts.forEach((p, n) => messages.push({ id: n ? `${q.id}:c${n}` : q.id, text: p.text, ...mark, cid: p.cid } as Message));
        continue;
      }
      if (q.text) messages.push({ id: q.id, text: q.text, ...mark } as Message);
      for (const [n, path] of (s?.files ?? []).entries()) messages.push({ id: `${q.id}:f${n}`, file: { name: path.split("/").pop() ?? "image", path }, ...mark } as Message);
      if (!s && q.images) messages.push({ id: `${q.id}:n`, images: q.images, ...mark } as Message);
    }
    // A voice answer is a small, shared marker, so every copy of the task's chat shows how it was answered.
    const voiceAnswers = this.shared?.value("voice.answers");
    for (const v of Array.isArray(voiceAnswers) ? voiceAnswers : []) {
      if (!v || typeof v.chat !== "string" || typeof v.text !== "string") continue;
      const row = this.rows.find((r) => `${taskId(r)}/worker` === v.chat);
      const home = SPc.everythingOf(this.spaceList, HOME)?.id;
      const rowSpace = row?.space || this.spaceList.find((s) => (s.machine ?? null) === (row?.machine ?? null) && s.folder === row?.folder)?.id;
      if (key === v.chat || (space && row && (rowSpace === space || home === space))) {
        const answer: Message = { id: `voice-answer:${v.id}`, who: "you", text: v.text, at: v.at, byVoice: true };
        const next = messages.findIndex((m) => typeof m.at === "number" && m.at > v.at);
        messages.splice(next < 0 ? messages.length : next, 0, answer);
      }
    }
    // what the agent asks now, as cards where they were asked (placeByTime below)
    const cardsFrom = messages.length;
    for (const a of addr ? this.asks?.of(addr) ?? [] : []) messages.push({ id: `ask:${a.id}`, who: "agent", at: a.at, question: this.question(a, key) });
    if (codexCard) messages.push({ id: `ask:cq:${codexCard.id}`, who: "agent", at: codexCard.at ?? Date.now(), question: codexQuestion(codexCard, key) });
    const kidsOf = addr ? new Set(subagentsOf((this as any).terminalsAll?.() ?? [], addr).map((k: any) => k.address)) : new Set();
    for (const a of (this.secrets?.asks() ?? []).filter((x) => x.address === addr || kidsOf.has(x.address))) messages.push({ id: a.id, who: "agent", at: a.at, secret: this.secretAsk(a) } as Message);
    // asks that closed, as the window's quiet lines ("✓ Run: npm test · Allowed in the chat"); a question's own line is
    // its "Asked you" box, from the log
    const watch = (this as any).watch;
    const quiet = (id: string, at: number, text: string): Message => ({ id, who: "agent", at, ended: text });
    if (addr) for (const e of (this.asks as any)?.endsOf?.(addr) ?? []) if (e.kind !== "questions") messages.push(quiet(`ae:${e.id}`, e.at, `${e.title} · ${e.how}`));
    // secret asks that closed: kept or declined by the person, else "No longer needed" (withdrawn, agent gone, task finished)
    if (addr) for (const e of this.secrets?.endsOf?.(addr) ?? []) messages.push(quiet(`ae:${e.id}`, e.at, `A secret: ${e.name} · ${e.how}`));
    // its start screens (core/screens.js): an open one as its card, the rest a line saying how they went
    const screens = (who: string, ref: string | null, by?: { ref: string; title: string; chat: string }) => {
      for (const c of watch?.cardsOf?.(who) ?? []) {
        if (c.state === "open") messages.push({ id: `card:${c.id}`, who: "agent", at: c.opened, question: this.screenQuestion(c, key, by) });
        else messages.push(quiet(`se:${c.id}`, c.opened, `${ref ? `${ref} · ` : ""}${SCREEN.ended(c.cli, c.how, c.dialog)}`));
      }
    };
    const signIn = (who: string, by?: Question["by"]) => {
      const card = this.loginWatch()?.card(who);
      if (card) messages.push({ id: `card:${card.addr}:login`, who: "agent", at: card.opened, question: this.loginQuestion(card, by?.chat ?? key, by) });
    };
    if (addr) { screens(addr, null); signIn(addr); }
    // A helper's start screen is also visible in its worker's chat.
    if (addr) for (const kid of subagentsOf((this as any).terminalsAll?.() ?? [], addr)) {
      signIn(kid.address);
      const c = watch?.openCard?.(kid.address);
      if (c) messages.push({ id: `card:${c.id}`, who: "agent", at: c.opened, question: this.screenQuestion(c, key, undefined, `t:${kid.address}`) });
    }
    // an Assistant's chat: its tasks' workers' asks on their own cards, headed by their task (one per task, its oldest),
    // their secrets, their start screens, and how each closed
    if (space) for (const r of spaceRows.filter((r) => r.worker)) {
      const by = { ref: r.ref, title: r.title, chat: `${taskId(r)}/worker` };
      const a = (this.asks?.of(r.worker) ?? []).sort((p: any, q: any) => p.at - q.at)[0];
      if (a) messages.push({ id: `ask:${a.id}`, who: "agent", at: a.at, question: { ...this.question(a, key), by } as any });
      else for (const s of (this.secrets?.asks() ?? []).filter((x) => x.address === r.worker)) messages.push({ id: s.id, who: "agent", at: s.at, secret: { ...this.secretAsk(s), by } } as Message);
      for (const e of this.secrets?.endsOf?.(r.worker) ?? []) messages.push(quiet(`ae:${e.id}`, e.at, `${r.title} · A secret: ${e.name} · ${e.how}`));
      // SHEP-322: by its title, never its key
      for (const e of (this.asks as any)?.endsOf?.(r.worker) ?? []) messages.push(quiet(`ae:${e.id}`, e.at, `${r.title} · ${e.title} · ${e.how}`));
      screens(r.worker, r.title, by);
      signIn(r.worker, by);
    }
    // a card never sticks to the end (SHEP-419): newer messages come under it
    const updates = !reader.pinned ? (this.agents as any)?.settingsEvents?.(key) ?? [] : [];
    const placed = placeByTime(messages.slice(0, cardsFrom), [...messages.slice(cardsFrom), ...updates]);
    messages.splice(0, messages.length, ...placed);
    const st = t?.status?.state ?? null;
    // the CLI's own subagents still at work, then its background shells and watchers, above the box (3.0: the helpers
    // list; core/bg-jobs.js)
    // first its own helper agents in herdr (SHEP-54: a reviewer it started as its hc child), each opening to its own chat
    const kids = addr ? subagentsOf((this as any).terminalsAll?.() ?? [], addr) : [];
    const jobs: Job[] = [
      // (one that ended keeps its row a while, done, but no longer opens: its log is found by its running process)
      ...kids.map((s: any) => ({ id: `c:${s.address}`, kind: "child" as const, title: s.title, at: s.at, ...(s.ended ? {} : { chat: `t:${s.address}` }), status: s.status, role: s.role, ...(s.cli ? { cli: s.cli } : {}), ...(s.ended ? { ended: s.ended } : {}) })),
      ...(reader.conv?.running?.() ?? []).map((h: any, i: number) => ({ id: `h${i}`, kind: "agent" as const, title: h.desc, at: h.at ?? Date.now() })),
      ...(reader.jobs?.() ?? []).map((j: any) => ({ id: `b:${j.id}`, kind: j.kind === "monitor" ? "monitor" as const : "shell" as const, title: j.label, at: j.at ?? Date.now(), command: j.cmd, stop: true, ...(j.path ? { more: "output" as const } : {}) })),
    ];
    // what it runs on, for the line under the box (core/agents.js: the window's model button says the same)
    let agent: any;
    try {
      // as the window's chat: the CLI's own settings fill what its arguments and log don't say (core/agents.js liveAgent)
      const kind = reader.kind ?? "claude";
      agent = this.agentNow(kind, t, reader.conv?.meta, machine, addr);
      if (agent.model) agent = { ...agent, runtime: { model: agent.model, modelLabel: agent.modelLabel, ...(agent.effort ? { effort: agent.effort } : {}), speed: agent.speed, source: "session", at: Date.now() } };
      // a newer version of its CLI (Update <agent>: service/agent-update.ts)
      const up = this.updates?.available(kind, t, reader.conv?.meta, machine);
      if (up) agent = { ...agent, update: up };
    } catch {}
    // the first row: the log's very start, or earlier pages to load as it scrolls up
    const head = reader.start === 0 ? { top: true } : reader.start ? { earlier: true } : {};
    // the window's lines over the box: what it does while it works (its log's call, else its CLI's status report:
    // core/chat-view.js, as the window's), only waiting (no spinner); asking in its terminal with no card here (Needs you)
    const report = CV.reportMsg(t);
    const cards = messages.some((m) => (m.question && !m.question.closed && !m.question.queued) || m.secret);
    const under = st === "working" ? { doing: CV.doingWords(reader.conv, report) ?? "", ...(reader.conv?.waiting ? { waits: true } : {}) }
      : st === "blocked" && !cards ? { blocked: report.replace(/^answer:\s*/i, "") } : {};
    // its turn is over but work of its own still runs in the background (core/send.js atRest): a quiet note under its
    // last message, never the typing sign
    const bgNote = st === "done" || st === "idle" ? CV.backgroundWords(t?.status?.bg) : null;
    // a note under the conversation (a lost session being started again: service/watch.ts)
    const note = addr ? watch?.notes?.get(addr)?.text : undefined;
    // instead of the conversation, the window's notice: still opening, not a chat agent, its log not found, ended
    const kind = kindOfTerm(t);
    const notice = (t && t.state !== "live") || note ? "ended" : !reader.conv && (reader.state === "finding" || reader.state === "pending") ? "opening"
      : reader.state === "missing" && reader.pinned ? "gone"
      : reader.state === "none" || reader.state === "missing" ? ((t && t.state !== "live") || !t ? "ended" : kind ? "none" : "unsupported")
      : !reader.pinned && (!t || t.state !== "live") && !items.length ? "ended" : null;
    const failed = failedOf(addr);
    const settingsUpdate = (this.agents as any)?.phase?.(key);
    return { key, messages, ...(settingsUpdate ? { settingsUpdate } : {}), ...(failed.length ? { failed } : {}), ...head, ...under, ...(note ? { note } : {}), ...(bgNote && !notice ? { bgNote } : {}), ...(notice ? { notice } : {}), ...(agent ? { agent } : {}), ...(jobs.length ? { jobs } : {}), working: st === "working", cli: reader.kind === "codex" ? "codex" : "claude", ...(reader.pinned || (t && t.state !== "live") ? { finished: true } : {}) };
  }
}
