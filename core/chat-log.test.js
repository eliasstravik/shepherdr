import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOG, Conversation, records, sendsOf } from "./chat-log.js";

// A Claude Code log as LOG reads it, fed to a Conversation.
async function read(lines, kind = "claude") {
  const dir = mkdtempSync(join(tmpdir(), "chat-log-"));
  const f = join(dir, "log.jsonl");
  writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const p = Bun.spawn(["sh", "-c", LOG, "log", "tail", f, "0"], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(p.stdout).text();
  rmSync(dir, { recursive: true });
  const c = new Conversation(kind);
  c.feed(records(out).records);
  return c;
}
const said = (c) => c.items.filter((x) => x.kind === "agent").map((x) => x.text);
const codex172 = readFileSync(new URL("./fixtures/codex-0.172.jsonl", import.meta.url), "utf8");

test("Codex 0.172 shows the reply and suggestions once", async () => {
  const c = await read(codex172.trim().split("\n").map((line) => JSON.parse(line)), "codex");
  expect(c.items.map(({ kind, text, suggests }) => [kind, text, suggests])).toEqual([
    ["user", "Hello!", undefined],
    ["agent", "Hi! What can I help with?", ["Show me the changes"]],
  ]);
});

test("Codex's queued questions open independently and close by native answer or turn end", async () => {
  const event = (payload) => ({ timestamp: "2026-11-27T09:42:42Z", type: "event_msg", payload });
  const response = (payload) => ({ ...event(payload), type: "response_item" });
  const questions = [{ title: "Which colour?", options: ["Red", "Blue"] }, { title: "What nickname?", options: null }];
  const call = (id, qs) => response({ type: "function_call", name: "request_user_input_async", call_id: id, arguments: JSON.stringify({ questions: qs }) });
  const ack = (id) => response({ type: "function_call_output", call_id: id, output: '{"accepted":true}' });
  const ask = (id, qs) => event({ type: "item_completed", thread_id: "session", turn_id: "turn", item: { type: "AgentMessage", id, content: [], delivery: "async", questions: qs } });
  const qid = (id, index) => JSON.stringify(["request_user_input_async", id, index]);
  const you = (text) => response({ type: "message", role: "user", content: [{ type: "input_text", text }] });
  const answer = you(`<send_user_message_question_reply>\n${JSON.stringify([{ questionItemId: qid("call-1", 1), question: "What nickname?", answer: "Juniper" }])}\n</send_user_message_question_reply>`);
  const lines = [call("call-1", questions), ask("call-1", questions), ack("call-1"), call("call-2", [questions[0]]), ack("call-2"), answer];
  const c = await read(lines, "codex");
  expect([...c.asyncQuestions.keys()]).toEqual([qid("call-1", 0), qid("call-2", 0)]);
  expect(c.items.find((x) => x.id === qid("call-1", 1))?.closed).toBe("answered");
  expect(c.items.findLast((x) => x.kind === "user")?.text).toBe("Juniper");
  expect((await read([...lines, event({ type: "task_complete", turn_id: "turn" })], "codex")).asyncQuestions.size).toBe(0);
  expect((await read([...lines, you("Carry on with the default")], "codex")).asyncQuestions.size).toBe(0);
});

// Lines as Claude Code 2.1.314 writes them (from real logs: their keys in its order, the signatures' real starts).
const at = "2026-11-04T15:50:49.652Z";
let n = 0;
const reply = (id, content, more = {}) => ({ parentUuid: null, isSidechain: false,
  message: { model: "claude-opus-5-5", id, type: "message", role: "assistant", content, stop_reason: "tool_use" },
  ...more, type: "assistant", uuid: `u${n++}`, timestamp: at });
const THINKING = "CAQSjA4KEAgTGAI4AUIIdGhpbmtpbmcSDM9K0ZnYDV50j17EHBoM";   // decodes to ...B\bthinking
const NARRATION = "CAQSpQkKEQgTGAI4AUIJbmFycmF0aW9uEgz6cN5kl8wh1Z7YUzIa"; // decodes to ...B\tnarration
const thinking = (words, signature = THINKING) => ({ type: "thinking", thinking: words, signature });
const text = (words) => ({ type: "text", text: words });
const call = { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" }, caller: { type: "direct" } };
const person = { parentUuid: null, isSidechain: false, type: "user", message: { role: "user", content: "Test bubble for reactions" }, uuid: "p1", timestamp: at };

test("a message Claude Code shows as an update (its long words cut short) is the agent's message", async () => {
  // the terminal shows this update in place of what the agent wrote: the chat shows it too
  const update = "The web \"before\" shot shows the pills floating mid-row, so I'm writing a long test message to react to.\n\n";
  const c = await read([
    person,
    reply("m1", [thinking("")], { thinkingDisplay: "updates", apiBlockIndex: 0 }),
    reply("m1", [thinking(update, NARRATION)], { thinkingDisplay: "updates", apiBlockIndex: 1 }),
    reply("m1", [call], { apiBlockIndex: 2 }),
  ]);
  expect(said(c)).toEqual([update.trim()]);
});

test("an update on one line with the call it comes before: its signature says so", async () => {
  // a real case: no thinkingDisplay on the line; only the signature tells the update from thinking
  const c = await read([reply("m2", [thinking(""), thinking("Claude found a separate bug in the web chat.\n\n", NARRATION), call])]);
  expect(said(c)).toEqual(["Claude found a separate bug in the web chat."]);
});

test("thinking stays hidden: empty, or summarized", async () => {
  const c = await read([
    reply("m3", [thinking("")], { thinkingDisplay: "updates" }),
    reply("m4", [thinking("Just a simple greeting, so I'll keep my reply short.\n\n")], { thinkingDisplay: "summarized" }),
    reply("m5", [thinking("A thought in a line of its own.")]),
  ]);
  expect(said(c)).toEqual([]);
  expect(c.doing).toBe("Thinking");
});

test("an update and the words after it in one reply are one message", async () => {
  const c = await read([
    reply("m6", [thinking("Checking the log first.\n\n", NARRATION)], { thinkingDisplay: "updates" }),
    reply("m6", [text("Found it: the update is a thinking block.")]),
  ]);
  expect(said(c)).toEqual(["Checking the log first.\n\nFound it: the update is a thinking block."]);
});

test("a reply's react lines land on the person's message, at its start, middle or end", async () => {
  const long = [
    '<hc react="👀" to="Test bubble for reactions"/>',
    "First paragraph of a long reply.",
    "",
    "- a list item with `code`",
    "- another",
    '<hc react="🔥" to="Test bubble"/>',
    "```js",
    "const a = 1;",
    "```",
    "",
    "Last paragraph.",
    '<hc react="✅" to="Test bubble for reactions"/>',
  ].join("\n");
  const c = await read([person, reply("m7", [text(long)])]);
  expect(said(c)).toEqual(["First paragraph of a long reply.\n\n- a list item with `code`\n- another\n```js\nconst a = 1;\n```\n\nLast paragraph."]);
  expect(c.reactions.get(c.items[0].id).map((r) => r.emoji)).toEqual(["👀", "🔥", "✅"]);
});

// SHEP-47: the person's words in to= may hold double quotes; the line still reacts and never shows.
test("a react line whose to= quotes the person's \"words\" still reacts", async () => {
  const mac = { ...person, uuid: "p4", message: { role: "user", content: 'aha well "this machine" is my mac mini' } };
  const reply1 = '<hc react="💡" to="aha well "this machine" is my mac mini"/>\nGot it: the Mac mini is this machine.';
  const c = await read([mac, reply("m1", [text(reply1)])]);
  expect(said(c)).toEqual(["Got it: the Mac mini is this machine."]);
  expect(c.reactions.get(c.items[0].id)).toEqual([{ emoji: "💡", by: "agent" }]);
});

test("a to= with its quotes dropped or made curly still names the message", async () => {
  const mac = { ...person, uuid: "p4", message: { role: "user", content: 'aha well "this machine" is my mac mini' } };
  for (const to of ["aha well this machine is my mac mini", "aha well “this machine” is my mac mini"]) {
    const c = await read([mac, reply("m1", [text(`<hc react="💡" to="${to}"/>\nGot it.`)])]);
    expect(said(c)).toEqual(["Got it."]);
    expect(c.reactions.get(c.items[0].id)).toEqual([{ emoji: "💡", by: "agent" }]);
  }
});

test("a react tag with to= first, at a paragraph's start, still reacts", async () => {
  const c = await read([person, reply("m1", [text('<hc to="Test bubble" react="👍"/> Rest.')])]);
  expect(said(c)).toEqual(["Rest."]);
  expect(c.reactions.get(c.items[0].id)).toEqual([{ emoji: "👍", by: "agent" }]);
});

test("emoji with variation selectors and skin tones react", async () => {
  for (const emoji of ["💡", "❤️", "👍🏽", "👨‍👩‍👧"]) {
    const c = await read([person, reply("m1", [text(`<hc react="${emoji}" to="Test bubble"/>\nOk.`)])]);
    expect(said(c)).toEqual(["Ok."]);
    expect(c.reactions.get(c.items[0].id)).toEqual([{ emoji, by: "agent" }]);
  }
});

test("a react tag at the start of a paragraph reacts and leaves its words", async () => {
  const words = 'First.\n\n<hc react="👍" to="Test bubble for"/> Then the rest.';
  const c = await read([person, reply("m1", [text(words)])]);
  expect(said(c)).toEqual(["First.\n\nThen the rest."]);
  expect(c.reactions.get(c.items[0].id)).toEqual([{ emoji: "👍", by: "agent" }]);
});

test("a react line that can't be read never shows as text", async () => {
  for (const line of ['<hc react="👀" to="unclosed', '<hc react=👀 to=x/>']) {
    const c = await read([person, reply("m1", [text(`${line}\nStill here.`)])]);
    expect(said(c)).toEqual(["Still here."]);
  }
});

// SHEP-42: a reply that is only a reaction (Settings › Reactions) shows just that reaction on the person's message.
test("a react line with <hc no-reply/> shows only the reaction", async () => {
  const thanks = { ...person, uuid: "p2", message: { role: "user", content: "Thanks, that's perfect" } };
  for (const words of ['<hc react="🙏" to="Thanks, that\'s perfect"/>\n<hc no-reply/>', '<hc no-reply/>\n<hc react="🙏" to="Thanks"/>']) {
    const c = await read([person, reply("m1", [text("Done: the card is bigger now.")]), thanks, reply("m2", [text(words)])]);
    expect(said(c)).toEqual(["Done: the card is bigger now."]);
    const you = c.items.filter((x) => x.kind === "user");
    expect(c.reactions.get(you[1].id)).toEqual([{ emoji: "🙏", by: "agent" }]);
    expect(c.reactions.get(you[0].id)).toBeUndefined();
    expect(c.items.at(-1).kind).toBe("user");
  }
});

// A running Assistant told Reactions changed (shepherdr-task's <shepherdr-setting>): nothing of it shows, nor its no-reply.
test("a Reactions change told to the Assistant shows nothing", async () => {
  const note = { ...person, uuid: "p3", message: { role: "user", content: '<shepherdr-setting name="reactions" value="off">Reactions are now off in Settings: don\'t react (no <hc react> lines). Nothing to answer: reply only <hc no-reply/>.</shepherdr-setting>' } };
  const c = await read([person, note, reply("m3", [text("<hc no-reply/>")])]);
  expect(c.items.map((x) => x.kind)).toEqual(["user"]);
  expect(c.items[0].text).toBe("Test bubble for reactions");
});

// SHEP-49: several settings changed at once, one <shepherdr-setting> line each in one message: nothing shows.
test("a settings notice of several lines shows nothing", async () => {
  const content = '<shepherdr-setting name="review" value="on" scope="everywhere">Review is now on, at most 3 rounds; your setting everywhere. Tasks you add from now on get it; running ones keep their brief.</shepherdr-setting>\n' +
    '<shepherdr-setting name="merge" value="auto" scope="space">Merge is now on its own (Shepherdr merges a ready task); set for this space. Tasks you add from now on get it; running ones keep their brief. Nothing to answer: reply only <hc no-reply/>.</shepherdr-setting>';
  const c = await read([person, { ...person, uuid: "p4", message: { role: "user", content } }, reply("m4", [text("<hc no-reply/>")])]);
  expect(c.items.map((x) => x.kind)).toEqual(["user"]);
});

// SHEP-5: an Autopilot wake as shepherdr-task sends it (as tor-gameboy's Assistant got it: the CLI wraps it as pasted).
const wake = (reason, uuid = "w1") => ({ parentUuid: null, isSidechain: false, type: "user", message: { role: "user",
  content: `\n\n<pasted_content id="4f83">\n<shepherdr-autopilot reason="${reason}" space="sp5">\nAutopilot wake: ${reason}, Thu 06:30.\nYou are on Autopilot…\n</shepherdr-autopilot>\n</pasted_content>` }, uuid, timestamp: at });
const wakes = (c) => c.items.filter((x) => x.kind === "pilot").length;

test("an older log's Autopilot wake: its words never show (3.2 has no Autopilot; no chat shows its item)", async () => {
  let c = await read([wake("schedule"), reply("m1", [call]), reply("m2", [text("<hc no-reply/>")])]);
  expect(wakes(c)).toBe(1);
  expect(c.items.some((x) => x.kind === "user")).toBe(false);
  expect(said(c)).toEqual([]);
  // it said something: its message stays
  c = await read([wake("event:ready HAT-4"), reply("m1", [text("HAT-4 looks right to Accept.")])]);
  expect(c.items.some((x) => x.kind === "user")).toBe(false);
  expect(said(c)).toEqual(["HAT-4 looks right to Accept."]);
});

// Agent to agent as a group chat (SHEP-27): another Assistant's message, and the messages this agent sends.
const told = (content, uuid = "h1") => ({ parentUuid: null, isSidechain: false, type: "user", message: { role: "user", content }, uuid, timestamp: at });
const bash = (id, command) => ({ type: "tool_use", id, name: "Bash", input: { command }, caller: { type: "direct" } });

test("another Assistant's message (tell-assistant) is a message from it, its machine and space kept", async () => {
  const c = await read([told('\n\n<pasted_content id="6418">\n<shepherdr-assistant from="mac/t13" machine="mac" space="Home" can-reply="no">From the Mac mini: a bug &amp; more</shepherdr-assistant>\n</pasted_content>')]);
  const u = c.items.find((x) => x.kind === "user");
  expect(u.from).toBe("mac/t13");
  expect(u.assistant).toEqual({ machine: "mac", space: "Home", reply: false });
  expect(u.text).toBe("From the Mac mini: a bug &amp; more");
  // a brief that only quotes the tag among other words stays the person's
  const q = await read([told('Show <shepherdr-assistant from="a/t1" machine="a" space="S">x</shepherdr-assistant> like this')]);
  expect(q.items.find((x) => x.kind === "user")?.from).toBeUndefined();
});

test("what the agent sends other agents (hc send, tell-assistant) is a message of its own after its call", async () => {
  const c = await read([person, reply("m1", [bash("toolu_s1", 'export PATH=~/.local/bin:$PATH; M="Rebase on main"; hc send t10v "$M" >/dev/null; hc send --force t10s "$M" >/dev/null 2>&1 || hc send t10s "$M"; echo ok'),
    bash("toolu_s2", "shepherdr-task tell-assistant mac/t13 'Thanks, on it' --json")])]);
  const sent = c.items.filter((x) => x.kind === "sent").map((x) => [x.to, x.text, x.how]);
  // the retry after || shows once
  expect(sent).toEqual([["t10v", "Rebase on main", "hc"], ["t10s", "Rebase on main", "hc"], ["mac/t13", "Thanks, on it", "assistant"]]);
  expect(c.items.findIndex((x) => x.kind === "tools")).toBeLessThan(c.items.findIndex((x) => x.kind === "sent"));
});

test("sendsOf reads only what a command really sends", () => {
  // a heredoc's body is a file's words, never a command
  expect(sendsOf("cat > b.md <<'EOF'\nhc send t1 \"no\"\nEOF\nhc send t2 \"yes\"")).toEqual([{ to: "t2", text: "yes", how: "hc" }]);
  expect(sendsOf('hc send --if idle --timeout 30 vm/t3 "a \\"quoted\\" word"')).toEqual([{ to: "vm/t3", text: 'a "quoted" word', how: "hc" }]);
  // a text it can't know, and other hc commands, are left out
  expect(sendsOf('hc send t1 "$UNKNOWN"; hc keys t1 enter; hc read t1')).toEqual([]);
  expect(sendsOf("git grep -n 'hc send' core")).toEqual([]);
});

// SHEP-48: a task worker reacts too (Reactions are for every agent): its react line lands on the person's message in
// its task chat, after its brief and its work, and the Settings notice it got mid-work shows nothing.
test("a task worker's reaction lands on the person's message in its task chat", async () => {
  const brief = { ...person, uuid: "b1", message: { role: "user", content: "You work on one Herdr task.\n\nYour task, SHOP-3:\nMake the card bigger." } };
  const ask = { ...person, uuid: "p4", message: { role: "user", content: "Can you also make it blue?" } };
  const notice = { ...person, uuid: "p5", message: { role: "user", content: '<shepherdr-setting name="reactions" value="on">Reactions are now on in Settings. React to some of the person\'s messages. Nothing to answer: carry on with what you were doing; if nothing, reply only <hc no-reply/>.</shepherdr-setting>' } };
  const c = await read([brief, reply("w1", [text("Starting on the card."), call]), notice, ask,
    reply("w2", [text('<hc react="👀" to="Can you also make it blue?"/>\nOn it: blue as well.')])]);
  expect(said(c)).toEqual(["Starting on the card.", "On it: blue as well."]);
  const you = c.items.filter((x) => x.kind === "user");
  expect(you.map((x) => x.text)).toEqual([brief.message.content, "Can you also make it blue?"]);
  expect(c.reactions.get(you[1].id)).toEqual([{ emoji: "👀", by: "agent" }]);
});

// SHEP-69 (#589): an Assistant's first message is its role template (with example <shepherdr-news> lines in a fence)
// and the person's words: no news comes out of it, and the examples stay in its words.
test("a template's example news lines are words, real news lines are news (#589)", async () => {
  const tpl = readFileSync(join(import.meta.dir, "..", "templates", "assistant.md"), "utf8").split(/^---[ \t]*$/m).slice(2).join("---").trim();
  const first = { ...person, uuid: "f1", message: { role: "user", content: `${tpl}\n\nDecisions: B1 = <yours>.` } };
  const news = { ...person, uuid: "n1", message: { role: "user", content: '<shepherdr-news task="SHOP-2" event="ready">SHOP-2 is ready: Fix login</shepherdr-news>' } };
  const github = { ...person, uuid: "g1", message: { role: "user", content: "<shepherdr-github pr=\"7\">Check failed:\n```\nerror <here>\n```\n</shepherdr-github>\nAnd look at `<shepherdr-news>` too" } };
  const c = await read([first, reply("m1", [text("On it.")]), news, github]);
  expect(c.items.map((x) => x.kind)).toEqual(["user", "agent", "news", "user"]);
  expect(c.items[0].text.endsWith("Decisions: B1 = <yours>.")).toBe(true);
  expect(c.items[0].text).toContain('<shepherdr-news task="HAT-4" event="ready">');
  expect(c.items[2]).toMatchObject({ ref: "SHOP-2", event: "ready" });
  // a real tag holding code is still Herdr's: hidden whole, the words around it shown
  expect(c.items[3].text).toBe("And look at `<shepherdr-news>` too");
});

// Suggested replies: <hc suggest="…"/> lines last on a reply rides on that reply's item, never shows, and only the
// newest words' suggestion counts (an earlier one never leaks onto a later reply).
test("a reply's suggest line rides on the reply, never shows, and a later reply without one has none", async () => {
  const c = await read([
    person,
    reply("m1", [text('Merge it now?\n<hc suggest="yes, merge it"/>')]),
    reply("m2", [text("Merged.")]),
  ]);
  expect(said(c)).toEqual(["Merge it now?", "Merged."]);
  expect(c.items.filter((x) => x.kind === "agent").map((x) => x.suggests)).toEqual([["yes, merge it"], undefined]);
});

// The bubbles' bug: a reply with suggestions, then another Assistant's message or a news line answered with a no-reply.
// The no-reply turn adds no agent words, so the reply stays the agent's newest words with its suggestions.
test("a no-reply answer to another Assistant's message or a news line adds no words after the suggested reply", async () => {
  const peer = '<shepherdr-assistant from="vmk/t2" machine="vmk" space="Ops" can-reply="no">Fixed it there</shepherdr-assistant>';
  const news = '<shepherdr-news task="SHOP-2" event="ready">SHOP-2 is ready: Fix login</shepherdr-news>';
  for (const [incoming, quiet] of [[peer, "<no-reply>"], [news, "<hc no-reply/>"], [peer, "<hc no-reply/>"]]) {
    const c = await read([
      person,
      reply("m1", [text('Merge it now?\n<hc suggest="yes, merge it"/>\n<hc suggest="not yet"/>')]),
      { ...person, uuid: "i1", message: { role: "user", content: incoming } },
      reply("m2", [text(quiet)]),
    ]);
    expect(said(c)).toEqual(["Merge it now?"]);
    const last = c.items.findLast((x) => x.kind === "agent");
    expect(last.suggests).toEqual(["yes, merge it", "not yet"]);
  }
  // the plain case: nothing after the reply
  const plain = await read([person, reply("m1", [text('Merge it now?\n<hc suggest="yes, merge it"/>')])]);
  expect(plain.items.findLast((x) => x.kind === "agent").suggests).toEqual(["yes, merge it"]);
});

test("a suggest line in an earlier block doesn't carry onto a later block's words", async () => {
  const c = await read([person, reply("m1", [text('Done?\n<hc suggest="yes"/>'), { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }]), reply("m2", [text("More to do.")])]);
  const agents = c.items.filter((x) => x.kind === "agent");
  expect(agents.map((x) => x.text)).toEqual(["Done?", "More to do."]);
  expect(agents[1].suggests).toBeUndefined();
});

test("an empty suggest line counts as none, and a suggest line inside a code block is just words", async () => {
  const c = await read([person, reply("m1", [text('Ok.\n<hc suggest=""/>')]), reply("m2", [text("Code:\n```\n<hc suggest=\"x\"/>\n```")])]);
  const agents = c.items.filter((x) => x.kind === "agent");
  expect(agents[0].suggests).toBeUndefined();
  expect(agents[1].suggests).toBeUndefined();
  expect(agents[1].text).toContain('<hc suggest="x"/>');
});

test("three suggest lines are three replies in order; more than five keep the first five; two and one stay as they are", async () => {
  const c = await read([
    person,
    reply("m1", [text('Merge it?\n\n<hc suggest="Yes, merge it"/>\n<hc suggest="Show me the diff"/>\n<hc suggest="status?"/>')]),
    reply("m2", [text('Next?\n<hc suggest="a"/>\n<hc suggest="b"/>\n<hc suggest="c"/>\n<hc suggest="d"/>\n<hc suggest="e"/>\n<hc suggest="f"/>')]),
    reply("m3", [text('Two?\n<hc suggest="one"/>\n<hc suggest="two"/>')]),
  ]);
  const agents = c.items.filter((x) => x.kind === "agent");
  expect(agents.map((x) => x.text)).toEqual(["Merge it?", "Next?", "Two?"]);
  expect(agents.map((x) => x.suggests)).toEqual([["Yes, merge it", "Show me the diff", "status?"], ["a", "b", "c", "d", "e"], ["one", "two"]]);
});

test("odd characters and quotes in a suggestion come through as written; a repeat counts once", async () => {
  const c = await read([person, reply("m1", [text('Hm?\n<hc suggest="Say "yes" & go"/>\n<hc suggest="it&apos;s &lt;fine&gt; &quot;ok&quot;"/>\n<hc suggest="🚀 ship it — now"/>\n<hc suggest="🚀 ship it — now"/>')])]);
  const a = c.items.find((x) => x.kind === "agent");
  expect(a.text).toBe("Hm?");
  expect(a.suggests).toEqual(['Say "yes" & go', "it's <fine> \"ok\"", "🚀 ship it — now"]);
});

// GitHub #1201: a Codex process holds its approval reviewer's ("guardian") and its spawned helpers' rollouts open
// beside its own; the chat must show its own, whichever the process opened first.
import { FIND } from "./chat-log.js";
import { mkdirSync, chmodSync } from "node:fs";
const meta = (id, source) => JSON.stringify({ timestamp: "2026-11-21T10:00:00.000Z", type: "session_meta",
  payload: { id, timestamp: "2026-11-21T10:00:00.000Z", cwd: "/w", originator: "codex-tui", source } }) + "\n";
function rollouts() {
  const dir = mkdtempSync(join(tmpdir(), "chat-find-"));
  const at = (n, id, source) => { const f = join(dir, `rollout-2026-11-21T10-00-0${n}-${id}.jsonl`); writeFileSync(f, meta(id, source)); return f; };
  return { dir,
    guardian: at(1, "00000000-0000-0000-0000-00000000000a", { subagent: { other: "guardian" } }),
    helper: at(2, "00000000-0000-0000-0000-00000000000b", { subagent: { thread_spawn: { parent_thread_id: "x", depth: 1 } } }),
    own: at(3, "00000000-0000-0000-0000-00000000000c", "cli") };
}
// (bash, as macOS's sh: a busybox sh, as on the dev VM, runs its own lsof applet whatever PATH says)
const find = async (pid, path = process.env.PATH, sh = "sh") => (await new Response(Bun.spawn(["env", `PATH=${path}`, sh, "-c", FIND, "chat", "codex", String(pid)], { stdout: "pipe", stderr: "ignore" }).stdout).text()).trim();

test("FIND: a Codex process's own rollout, never its guardian's or a helper's (#1201, Linux)", async () => {
  if (!require("node:fs").existsSync("/proc/self/fd")) return;
  const r = rollouts();
  for (const order of [[r.guardian, r.helper, r.own], [r.own, r.guardian], [r.helper, r.own, r.guardian]]) {
    const code = `import time\nfs=[open(p) for p in ${JSON.stringify(order)}]\nprint(1,flush=True)\ntime.sleep(30)`;
    const p = Bun.spawn(["python3", "-c", code], { stdout: "pipe" });
    await p.stdout.getReader().read();
    try { expect(await find(p.pid)).toBe(r.own); } finally { p.kill(); }
  }
  // Only its subagents' open (its own not written yet): nothing, rather than the wrong one.
  const code = `import time\nfs=[open(p) for p in ${JSON.stringify([r.guardian, r.helper])}]\nprint(1,flush=True)\ntime.sleep(30)`;
  const p = Bun.spawn(["python3", "-c", code], { stdout: "pipe" });
  await p.stdout.getReader().read();
  try { expect(await find(p.pid)).toBe(""); } finally { p.kill(); }
  rmSync(r.dir, { recursive: true });
});

test("FIND: the same through lsof, as on macOS (#1201)", async () => {
  const r = rollouts();
  const bin = join(r.dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "lsof"), `#!/bin/sh\nprintf 'p999999\\nf3\\nn${r.guardian}\\nf4\\nn${r.helper}\\nf5\\nn${r.own}\\n'\n`);
  chmodSync(join(bin, "lsof"), 0o755);
  expect(await find(999999, `${bin}:${process.env.PATH}`, "bash")).toBe(r.own);
  rmSync(r.dir, { recursive: true });
});

test.skipIf(process.platform !== "darwin")("FIND: macOS finds a live Codex rollout without sbin on PATH", async () => {
  const r = rollouts();
  writeFileSync(r.own, codex172);
  const code = "import sys,time\nf=open(sys.argv[1])\nprint(1,flush=True)\ntime.sleep(30)";
  const p = Bun.spawn(["python3", "-c", code, r.own], { stdout: "pipe" });
  try {
    await p.stdout.getReader().read();
    expect(await find(p.pid, "/usr/bin:/bin")).toBe(realpathSync(r.own));
  } finally {
    p.kill();
    await p.exited;
    rmSync(r.dir, { recursive: true });
  }
});

// GitHub #1120: a Claude Code run with its own CLAUDE_CONFIG_DIR (a profile, a dev container's /app/claude) keeps its
// session file and log in that folder; the chat reads it from the process's environment (/proc, else ps -E on macOS).
const findClaude = async (pid, env = {}, sh = "sh") => (await new Response(Bun.spawn(["env", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), sh, "-c", FIND, "chat", "claude", String(pid)], { stdout: "pipe", stderr: "ignore" }).stdout).text()).trim();
function profile(pid, id) {
  const root = mkdtempSync(join(tmpdir(), "chat-profile-"));
  const cfg = join(root, "app claude"), home = join(root, "home");
  mkdirSync(join(cfg, "sessions"), { recursive: true });
  mkdirSync(join(cfg, "projects", "-w"), { recursive: true });
  mkdirSync(home);
  writeFileSync(join(cfg, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId: id }));
  const log = join(cfg, "projects", "-w", `${id}.jsonl`);
  writeFileSync(log, "{}\n");
  return { root, cfg, home, log };
}

test("FIND: a Claude Code session in the process's own CLAUDE_CONFIG_DIR (#1120, Linux)", async () => {
  if (!require("node:fs").existsSync("/proc/self/environ")) return;
  const id = "11111111-2222-3333-4444-555555555555";
  const root = mkdtempSync(join(tmpdir(), "chat-profile-"));
  const cfg = join(root, "app claude");
  const p = Bun.spawn(["python3", "-c", "import time\nprint(1,flush=True)\ntime.sleep(30)"], { stdout: "pipe", env: { ...process.env, CLAUDE_CONFIG_DIR: cfg } });
  await p.stdout.getReader().read();
  try {
    const f = profile(p.pid, id);
    rmSync(cfg, { recursive: true, force: true });
    require("node:fs").renameSync(f.cfg, cfg);
    expect(await findClaude(p.pid, { HOME: f.home })).toBe(join(cfg, "projects", "-w", `${id}.jsonl`));
    rmSync(f.root, { recursive: true });
  } finally { p.kill(); }
  // Without the variable on the process: only ~/.claude, so nothing here.
  const q = Bun.spawn(["python3", "-c", "import time\nprint(1,flush=True)\ntime.sleep(30)"], { stdout: "pipe" });
  await q.stdout.getReader().read();
  try { expect(await findClaude(q.pid, { HOME: join(root, "nohome") })).toBe(""); } finally { q.kill(); }
  rmSync(root, { recursive: true });
});

test("FIND: the same through ps -E, as on macOS (#1120)", async () => {
  const f = profile(999999, "11111111-2222-3333-4444-666666666666");
  const bin = join(f.root, "bin");
  mkdirSync(bin);
  // No /proc on a Mac: FIND asks ps for the environment ("command VAR=value ..."); a fake ps and a fake procs root.
  writeFileSync(join(bin, "ps"), `#!/bin/sh\ncase "$*" in *wwE*) echo "claude --model x HOME=/x CLAUDE_CONFIG_DIR=${f.cfg.replace(/ /g, "_")} TERM=x" ;; *) : ;; esac\n`);
  chmodSync(join(bin, "ps"), 0o755);
  // (a path with a space can't come through ps's output, so this one has none)
  require("node:fs").renameSync(f.cfg, f.cfg.replace(/ /g, "_"));
  const shim = FIND.replace(/\/proc\//g, "/nonexistent-proc/");
  const out = (await new Response(Bun.spawn(["env", `HOME=${f.home}`, `PATH=${bin}:${process.env.PATH}`, "bash", "-c", shim, "chat", "claude", "999999"], { stdout: "pipe", stderr: "ignore" }).stdout).text()).trim();
  expect(out).toBe(f.log.replace("app claude", "app_claude"));
  rmSync(f.root, { recursive: true });
});

// A task agent's feedback report reaches its Assistant as a news line with a key= (shepherdr_task/feedback.py): it is
// news like every other event, never the person's words. Every event, alone or several in one message, with typed
// words after them; Herdr's other tags (settings, overview, health, GitHub, the hc tags) never show either.
test("every news event and Herdr tag, alone or several in one message, is news or nothing, never words", async () => {
  const EVENTS = ["started", "working-again", "needs-you", "failed", "ready", "done", "told", "accept-failed", "stalled", "feedback"];
  const line = (e, i) => `<shepherdr-news task="SHOP-${i}" event="${e}"${e === "feedback" ? ` key="fb-${i}"` : ""}>"Fix login" ${e}: Goal: publish a proof. Tried: ran it. Fix: use the task's folder.</shepherdr-news>`;
  const u = (id, content) => ({ ...person, uuid: id, message: { role: "user", content } });
  const alone = EVENTS.map((e, i) => u(`a${i}`, line(e, i)));
  const many = u("m1", EVENTS.map(line).join("\n"));
  const after = u("m2", `${line("feedback", 1)}\nAnd the button is too small.`);
  const tags = [
    '<shepherdr-setting key="review" value="on">Review is on</shepherdr-setting>',
    '<shepherdr-overview machine="mac" space="Home" task="SHOP-2" event="feedback">Mac · Home: "Fix login" feedback: x</shepherdr-overview>',
    '<shepherdr-health machine="" event="stuck">2 processes look stuck</shepherdr-health>',
    '<shepherdr-github pr="7">Check failed</shepherdr-github>',
    '<shepherdr-news event="main-red" branch="main">main is red</shepherdr-news>', '<shepherdr-news event="systemic" branch="main">3 tasks fail the same check</shepherdr-news>',
    '<hc from="person" reaction="👍" to="Fix it"/>', '<hc from="person" reaction-removed="👍" to="Fix it"/>',
  ].map((t, i) => u(`t${i}`, t));
  // the agent's own tag lines (a reaction, no reply, a suggestion) are never its words either
  const quiet = reply("q1", [text('<hc react="👀" to="Fix it"/>\n<hc no-reply/>\n<hc suggest="yes"/>')]);
  const c = await read([...alone, many, after, ...tags, u("t9", tags.map((x) => x.message.content).join("\n")), quiet]);
  const news = c.items.filter((x) => x.kind === "news");
  expect(news.map((x) => x.event)).toEqual([...EVENTS, ...EVENTS, "feedback"]);
  expect(news.filter((x) => x.event === "feedback").every((x) => x.text.startsWith('"Fix login" feedback: Goal:'))).toBe(true);
  // the only words anyone sees: the ones typed after the tag
  expect(c.items.filter((x) => x.kind !== "news" && x.text).map((x) => x.text)).toEqual(["And the button is too small."]);
});

// SHEP-368: every message between agents is its own row: a reply or a fix to a task (shepherdr-task reply/fix) as well
// as hc send and tell-assistant; whether it got there comes from what its command printed; and the call that only
// sent it is not a command row as well.
const result = (id, content, is_error = false) => ({ parentUuid: null, isSidechain: false, type: "user",
  message: { role: "user", content: [{ tool_use_id: id, type: "tool_result", content, ...(is_error ? { is_error: true } : {}) }] }, uuid: `r${n++}`, timestamp: at });

test("sendsOf reads a reply or a fix to a task, its words given, piped from a heredoc, or a fix's own", () => {
  expect(sendsOf('shepherdr-task reply 4 --folder ~/dev/shop "Keep the total above the fold"')).toEqual([{ to: "4", text: "Keep the total above the fold", how: "reply" }]);
  expect(sendsOf("/home/me/.local/bin/shepherdr-task --on vm reply SHOP-4 <<'EOF'\nTwo lines\nof words\nEOF\necho ok")).toEqual([{ to: "SHOP-4", text: "Two lines\nof words", how: "reply" }]);
  expect(sendsOf('shepherdr-task fix 4 --reason "the lint check fails"')).toEqual([{ to: "4", text: "the lint check fails", how: "fix" }]);
  expect(sendsOf("shepherdr-task fix 4 --folder /w")).toEqual([{ to: "4", text: "Fix what keeps its pull request from merging.", how: "fix" }]);
  // taking a fix back, a reply with no words, and other shepherdr-task commands send nothing
  expect(sendsOf("shepherdr-task fix 4 --withdraw")).toEqual([]);
  expect(sendsOf("shepherdr-task reply 4")).toEqual([]);
  expect(sendsOf('shepherdr-task ready 4 --summary "fix the reply box"; shepherdr-task show 4')).toEqual([]);
  expect(sendsOf("shepherdr-task tell-assistant vm/root 'Disk is full' --json")).toEqual([{ to: "vm/root", text: "Disk is full", how: "assistant" }]);
});

test("whether each send got there: delivered, waiting (held or kept), not delivered and why; none before its result", async () => {
  const c = await read([person, reply("m1", [
    bash("c1", "shepherdr-task tell-assistant vm/root 'Disk is full'"),
    bash("c2", 'shepherdr-task tell-assistant mac/t13 "Are you there?"'),
    bash("c3", "shepherdr-task tell-assistant studio/site 'Build green?'"),
    bash("c4", 'shepherdr-task reply 4 "Keep the total above the fold"'),
    bash("c5", 'hc send t9 "Rebase on main"'),
    bash("c6", 'shepherdr-task fix 5 --reason "lint fails"'),
  ]),
  result("c1", "Delivered to vm/t3 (root)."),
  result("c2", "Not delivered yet, held for mac/t13: the person is writing to it; it goes once they've sent or cleared that."),
  result("c3", "shepherdr-task: Not delivered to studio/site: studio can't be reached.", true),
  result("c4", "Bigger card: sent to t9."),
  result("c5", "Error: no terminal t9", true),
  ]);
  const sent = Object.fromEntries(c.items.filter((x) => x.kind === "sent").map((x) => [x.to, [x.how, x.state ?? null, x.why ?? null]]));
  expect(sent).toEqual({
    "vm/root": ["assistant", "delivered", null],
    "mac/t13": ["assistant", "waiting", "the person is writing to it"],
    "studio/site": ["assistant", "failed", "studio can't be reached"],
    4: ["reply", "delivered", null],
    t9: ["hc", "failed", "no terminal t9"],
    // its call has no result yet: nothing said
    5: ["fix", null, null],
  });
});

test("a call that only sent a message is marked as that message's row; the tools row keeps the other calls", async () => {
  const c = await read([person, reply("m1", [bash("c1", "ls"), bash("c2", 'shepherdr-task reply 4 "Go on"')]), result("c1", "a b"), result("c2", "Card: sent to t9.")]);
  const tools = c.items.find((x) => x.kind === "tools");
  expect(tools.steps.map((s) => [s.id, !!s.relay])).toEqual([["c1", false], ["c2", true]]);
  expect(c.items.filter((x) => x.kind === "sent").map((x) => [x.to, x.call, x.state])).toEqual([["4", "c2", "delivered"]]);
});

test("a Codex send's output says whether it got there", async () => {
  const lines = [
    { timestamp: at, type: "response_item", payload: { type: "function_call", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", 'shepherdr-task tell-assistant vm/root "Disk is full"'] }), call_id: "k1" } },
    { timestamp: at, type: "response_item", payload: { type: "function_call_output", call_id: "k1", output: JSON.stringify({ output: "shepherdr-task: Not delivered to vm/root: vm can't be reached\n", metadata: { exit_code: 1 } }) } },
  ];
  const dir = mkdtempSync(join(tmpdir(), "chat-log-"));
  const f = join(dir, "log.jsonl");
  writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const out = await new Response(Bun.spawn(["sh", "-c", LOG, "log", "tail", f, "0"], { stdout: "pipe", stderr: "ignore" }).stdout).text();
  rmSync(dir, { recursive: true });
  const c = new Conversation("codex");
  c.feed(records(out).records);
  expect(c.items.filter((x) => x.kind === "sent").map((x) => [x.to, x.state, x.why])).toEqual([["vm/root", "failed", "vm can't be reached"]]);
});

// SHEP-430: a call too big to send whole (a long heredoc) still ends with its result, so the working line moves on
// from it; and a new message from the person ends every step of the turn before
test("a big call's step ends with its result, and none outlives the turn", async () => {
  const big = { type: "tool_use", id: "toolu_big", name: "Bash", input: { command: `cat > page.html <<'EOF'\n${"x".repeat(40000)}\nEOF`, description: "Read what the redesign delivered" } };
  const small = { type: "tool_use", id: "toolu_s", name: "Read", input: { file_path: "/w/app.ts" } };
  const done = (id) => ({ parentUuid: null, isSidechain: false, type: "user", message: { role: "user", content: [{ tool_use_id: id, type: "tool_result", content: "ok" }] }, uuid: `r${n++}`, timestamp: at });
  const c = await read([person, reply("b1", [big]), done("toolu_big"), reply("b2", [small]), done("toolu_s")]);
  expect(c.open.size).toBe(0);
  expect(c.doing).toBe(null);
  // a call whose result never came (cut off): the person's next message ends it
  const d = await read([person, reply("b3", [small]), { ...person, uuid: "p9", message: { role: "user", content: "Another thing" } }, reply("b4", [thinking("Hmm.")])]);
  expect(d.open.size).toBe(0);
  expect(d.doing).toBe("Thinking");
});

// A message row only from a real send: a command that merely holds a send line (a watcher that replies once a device
// turns up) is an ordinary command, never "Message to … · Delivered".
test("sendsOf leaves out a send that may never run: in a loop's or an if's body, a function, or put in the background", () => {
  const watcher = "until hc ls | grep -q watch; do sleep 30; done\nshepherdr-task reply 7 \"same map as phone\"";
  // after the loop it runs only once the loop ends: still this call's own, as before (the call waits for it)
  expect(sendsOf(watcher)).toEqual([{ to: "7", text: "same map as phone", how: "reply" }]);
  expect(sendsOf("while true; do\n  if hc ls | grep -q watch; then\n    shepherdr-task reply 7 \"same map as phone\"\n    break\n  fi\n  sleep 30\ndone")).toEqual([]);
  expect(sendsOf("if [ -e /tmp/x ]; then shepherdr-task reply 7 \"go\"; fi")).toEqual([]);
  expect(sendsOf("for d in a b; do hc send t1 \"$d\"; done")).toEqual([]);
  expect(sendsOf("notify() {\n  hc send t1 \"found it\"\n}\necho waiting")).toEqual([]);
  expect(sendsOf("case $x in\n  y) hc send t1 \"yes\";;\nesac")).toEqual([]);
  expect(sendsOf("hc send t1 \"later\" &")).toEqual([]);
  // a condition runs; what follows a block is the call's own again
  expect(sendsOf("if hc send t1 \"now\"; then echo ok; fi\nhc send t2 \"after\"")).toEqual([{ to: "t1", text: "now", how: "hc" }, { to: "t2", text: "after", how: "hc" }]);
  expect(sendsOf("hc send t1 \"a\" && hc send t2 \"b\"")).toEqual([{ to: "t1", text: "a", how: "hc" }, { to: "t2", text: "b", how: "hc" }]);
});

test("a command run in the background is no message, whatever send line it holds; it shows as a command", async () => {
  const bg = { type: "tool_use", id: "b1", name: "Bash", input: { command: "while ! hc ls | grep -q watch; do sleep 30; done; shepherdr-task reply 7 \"same map as phone\"", run_in_background: true }, caller: { type: "direct" } };
  const c = await read([person, reply("m1", [bg]), result("b1", "Command running in background with ID: b9. Output is being written to: /tmp/b9.output.")]);
  expect(c.items.filter((x) => x.kind === "sent")).toEqual([]);
  expect(c.items.find((x) => x.kind === "tools").steps.map((s) => [s.id, !!s.relay])).toEqual([["b1", false]]);
});

test("a send whose command went on in the background before it ended takes its row back: not delivered, not known", async () => {
  const c = await read([person, reply("m1", [bash("c1", 'sleep 900; shepherdr-task reply 7 "same map as phone"')]),
    result("c1", "Command did not complete within its 120s timeout and was moved to the background (ID: b5). Output is being written to: /tmp/b5.output.")]);
  expect(c.items.filter((x) => x.kind === "sent")).toEqual([]);
  expect(c.items.find((x) => x.kind === "tools").steps.map((s) => [s.id, !!s.relay])).toEqual([["c1", false]]);
});

// A `!` command the person typed (Claude Code's bash mode, Codex's `!`): its own row, running until what it printed
// comes, done or failed. The lines are real logs' (Claude Code 2.1.331, Codex 0.163.0).
test("a ! command in Claude Code is a command row with what it printed", async () => {
  let k = 0;
  const u = (content) => ({ parentUuid: null, isSidechain: false, promptId: "p", type: "user", message: { role: "user", content }, uuid: `bang${k++}`, timestamp: at });
  const c = await read([
    u("<bash-input>echo hello && ls /nonexist</bash-input>"),
    u("<bash-stdout></bash-stdout><bash-stderr>hello\nls: cannot access '/nonexist': No such file or directory\n</bash-stderr>"),
    u("<bash-input>echo hi</bash-input>"),
    u("<bash-stdout>hi</bash-stdout><bash-stderr></bash-stderr>"),
    u("<bash-input>true</bash-input>"),
    u("<bash-stdout>(Bash completed with no output)</bash-stdout><bash-stderr></bash-stderr>"),
    u('<bash-input>sh -c "exit 3"</bash-input>'),
    u("<bash-stdout></bash-stdout><bash-stderr></bash-stderr>"),
    u("<bash-input>sleep 100</bash-input>"),
  ]);
  expect(c.items.map((x) => [x.kind, x.text, x.state, x.out])).toEqual([
    ["command", "echo hello && ls /nonexist", "failed", "hello\nls: cannot access '/nonexist': No such file or directory"],
    ["command", "echo hi", "done", "hi"],
    ["command", "true", "done", ""],
    ["command", 'sh -c "exit 3"', "failed", ""],
    ["command", "sleep 100", "running", undefined],
  ]);
});

test("a ! command in Codex is a command row with its exit code's state", () => {
  const c = new Conversation("codex");
  const line = (text) => ({ timestamp: at, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }], internal_chat_message_metadata_passthrough: { content_item_kinds: ["shell.user_command"] } } });
  c.codex(line("<user_shell_command>\n<command>\necho hello && ls /nonexist\n</command>\n<result>\nExit code: 2\nDuration: 0.0373 seconds\nOutput:\nhello\nls: cannot access '/nonexist': No such file or directory\n\n</result>\n</user_shell_command>"), 1);
  c.codex(line("<user_shell_command>\n<command>\necho hi\n</command>\n<result>\nExit code: 0\nDuration: 0.01 seconds\nOutput:\nhi\n</result>\n</user_shell_command>"), 2);
  expect(c.items.map((x) => [x.kind, x.text, x.state, x.out])).toEqual([
    ["command", "echo hello && ls /nonexist", "failed", "hello\nls: cannot access '/nonexist': No such file or directory"],
    ["command", "echo hi", "done", "hi"],
  ]);
});


test("Codex's expired account and connector messages reach the chat from its own log", async () => {
  const error = (message) => ({ timestamp: at, type: "event_msg", payload: { type: "error", message } });
  const expired = "Your access token could not be refreshed because your refresh token was already used.";
  const connector = "MCP: Run codex mcp login test";
  const chat = await read([error(expired), error("A tool failed"), error(connector)], "codex");
  expect(chat.items.map(({ kind, text }) => [kind, text])).toEqual([["error", expired], ["error", connector]]);
});

test("a call to an MCP tool leaves a place for its view (MCP Apps), with its server, tool and input", async () => {
  const mcp = { type: "tool_use", id: "toolu_9", name: "mcp__flowbound__execute", input: { code: "return 1" }, caller: { type: "direct" } };
  const c = await read([person, reply("m1", [mcp], { apiBlockIndex: 0 }), reply("m2", [call], { apiBlockIndex: 0 })]);
  const apps = c.items.filter((x) => x.kind === "app");
  expect(apps.length).toBe(1);
  expect(apps[0]).toMatchObject({ server: "flowbound", tool: "execute", input: { code: "return 1" } });
  expect(apps[0].id).toStartWith("mcp");
});

test("Codex's MCP call (its McpToolCall item, from a script too) leaves a place for its view", async () => {
  const ts = "2026-11-27T15:32:50.715Z";
  const c = await read([
    { timestamp: ts, type: "session_meta", payload: { id: "s1", cwd: "/x" } },
    { timestamp: ts, type: "event_msg", payload: { type: "item_completed", thread_id: "s1", turn_id: "u1", item: { type: "McpToolCall", id: "exec-1", server: "flowbound", tool: "execute", arguments: { code: "return 1" }, mcpAppResourceUri: "ui://flowbound/app.html", status: "completed", result: { content: [] } } } },
  ], "codex");
  const apps = c.items.filter((x) => x.kind === "app");
  expect(apps.map((x) => [x.server, x.tool, x.input.code])).toEqual([["flowbound", "execute", "return 1"]]);
});
