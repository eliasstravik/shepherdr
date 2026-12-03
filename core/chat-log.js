// Shared core: the source is core/chat-log.js (was mods/chat/log.js); the chat mod, the service and the web
// app read agents' logs with it. bin/sync-shared copies it into mods/chat/core/. Edit it here, never a copy.
// Finding an agent's own session log and reading it as a conversation.
// Claude Code: ~/.claude/sessions/<pid>.json names the session its process writes, so the
// log is ~/.claude/projects/*/<sessionId>.jsonl; a process run with its own CLAUDE_CONFIG_DIR (a profile, a dev
// container's /app/claude: GitHub #1120) keeps both in that folder, read from the process's environment. Codex keeps its rollout file open, so the
// file is whatever rollout-*.jsonl its process (or a child) holds, skipping the rollouts of its own
// subagents (the approval reviewer, "guardian", and spawned helpers: their session_meta's source is
// {"subagent":…}), which the same process also holds open (GitHub #1201). Both are exact: no
// guessing by folder or time, so two agents in one folder never get mixed up.

// Prints the log's path on the agent's machine, or nothing. Args: kind, pid. The processes under pid come
// from one read of /proc, else one ps (macOS) (GitHub #1013: a pgrep per process read every process each
// time).
import { codexQuestions } from "./asks.js";
import { modernNames } from "./legacy-names.js";

export const FIND = `
kind="$1"; pid="$2"
procs() { if [ -r /proc/self/stat ]; then cat /proc/[0-9]*/stat 2>/dev/null | awk '{ p = $1; sub(/.*\\) /, ""); print p, $2 }'; else ps -axo pid=,ppid= 2>/dev/null; fi; }
# The first open rollout that is not a subagent's: its first line (session_meta) names the source.
main() { while IFS= read -r r; do head -n 1 "$r" 2>/dev/null | grep -q '"source":{"subagent"' || { echo "$r"; return; }; done; }
kids() { procs | sort -n | awk -v r="$1" 'function walk(p,  c, m, j) { m = split(k[p], c, " "); for (j = 1; j <= m; j++) if (!(c[j] in s)) { s[c[j]] = 1; print c[j]; walk(c[j]) } } { k[$2] = k[$2] " " $1 } END { s[r] = 1; walk(r) }'; }
# Claude Code's config folder of process $1 when it was given its own (CLAUDE_CONFIG_DIR), else nothing.
cdir() { if [ -r "/proc/$1/environ" ]; then tr '\\000' '\\n' < "/proc/$1/environ" 2>/dev/null; elif [ ! -d /proc/self ]; then ps -wwE -o command= -p "$1" 2>/dev/null | tr ' ' '\\n'; fi | sed -n 's/^CLAUDE_CONFIG_DIR=//p' | head -n 1; }
for p in "$pid" $(kids "$pid"); do
  if [ "$kind" = claude ]; then
    c="$HOME/.claude"
    [ -f "$c/sessions/$p.json" ] || c=$(cdir "$p")
    j="$c/sessions/$p.json"
    [ -n "$c" ] && [ -f "$j" ] || continue
    id=$(sed -n 's/.*"sessionId":"\\([0-9a-fA-F-]*\\)".*/\\1/p' "$j")
    [ -n "$id" ] || continue
    for f in "$c"/projects/*/"$id".jsonl; do [ -f "$f" ] && { echo "$f"; exit 0; }; done
    echo "pending"; exit 0
  else
    if [ -d "/proc/$p/fd" ]; then
      f=$(for d in /proc/$p/fd/*; do readlink "$d"; done 2>/dev/null | grep '/rollout-.*\\.jsonl$' | main)
    else
      # On macOS herdr-core can run commands with no /usr/sbin on PATH.
      lsof=lsof
      command -v lsof >/dev/null 2>&1 || lsof=/usr/sbin/lsof
      f=$("$lsof" -p "$p" -Fn 2>/dev/null | sed -n 's/^n//p' | grep '/rollout-.*\\.jsonl$' | main)
    fi
    [ -n "$f" ] && { echo "$f"; exit 0; }
  fi
done
true`;

// Reads a log on the agent's machine, sending back only what the chat shows. Each kept line
// comes back as "<offset>\t<kind>\t<data>": J a JSON line (images emptied), R a tool result's
// ids only (outputs stay in the file, fetched when a row is opened; "TASK=<id>" when the call
// left a job running in the background), T a call too big to send (its tool name), N a
// background job that ended ("<call id> <task id> <status>"). Lines the chat doesn't show
// (bookkeeping, thinking, requests) stay.
//   log tail <file> <from>            what was added since byte <from>: "T <size> <from> <end>"
//   log page <file> <before> <want>   about <want> messages ending at byte <before> (or the
//                                     last whole line), going back in growing chunks:
//                                     "P <start> <end>" (start 0: the very start)
//   log results <file> <offset>...    the first 64 KB of the lines at those offsets
export const LOG = String.raw`
mode="$1"; f="$2"
[ -f "$f" ] || { echo "missing"; exit 0; }
s=$(wc -c < "$f" | tr -d ' ')
X='
BEGIN { pos = base; first = base; msgs = 0 }
{
  off = pos; pos += length($0) + 1
  if (NR == 1 && skip) { first = pos; next }
  line = $0
  head = substr(line, 1, 400)
  claude = index(head, "\"isSidechain\":false") && index(line, "\"type\":\"user\",\"message\"")
  codex = index(head, "\"type\":\"response_item\"")
  # A background job (a shell, a watcher, a helper) that ended: Claude Code notes it the moment it
  # ends, as a message queued for the agent (which may read it much later).
  if (index(head, "\"type\":\"queue-operation\",\"operation\":\"enqueue\"") && index(line, "<task-notification>") && index(line, "<status>")) {
    if (count) next
    u = "-"; k = "-"; st = "-"
    if (match(line, /<tool-use-id>[^<]+/)) u = substr(line, RSTART + 13, RLENGTH - 13)
    if (match(line, /<task-id>[^<]+/)) k = substr(line, RSTART + 9, RLENGTH - 9)
    if (match(line, /<status>[^<]+/)) st = substr(line, RSTART + 8, RLENGTH - 8)
    print off "\tN\t" u " " k " " st
    # and as a place in the queue below
    if (length(line) <= 262144) print off "\tJ\t" line
    next
  }
  if ((claude && index(line, "\"tool_result\"")) || (codex && (index(head, "\"function_call_output\"") || index(head, "\"custom_tool_call_output\"")))) {
    if (count) next
    ids = ""; t = line
    while (match(t, /"(tool_use_id|call_id)":"[^"]*"/)) { m = substr(t, RSTART, RLENGTH); sub(/^"[a-z_]*":"/, "", m); sub(/"$/, "", m); ids = ids " " m; t = substr(t, RSTART + RLENGTH) }
    # A helper (or job) launched to run on its own: its result came at once, it is not done yet.
    if (index(line, "Async agent launched") || index(line, "running in background")) ids = ids " ASYNC"
    # A shell or watcher left running in the background (or moved there mid-run): its task id.
    # An agent launched to run on its own (#1101): its agentId, which its end note names by <task-id> alone.
    if (match(line, /"(backgroundTaskId|taskId|agentId)":"[^"]+"/)) { m = substr(line, RSTART, RLENGTH); sub(/^"[A-Za-z]*":"/, "", m); sub(/"$/, "", m); ids = ids " TASK=" m }
    print off "\tR\t" ids
    # An answer to a question, or words that declined a request: read whole (answers()). Else what a send to
    # another agent came back with (delivered, held, not delivered, or its command moved to the background): read whole
    # too (delivery()).
    if (claude && length(line) <= 262144 && ((index(line, "\"answers\":{") && index(line, "\"questions\":[")) || index(line, "wrote in the chat instead: "))) print off "\tJ\t" line
    else if (length(line) <= 65536 && (index(line, "elivered") || index(line, ": sent to ") || index(line, "moved to the background") || index(line, "\"is_error\":true") || (codex && (index(line, "\\\"accepted\\\":true") || match(line, /[Ee]xit[_ ]code[^0-9]?[^0-9]?[^0-9]?[^0-9]?[1-9]/))))) print off "\tJ\t" line
    next
  }
  # The queue of messages typed while Claude Code works: what goes in (the words of the person)
  # and what comes out, so the chat shows them queued at once. (No apostrophes: X is quoted.)
  if (index(head, "\"type\":\"queue-operation\"")) {
    if (count || length(line) > 262144) next
    gsub(/"data":"[^"]*"/, "\"data\":\"\"", line)
    print off "\tJ\t" line
    next
  }
  keep = 0
  if (index(head, "\"isSidechain\":false")) {
    if (index(line, "\"type\":\"user\",\"message\"") || index(line, "\"type\":\"assistant\",\"uuid\"") || (index(line, "\"type\":\"attachment\",\"uuid\"") && index(line, "\"queued_command\""))) keep = 1
    # what a /fast run in place said (SHEP-181: the chat shows it runs on Fast at once)
    if (index(head, "\"subtype\":\"local_command\"") && index(line, "local-command-stdout")) keep = 1
    # the recap Claude Code writes after you were away, and its heads-up notes: quiet rows in the chat
    if (index(head, "\"type\":\"system\"") && (index(head, "\"subtype\":\"away_summary\"") || index(head, "\"subtype\":\"informational\""))) keep = 1
  } else if (index(head, "\"type\":\"response_item\"")) {
    if (index(head, "\"type\":\"message\"") || index(head, "_call\"")) keep = 1
  } else if (index(head, "\"type\":\"event_msg\"")) {
    if (index(head, "\"task_complete\"") || index(head, "\"turn_aborted\"") || index(head, "\"token_count\"") || index(head, "\"thread_settings_applied\"")) keep = 1
    if (index(head, "\"item_completed\"") && index(line, "\"delivery\":\"async\"") && index(line, "\"questions\":[")) keep = 1
    # a call to an MCP tool (MCP Apps: the place of its view in the chat)
    if (index(head, "\"item_completed\"") && index(line, "\"type\":\"McpToolCall\"")) keep = 1
    if (index(head, "\"type\":\"error\"") && (index(line, "access token could not be refreshed") || index(line, "codex mcp login"))) keep = 1
  } else if (index(head, "\"type\":\"turn_context\"")) {
    keep = 1
  }
  if (!keep) next
  if (index(line, "\"type\":\"text\"") || index(line, "\"role\":\"user\",\"content\":\"") || index(head, "\"type\":\"message\"")) msgs++
  if (count) next
  gsub(/"data":"[^"]*"/, "\"data\":\"\"", line)
  gsub(/"image_url":"data:[^"]*"/, "\"image_url\":\"\"", line)
  big = (index(line, "\"tool_use\"") || index(head, "_call\"")) ? 32768 : 262144
  if (length(line) > big) {
    nm = ""
    if (match(line, /"name":"[^"]*"/)) nm = substr(line, RSTART + 8, RLENGTH - 9)
    # its call id, so its result ends it (SHEP-430: else its step stayed open, the working line on it for good)
    if (match(line, /"type":"tool_use","id":"[^"]*"/)) nm = nm "\037=" substr(line, RSTART + 24, RLENGTH - 25)
    # A call too big to send: its name and its small fields (what the working line says).
    n = split("file_path notebook_path description command pattern url query path activeForm", ks, " ")
    for (k = 1; k <= n; k++) if (match(line, "\"" ks[k] "\":\"[^\"]*")) nm = nm "\037" ks[k] "=" substr(line, RSTART + length(ks[k]) + 4, (RLENGTH - length(ks[k]) - 4 > 200) ? 200 : RLENGTH - length(ks[k]) - 4)
    print off "\tT\t" nm
    next
  }
  print off "\tJ\t" line
}
END { if (first > pos) first = pos; print "#\t" first "\t" msgs }'
range() { tail -c +$(($1 + 1)) "$f" | head -c $(($2 - $1)) | LC_ALL=C awk -v base="$1" -v skip="$3" -v count="$4" "$X"; }
case "$mode" in
tail)
  o="$3"; [ "$s" -lt "$o" ] && o=0
  part=0
  if [ "$s" -gt "$o" ] && [ "$(tail -c +"$s" "$f" | head -c 1 | wc -l | tr -d ' ')" = 0 ]; then
    part=$(tail -c +$((o + 1)) "$f" | head -c $((s - o)) | LC_ALL=C awk 'END { print length($0) }')
  fi
  e=$((s - part))
  echo "T $s $o $e"
  [ "$e" -gt "$o" ] && range "$o" "$e" 0 0
  ;;
page)
  e="$3"; want="$4"
  if [ "$e" -ge "$s" ]; then
    e="$s"
    if [ "$s" -gt 0 ] && [ "$(tail -c +"$s" "$f" | head -c 1 | wc -l | tr -d ' ')" = 0 ]; then
      e=$((s - $(tail -c 1048576 "$f" | LC_ALL=C awk 'END { print length($0) }')))
    fi
  fi
  a="$e"; b="$e"; n=0; c=1000000
  while [ "$a" -gt 0 ] && [ "$n" -lt "$want" ]; do
    lo=$((b - c)); [ "$lo" -lt 0 ] && lo=0
    k=0; [ "$lo" -gt 0 ] && k=1
    r=$(range "$lo" "$b" "$k" 1 | tail -n 1)
    first=$(echo "$r" | cut -f2); m=$(echo "$r" | cut -f3)
    if [ "$first" -ge "$b" ] && [ "$lo" -gt 0 ]; then c=$((c * 2)); continue; fi
    n=$((n + m)); a="$first"; b="$first"
    [ "$c" -lt 16000000 ] && c=$((c * 2))
  done
  echo "P $a $e"
  [ "$e" -gt "$a" ] && range "$a" "$e" 0 0
  ;;
results)
  shift 2
  for o in "$@"; do printf '\036%s\n' "$o"; tail -c +$((o + 1)) "$f" | head -c 65536 | head -n 1; done
  ;;
esac
true`;


// A log line written before 3.2.27 says herdr- where it now says shepherdr- (core/legacy-names.js).
const parse = (line) => { try { return JSON.parse(modernNames(line)); } catch { return null; } };
const time = (s) => Date.parse(s ?? "") || 0;

// Text Claude Code puts in a user line that the person didn't type.
const INJECTED = /^\s*(<(local-command-|system-reminder|bash-|task-notification|user-memory-input|user-prompt-submit-hook|command-message)|Caveat: The messages below|\[Request interrupted)/;
const CODEX_INJECTED = /^\s*(# AGENTS\.md instructions|<(environment_context|user_instructions|user_shell_command|turn_aborted|subagent_notification|skill|INSTRUCTIONS)\b)/;

// What the person typed, without what the CLI or herdr-core wrapped around it.
// A message another agent sent with `hc send` comes as <hc from="t3 name">text</hc>.
// Reactions travel as Herdr tag lines (taught to agents by session-note.sh):
//   the person  <hc from="person" reaction="👍" to="first words of the message"/>   (or reaction-removed=)
//   the agent   <hc react="👀" to="first words of the person's message"/>   on a line of its own
//               <hc no-reply/>   a reply that is only this shows nothing (<no-reply> too); on an Autopilot
//               wake <hc no-reply why="Waiting on your Accept of TG-2"/> puts its why on the wake's line
//   the agent   <hc suggest="yes, merge it"/>   up to three such lines last on its reply, best first: the replies the
//               person would most likely send next, shown as bubbles above the box (suggests on the agent item, at most
//               3; only the newest reply's count, none when it has none). An older agent's one line is one bubble.
// Task news Herdr sends an Assistant (shepherdr-task's news_pass) is one <shepherdr-news> tag per line:
// each is a news item of its own ({ kind: "news", ref, event, text }), shown as a slim line in
// an Assistant's chat (mods/chat newsLines()); the tags themselves never show.
// None of these lines show in the chat; the reactions show on the messages they name.
// A value ends at the quote before the next attribute or the tag's end, so a quote inside it
// (an agent quoting the person's "words" in to=) doesn't break the line (SHEP-47).
const VALUE = String.raw`"((?:[^"]|"(?!\s*\/>|\s+[\w-]+(?:="|\s*\/>)))*)"`;
const ATTRS = new RegExp(String.raw`\s+([\w-]+)(?:=${VALUE})?`, "gy");
// A tag line: the attributes of the <hc …/> it starts with, and the text after it (rest).
function tagAt(line) {
  const s = line.trim();
  if (!s.startsWith("<hc")) return null;
  const a = {};
  let i = 3;
  for (;;) {
    ATTRS.lastIndex = i;
    const m = ATTRS.exec(s);
    if (!m) break;
    a[m[1]] = m[2] ?? "";
    i = ATTRS.lastIndex;
  }
  const end = /^\s*\/>/.exec(s.slice(i));
  if (!end || i === 3 && !Object.keys(a).length) return null;
  return { a, rest: s.slice(i + end[0].length).trim() };
}
function tagOf(line) {
  const t = tagAt(line);
  return t && !t.rest ? t.a : null;
}
// A message's start, as a reaction names it: its first words, on one line, quotes made curly.
export function excerpt(text, n = 60) {
  const one = String(text ?? "").replace(/[`*_#>]/g, "").replace(/\s+/g, " ").trim().replace(/"/g, "”");
  return one.length > n ? one.slice(0, n - 1).trimEnd() + "…" : one;
}
// Does `text` start with what a reaction's `to` quotes (loose: an agent may shorten it)?
// Quotes don't count: an agent may drop them or make them curly in to= (SHEP-47).
export function names(text, to) {
  const bare = (x) => x.replace(/["“”„]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
  const a = bare(excerpt(text, 400)), b = bare(String(to ?? "").replace(/…$/, ""));
  if (!b) return false;
  return a.startsWith(b) || (b.length >= 12 && a.includes(b.slice(0, 24)));
}

// The person's reaction lines in a message, and the rest of its text.
function reactionLines(t) {
  const reactions = [], rest = [];
  for (const line of String(t).split("\n")) {
    const a = tagOf(line);
    if (a && (a.reaction || a["reaction-removed"])) reactions.push({ emoji: a.reaction ?? a["reaction-removed"], on: Boolean(a.reaction), to: a.to ?? "" });
    else rest.push(line);
  }
  return { reactions, text: rest.join("\n").trim() };
}

// A reply from the chat: its first line <hc reply-to="first words of the message"/> (older
// replies quoted the message as a "> " blockquote instead; the chat matches those to messages).
function replyOf(t) {
  const lines = String(t).split("\n");
  const a = tagOf(lines[0] ?? "");
  if (a && "reply-to" in a) return { replyTo: a["reply-to"], ...(a.task ? { replyTask: a.task } : {}), text: lines.slice(1).join("\n").trim() };
  const m = /^((?:>[^\n]*\n)+)\n*([\s\S]+)$/.exec(String(t));
  if (m) return { quoted: m[1].split("\n").map((l) => l.replace(/^>\s?/, "")).join(" ").trim(), text: m[2].trim() };
  return null;
}

// Where a message has code, fenced (```) or inline (`…`): [[start, end]]. Herdr's own tags never start inside code: a
// role template's or brief's examples there (assistant.md's <shepherdr-news> lines) are words, not tags (#589). A real
// tag may hold code (a failed check's log): only where it starts counts.
function codeRanges(t) {
  return [...String(t).matchAll(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g)].map((m) => [m.index, m.index + m[0].length]);
}
const inCode = (ranges, at) => ranges.some(([a, b]) => at >= a && at < b);
// t.replace(re, by) for the matches that start outside code.
const replaceOutsideCode = (t, re, by) => {
  const code = codeRanges(t);
  return t.replace(re, (m, ...rest) => (inCode(code, rest.find((x) => typeof x === "number")) ? m : by));
};

// Task news in a message: [{ ref, event, text }], one per <shepherdr-news task=… event=…> tag.
const unattr = (v) => String(v ?? "").replace(/&quot;/g, '"').replace(/&(?:apos|#39);/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
function newsOf(t) {
  const s = String(t), code = codeRanges(s);
  return [...s.matchAll(/<shepherdr-news\b([^>]*)>([\s\S]*?)<\/shepherdr-news\s*>/g)].filter((m) => !inCode(code, m.index)).map(([, a, text]) => ({
    ref: unattr(/\btask="([^"]*)"/.exec(a)?.[1]), event: unattr(/\bevent="([^"]*)"/.exec(a)?.[1]), text: text.trim() })).filter((n) => n.ref && n.event);
}

// An Autopilot wake in an older log (3.1's shepherdr-task sent <shepherdr-autopilot reason=…>; 3.2 has no Autopilot):
// { reason }, else null. Its words never show, and nothing shows in their place.
// Only a message that is the wake itself (the CLI may wrap it as pasted): an Assistant's brief shows the tag as an example.
function pilotOf(t) {
  const m = /^<shepherdr-autopilot\b([^>]*)>/.exec(String(t).replace(/<\/?pasted_content\b[^>]*>/g, "").trim());
  return m ? { reason: unattr(/\breason="([^"]*)"/.exec(m[1])?.[1] ?? "") } : null;
}

// Shepherdr's Recap ask (service/recap.ts): a message that is only a <shepherdr-recap> tag. It never shows; the reply it
// gets is a recap item, not a message.
const recapAsk = (t) => /^\s*<shepherdr-recap\b[^>]*>[\s\S]*<\/shepherdr-recap\s*>\s*$/.test(String(t).replace(/<\/?pasted_content\b[^>]*>/g, ""));

// A message's words, with the task news it carries (news: shown as their own lines) and the Autopilot wake it is.
function cleanUser(t) {
  if (recapAsk(t)) return { text: "", recap: true };
  const news = newsOf(t), pilot = pilotOf(t);
  const u = cleanWords(t);
  const out = news.length ? { ...(u ?? { text: "" }), news } : u;
  return pilot ? { ...(out ?? { text: "" }), pilot } : out;
}

function cleanWords(t) {
  const r = reactionLines(t);
  if (r.reactions.length) {
    const u = r.text ? cleanWords(r.text) : null;
    return { ...(u ?? { text: "" }), reactions: r.reactions };
  }
  const cmd = /<command-name>([^<]*)<\/command-name>/.exec(t);
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(t)?.[1] ?? "";
    return { text: `${cmd[1].trim()} ${args.trim()}`.trim() };
  }
  if (INJECTED.test(t)) return null;
  t = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").replace(/<\/?pasted_content\b[^>]*>\n?/g, "");
  // Another Assistant's message (shepherdr-task tell-assistant): <shepherdr-assistant from="mac/t13" machine="mac"
  // space="Home" can-reply="no">text</shepherdr-assistant>, the whole message (the CLI may wrap it as pasted).
  const peer = /^\s*<shepherdr-assistant\b([^>]*)>([\s\S]*?)<\/shepherdr-assistant\s*>\s*$/.exec(t);
  if (peer) {
    const at = (k) => unattr(new RegExp(`\\b${k}="([^"]*)"`).exec(peer[1])?.[1] ?? "");
    const from = at("from");
    if (from) return { text: peer[2].replace(/&lt;\/shepherdr-assistant/g, "</shepherdr-assistant").trim(), from,
      assistant: { machine: at("machine"), space: at("space"), reply: at("can-reply") === "yes" } };
  }
  // Task mentions (#4) come with a tag line each for the agent; the chat shows the "#4".
  t = replaceOutsideCode(t, /<hc task="[^"]*"[^>]*>[\s\S]*?<\/hc>\n?/g, "");
  // Herdr's own tags for the agent (<shepherdr-news>, <shepherdr-github>, ...), wherever they are in a
  // message: never shown, the words typed around them are. Not in code: a template's examples stay.
  t = replaceOutsideCode(t, /<(shepherdr-[\w-]+)\b[^>]*>[\s\S]*?<\/\1\s*>\n?/g, "");
  t = replaceOutsideCode(t, /<shepherdr-[\w-]+\b[^>]*\/>\n?/g, "").trim();
  if (!t) return null;
  // Herdr's own wrapper (other attributes may follow from=, e.g. reach="…").
  const hc = /^<hc\b([^>]*)>([\s\S]*?)<\/hc>$/.exec(t);
  if (hc) {
    const from = /\bfrom="([^"]*)"/.exec(hc[1])?.[1];
    // An artifact's form (mods/artifacts) says which one: "Message from Coverage". Else the
    // whole from= ("t7 herd-12-fix"): the chat names the sender from it (main.js sender()).
    const title = from === "artifact" ? /\btitle="([^"]*)"/.exec(hc[1])?.[1] : null;
    return from ? { text: hc[2].trim(), from: title || from } : null;
  }
  // A message that is one tag from end to end was written by a program, not typed.
  if (/^<([a-z][\w-]*)\b[^>]*>[\s\S]*<\/\1>$/.test(t)) return null;
  // A quote (a reply from the chat) ends where the typed text starts: the CLI may have joined them.
  t = t.replace(/^(>.*)\n(?!>|\n)/gm, "$1\n\n");
  const reply = replyOf(t);
  if (reply?.replyTo !== undefined) return { text: reply.text, replyTo: reply.replyTo, ...(reply.replyTask ? { replyTask: reply.replyTask } : {}) };
  if (reply?.quoted) return { text: t, quoted: reply.quoted, rest: reply.text };
  return t ? { text: t } : null;
}

function claudeUser(c) {
  if (typeof c === "string") return cleanUser(c);
  if (!Array.isArray(c) || c.some((b) => b?.type === "tool_result")) return null;
  // Images sent with the message (Claude Code turns an image path into one): counted, and the
  // "[Image #1]" markers it leaves in the text go.
  const images = c.filter((b) => b?.type === "image").length;
  const parts = c.filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => cleanUser(images ? b.text.replace(/\[Image #\d+\]\s*/g, "") : b.text)).filter(Boolean);
  if (!parts.length) return images ? { text: "", images } : null;
  const reactions = parts.flatMap((p) => p.reactions ?? []), news = parts.flatMap((p) => p.news ?? []);
  const pilot = parts.find((p) => p.pilot)?.pilot;
  return { text: parts.map((p) => p.text).filter(Boolean).join("\n\n"), from: parts[0].from, ...(parts[0].assistant ? { assistant: parts[0].assistant } : {}), images, reactions, news, ...(pilot ? { pilot } : {}),
    replyTo: parts[0].replyTo, ...(parts[0].replyTask ? { replyTask: parts[0].replyTask } : {}), quoted: parts[0].quoted, rest: parts[0].rest };
}

// Claude Code may show the person a message it wrote mid-turn (before a call) as a short update in other words
// (thinkingDisplay "updates"): what it wrote never reaches the log, nor its <hc react> lines. The update is a
// thinking block the terminal shows as a message, its signature naming it narration ("narration" in base64, at
// each of its three alignments): the chat shows it as the agent's message too. Real thinking stays hidden (empty
// in the log, or "summarized").
const NARRATION = /bmFycmF0aW9u|5hcnJhdGlvb|uYXJyYXRpb2/;
function narration(l, b) {
  if (b?.type !== "thinking" || typeof b.thinking !== "string" || !b.thinking.trim()) return false;
  return l.thinkingDisplay === "updates" || NARRATION.test(String(b.signature ?? "").slice(0, 80));
}

const short = (p) => {
  const s = String(p ?? "");
  const parts = s.split("/").filter(Boolean);
  return parts.length > 2 ? parts.slice(-2).join("/") : s;
};
const clip = (s, n = 90) => { s = String(s ?? "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };

// A command that publishes an artifact (mods/artifacts): the chat shows a card for it, found in
// the artifacts' registry by who published it and when.
const ARTIFACT = /\bherdr-artifact\b[^\n|;&]*\b(publish|update)\b/;

// The messages a shell command sends other agents: [{ to, text, how }], how "hc" (`hc send [flags] <terminal>
// <text>`, to a terminal), "assistant" (`shepherdr-task tell-assistant <address or space> <text>`), "reply" (`shepherdr-task
// reply <task> <text>`, the text piped in from a heredoc too) or "fix" (`shepherdr-task fix <task> [--reason <text>]`). Read
// with a small shell lexer: quotes, escapes, `;` `&&` `||` `|` and new lines between commands, heredoc bodies skipped
// (a shepherdr-task reply's taken as its text), and a text given as "$VAR" taken from a VAR=… set earlier in the same
// command. A text it can't know is left out.
const VALUED = new Set(["--if", "--timeout", "--on"]);
// shepherdr-task's options that take a value (cli.py), before or after its command
const TASK_VALUED = new Set(["--on", "--folder", "--space", "--agent", "--model", "--effort", "--reason", "--parent", "--argv", "--flags", "--reviewer"]);
// what a fix asks when it gives no reason (shepherdr-task fix's own help)
export const FIX_WORDS = "Fix what keeps its pull request from merging.";
export function sendsOf(command) {
  const s = String(command ?? "");
  if (!/\b(hc|shepherdr-task)\b/.test(s) || !/\b(send|tell-assistant|reply|fix)\b/.test(s)) return [];
  const cmds = [], vars = new Map();
  let words = [], w = null, i = 0, heredocs = [];
  // w: { text, var? (the word was only $NAME) }
  const end = () => { if (w) words.push(w); w = null; };
  const done = () => { end(); if (words.length) cmds.push(words); words = []; };
  const add = (c) => { w ??= { text: "", raw: "" }; w.text += c; };
  while (i < s.length) {
    const c = s[i];
    if (c === "\n") {
      done(); i++;
      // heredoc bodies follow the line that opened them
      for (const tag of heredocs) {
        const close = new RegExp(`^\\t*${tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m");
        const m = close.exec(s.slice(i));
        // the body is what the command before it reads (a reply's text piped in)
        const last = cmds[cmds.length - 1];
        if (last && last.stdin === undefined) last.stdin = m ? s.slice(i, i + m.index).replace(/\n$/, "") : s.slice(i);
        i = m ? i + m.index + m[0].length + 1 : s.length;
      }
      heredocs = [];
      continue;
    }
    if (c === " " || c === "\t") { end(); i++; continue; }
    if (c === ";" || c === "|" || (c === "&" && s[i - 1] !== ">" && s[i + 1] !== ">")) {
      // `cmd &` only starts it: what it may send later isn't sent by this call
      const alone = c === "&" && s[i + 1] !== "&";
      done();
      if (alone && cmds.length) cmds[cmds.length - 1].bg = true;
      i += s[i + 1] === c ? 2 : 1; continue;
    }
    if (c === "#" && !w) { while (i < s.length && s[i] !== "\n") i++; continue; }
    if (c === "<" && s[i + 1] === "<" && s[i + 2] !== "<") {
      end();
      const m = /^<<-?\s*(['"]?)([\w.-]+)\1/.exec(s.slice(i));
      if (m) { heredocs.push(m[2]); i += m[0].length; continue; }
    }
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      add(s.slice(i + 1, j < 0 ? s.length : j)); w.raw += "'"; i = j < 0 ? s.length : j + 1; continue;
    }
    if (c === '"') {
      let j = i + 1, out = "";
      while (j < s.length && s[j] !== '"') {
        if (s[j] === "\\" && '"\\$`\n'.includes(s[j + 1] ?? "")) { out += s[j + 1] === "\n" ? "" : s[j + 1]; j += 2; }
        else out += s[j++];
      }
      const raw = s.slice(i + 1, j);
      add(out); w.raw += /^\$\{?\w+\}?$/.test(raw) ? raw : "\"";
      i = j + 1; continue;
    }
    if (c === "\\") { add(s[i + 1] ?? ""); w.raw += "\\"; i += 2; continue; }
    add(c); w.raw += c; i++;
  }
  done();
  const out = [];
  // the shell's blocks open around a command: a send in a loop's or an if's body, or a function's, may never run
  // (a watcher that replies once a device turns up), so it is no message this call sent. A condition (`if hc send …`)
  // runs, outside any body.
  const blocks = [];
  for (const cmd of cmds) {
    let k = 0;
    let body = blocks.includes("body");
    for (;;) {
      const w0 = cmd[k]?.text;
      if (w0 === "if" || w0 === "while" || w0 === "until" || w0 === "for" || w0 === "select") { blocks.push("head"); k++; }
      else if (w0 === "case") { blocks.push("body"); body = true; k++; }
      else if (w0 === "then" || w0 === "do" || w0 === "else" || w0 === "elif") { if (blocks.length) blocks[blocks.length - 1] = "body"; body = true; k++; }
      else if (w0 === "fi" || w0 === "done" || w0 === "esac") { blocks.pop(); k++; body = blocks.includes("body"); }
      else if (w0 === "function" || /^[A-Za-z_][\w-]*\(\)$/.test(w0 ?? "")) { blocks.push("fn"); body = true; k = cmd.length; }
      else if (w0 === "}" && blocks[blocks.length - 1] === "fn") { blocks.pop(); k++; body = blocks.includes("body") || blocks.includes("fn"); }
      else if (w0 === "{" || w0 === "!") k++;
      else break;
    }
    if (blocks.includes("fn")) body = true;
    if (body || cmd.bg) continue;
    // NAME=value words before a command (or alone) set a variable for what follows
    while (k < cmd.length && /^[A-Za-z_]\w*=/.test(cmd[k].text)) {
      const eq = cmd[k].text.indexOf("=");
      vars.set(cmd[k].text.slice(0, eq), cmd[k].text.slice(eq + 1));
      k++;
    }
    const a = cmd.slice(k).map((x) => {
      const v = /^\$\{?(\w+)\}?$/.exec(x.raw);
      return v ? (vars.has(v[1]) ? vars.get(v[1]) : null) : x.text;
    });
    const prog = String(a[0] ?? "").split("/").pop();
    let rest = null, how = null;
    if (prog === "hc" && a[1] === "send") { rest = a.slice(2); how = "hc"; }
    else if (prog === "shepherdr-task") {
      // its command: the first word that isn't an option (or an option's value)
      const opts = new Map(), pos = [];
      for (let j = 1; j < a.length; j++) {
        const x = a[j];
        if (x === null) { pos.push(null); continue; }
        if (/^\d*>/.test(x)) { if (!/^\d*>&?\S/.test(x)) j++; continue; }
        if (x.startsWith("--")) {
          const eq = x.indexOf("=");
          if (eq > 0) opts.set(x.slice(0, eq), x.slice(eq + 1));
          else if (TASK_VALUED.has(x)) opts.set(x, a[++j]);
          else opts.set(x, true);
          continue;
        }
        pos.push(x);
      }
      const [sub, to, words] = pos;
      if (sub === "tell-assistant") { if (to && typeof words === "string" && words.trim()) out.push({ to, text: words.trim(), how: "assistant" }); }
      else if (sub === "reply") {
        const text = typeof words === "string" ? words : pos.length < 3 && typeof cmd.stdin === "string" ? cmd.stdin : null;
        if (to && typeof text === "string" && text.trim()) out.push({ to, text: text.trim(), how: "reply" });
      } else if (sub === "fix" && to && !opts.has("--withdraw")) {
        const reason = opts.get("--reason");
        if (reason !== null) out.push({ to, text: typeof reason === "string" && reason.trim() ? reason.trim() : FIX_WORDS, how: "fix" });
      }
      continue;
    }
    if (!rest) continue;
    const args = [];
    for (let j = 0; j < rest.length; j++) {
      const x = rest[j];
      if (x === null) { args.push(null); continue; }
      if (/^\d*>/.test(x) || x === ">" ) { if (!/^\d*>&?\S/.test(x)) j++; continue; }
      if (x.startsWith("--")) { if (VALUED.has(x)) j++; continue; }
      args.push(x);
    }
    const [to, text] = args;
    if (to && typeof text === "string" && text.trim()) out.push({ to, text: text.trim(), how });
  }
  return out;
}

// A Bash call's result when the command went on in the background instead of ending (past its timeout, or put there).
const MOVED = /\bmoved to the background\b|^Command running in background with ID:/im;

// One tool call in words: its kind (for the summary) and a line for the open row.
// A command that only waits (hc wait, sleep): what it waits for, in words; else null. While
// it runs the agent is waiting, not busy: a message wakes it (hc wait returns on one).
function waitWords(command, description) {
  const w = /(?:^|[;&|(]\s*)(hc\s+wait\b[^;&|)]*|sleep\s+\d+)/.exec(String(command ?? ""));
  if (!w) return null;
  if (description) return description;
  if (/--children/.test(w[1])) return "Waiting for workers";
  const who = /hc\s+wait\s+([^\s-][^\s]*)/.exec(w[1])?.[1];
  return who ? `Waiting for ${who}` : "Waiting";
}

// A command in a few words: "bun test", "git status".
export const cmdWords = (c) => clip(String(c ?? "").replace(/^(cd [^&;]+(&&|;)\s*)+/, "").split(/\s*(?:&&|\|\||;|\|)\s*/)[0], 48);
const base = (p) => String(p ?? "").split("/").filter(Boolean).pop() ?? "";
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return clip(u, 40); } };

// One tool call in words: its kind (for the summary), a line for the open row, and what it is
// doing (for the working line: "Editing main.js", "Run the auth tests").
// An MCP tool's name as Claude Code and Codex give it to the model, mcp__<server>__<tool> -> { server, tool }, or null.
export function mcpTool(name) {
  const m = /^mcp__(.+?)__(.+)$/.exec(String(name ?? ""));
  return m ? { server: m[1], tool: m[2] } : null;
}

function claudeStep(name, input = {}) {
  switch (name) {
    case "Read": return { kind: "read", line: `Read ${short(input.file_path)}`, doing: `Reading ${base(input.file_path)}` };
    case "Edit": case "MultiEdit": case "NotebookEdit":
      return { kind: "edit", line: `Edited ${short(input.file_path ?? input.notebook_path)}`, doing: `Editing ${base(input.file_path ?? input.notebook_path)}` };
    case "Write": return { kind: "edit", line: `Wrote ${short(input.file_path)}`, doing: `Writing ${base(input.file_path)}` };
    case "Bash": {
      const line = input.description ? `${input.description}: ${clip(input.command, 80)}` : `Ran ${clip(input.command, 80)}`;
      // `shell`: what it is, should it move to the background mid-run (Claude Code does so when a
      // message comes while it runs).
      const shell = { kind: "shell", label: input.description || cmdWords(input.command), cmd: String(input.command ?? "") };
      // A job left running in the background: the turn goes on; the chat watches the job.
      if (input.run_in_background) return { kind: "run", line, doing: `Started ${shell.label}`, bg: shell, shell };
      const wait = waitWords(input.command, input.description);
      return { kind: "run", line, doing: wait ?? (input.description || `Running ${cmdWords(input.command)}`), waiting: Boolean(wait), shell };
    }
    // A watcher runs its command in the background and tells the agent each line it prints.
    case "Monitor": return { kind: "tool", line: `Watched ${clip(input.description ?? input.command, 70)}`,
      doing: `Watching ${clip(input.description ?? input.command ?? "", 50)}`.trim(), waiting: true,
      bg: { kind: "monitor", label: clip(input.description || cmdWords(input.command), 60), cmd: String(input.command ?? "") } };
    case "Grep": return { kind: "search", line: `Searched for “${clip(input.pattern, 50)}”`, doing: `Searching for “${clip(input.pattern, 40)}”` };
    case "Glob": return { kind: "search", line: `Looked for ${clip(input.pattern, 60)}`, doing: `Looking for ${clip(input.pattern, 40)}` };
    case "WebSearch": return { kind: "web", line: `Searched the web for “${clip(input.query, 60)}”`, doing: `Searching the web for “${clip(input.query, 40)}”` };
    case "WebFetch": return { kind: "web", line: `Opened ${clip(input.url, 80)}`, doing: `Reading ${host(input.url)}` };
    // A helper it waits on (one launched to run on its own answers at once: then the call is over).
    case "Agent": case "Task": return { kind: "agent", line: `Asked a helper: ${clip(input.description, 70)}`,
      doing: input.description ? `Waiting for helper: ${clip(input.description, 50)}` : "Waiting for a helper", waiting: true };
    case "TodoWrite": {
      const now = (Array.isArray(input.todos) ? input.todos : []).find((x) => x?.status === "in_progress");
      return { kind: "plan", line: "Updated its plan", doing: clip(now?.activeForm || now?.content, 60) || "Planning" };
    }
    case "TaskCreate": case "TaskUpdate": return { kind: "plan", line: "Updated its plan", doing: clip(input.activeForm, 60) || "Planning" };
    case "AskUserQuestion": return null;
  }
  const mcp = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(name);
  if (mcp) return { kind: "tool", line: `Used ${mcp[1]}: ${mcp[2]}`, doing: `${mcp[2].replace(/[_-]+/g, " ")} (${mcp[1]})` };
  return { kind: "tool", line: `Used ${name}`, doing: input.description ? clip(input.description, 60) : `Using ${name}` };
}

// A Codex call's shell command(s), as one text (sendsOf reads it), else "".
function codexCommand(args) {
  let a = args;
  if (typeof a === "string") { try { a = JSON.parse(a); } catch { return a; } }
  if (!a || typeof a !== "object") return "";
  const c = a.cmd ?? a.command ?? a.input ?? "";
  return Array.isArray(c) ? (/^(ba|z)?sh$/.test(c[0]) && c[1]?.startsWith("-") ? c.slice(2).join(" ") : c.map((x) => /\s/.test(x) ? `'${String(x).replace(/'/g, "'\\''")}'` : x).join(" ")) : String(c);
}

function codexStep(name, args) {
  let a = args;
  if (typeof a === "string") a = parse(a) ?? { input: a };
  a = a ?? {};
  if (name === "shell" || name === "exec_command" || name === "local_shell" || name === "container.exec") {
    const cmd = Array.isArray(a.command) ? a.command.join(" ") : a.cmd ?? a.command ?? "";
    const plain = String(cmd).replace(/^(bash|sh|zsh) -l?c /, "");
    const wait = waitWords(plain);
    return { kind: "run", line: `Ran ${clip(plain, 80)}`, doing: wait ?? `Running ${cmdWords(plain)}`, waiting: Boolean(wait) };
  }
  if (name === "exec") {
    // Code mode: a script that runs commands (tools.exec_command({cmd: "..."})).
    const cmds = [...String(a.input ?? args ?? "").matchAll(/exec_command\(\{\s*cmd:\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/\\"/g, '"'));
    if (cmds.length) return { kind: "run", line: cmds.map((c) => `Ran ${clip(c, 80)}`).join("\n"), doing: `Running ${cmdWords(cmds[cmds.length - 1])}`, count: cmds.length };
    return { kind: "run", line: "Ran a script", doing: "Running a script" };
  }
  if (name === "apply_patch") {
    const files = [...String(a.input ?? args ?? "").matchAll(/\*\*\* (?:Update|Add|Delete) File: (.+)/g)].map((m) => short(m[1]));
    return { kind: "edit", line: files.length ? `Edited ${files.join(", ")}` : "Edited files", doing: files.length ? `Editing ${files.map(base).slice(0, 3).join(", ")}` : "Editing files", count: Math.max(1, files.length) };
  }
  if (name === "web_search" || name === "web.run") return { kind: "web", line: "Searched the web", doing: "Searching the web" };
  if (name === "update_plan") return { kind: "plan", line: "Updated its plan", doing: "Planning" };
  if (name === "spawn_agent") return { kind: "agent", line: `Asked a helper: ${clip(a.task ?? a.message ?? a.prompt ?? "", 70)}`, doing: "Starting a helper", spawn: clip(a.task ?? a.message ?? a.prompt ?? "a helper", 60) };
  if (name === "wait_agent") return { kind: "agent", line: "Waited for helpers", doing: "Waiting for helpers", waiting: true };
  return { kind: "tool", line: `Used ${name}`, doing: `Using ${name}` };
}

// The conversation in one log, built from LOG's records ({ off, kind, data }) in file order.
// Items (ids come from byte offsets, so they stay the same when earlier pages are added):
//   { kind: "user", id, text, from?, at, images, paths? }   { kind: "agent", id, text, at, suggests? }
//   (images: how many were sent; paths: where the ones Claude Code read from files came from;
//   replyTo: the start of the message it answers; replyTask: the task it answers, when it replies to a task)
//   { kind: "mark", id }  (a message of only reactions: ends the turn, shows nothing)
//   { kind: "news", id, at, ref, event, text }  (one line of task news Herdr told an Assistant)
//   { kind: "recap", id, at, text, own? }  (a short recap of what happened: Claude Code's own (own), or the reply to
//   Shepherdr's Recap ask)   { kind: "heads", id, at, text }  (a heads-up note Claude Code wrote, not a message)
//   { kind: "sent", id, at, to, text, how, call?, state?, why? }  (a message the agent sent another agent: sendsOf();
//   call: the call that sent it; state: delivered | waiting | failed once its result says, why: in words)
//   a user item's from: who sent it (another agent's address); assistant: { machine, space, reply } when it is
//   another Assistant's (<shepherdr-assistant>)
//   { kind: "pilot", id, at, reason, steps, said, quiet }  (an older log's Autopilot wake: shown nowhere)
//   { kind: "tools", id, steps: [{ id, kind, line, out? }] }  (calls in a row, between texts;
//                                             out: where the call's result line is)
//   { kind: "ask", id, text, questions?, closed? }  (the agent's own question tool, Codex's with its questions; closed once its dialog
//                                          is gone: "answered" | "dismissed")   { kind: "error", id, text }
//   { kind: "command", id, at, text, state, out? }  (a `!` command the person ran in the agent's shell: running | done |
//                                          failed, out: what it printed, its end kept when long)
// `doing` is what it does right now (the last call not answered yet), for the status line.
// `meta` is what the agent runs on, from its newest lines: { model, effort, speed, used, window }
// (used: tokens in its context window now; window: that window's size when the log says it;
// at: when the model was last named).
// What a Claude Code /model, /effort or /fast said it switched to (its <local-command-stdout>), as log meta: the model as
// the id its turns name ("Set model to `Opus 5.5 (1M context)`" → claude-opus-5-5, alias claude-opus-5-5[1m]: the
// row, 1M or not), the level, the speed; or null.
export function claudeSwitch(text) {
  const t = String(text ?? "").replace(/<\/?local-command-stdout>/g, "");
  let m = /^Set model to `?([A-Z][a-z]+) (\d+)(?:\.(\d+))?(?: \(([^)]*)\))?`?/.exec(t);
  if (m) {
    const model = `claude-${m[1].toLowerCase()}-${m[2]}${m[3] ? `-${m[3]}` : ""}`;
    return { model, alias: /1M/i.test(m[4] ?? "") ? `${model}[1m]` : model };
  }
  m = /^(?:Set effort level to|Effort level set to) (\w+)/.exec(t);
  if (m) return { effort: m[1] };
  m = /^(?:↯\s*)?Fast mode (ON|OFF)\b/.exec(t);
  if (m) {
    const model = /model set to (.+?)(?:\s+·|$)/i.exec(t)?.[1];
    return { speed: m[1] === "ON" ? "fast" : "standard", ...(model ? claudeSwitch("Set model to " + model) : {}) };
  }
  return null;
}

// A `!` command the person ran in the agent's own shell (Claude Code's bash mode, Codex's `!`), from a user line's
// text. Claude Code logs it as two lines: <bash-input>cmd</bash-input>, then <bash-stdout>…</bash-stdout><bash-stderr>…
// </bash-stderr> (all it printed goes to stdout when it ran fine, to stderr when it failed; both empty: it failed
// silently; "(Bash completed with no output)": fine, nothing printed). Codex logs one: <user_shell_command><command>…
// </command><result>Exit code: N … Output: …</result></user_shell_command>.
// -> { cmd } (it started), { out, state } (what it printed: done | failed), { cmd, out, state } (both), or null.
const CMD_OUT = 8000;
const cmdOut = (s) => {
  const t = String(s ?? "").replace(/\s+$/, "");
  return t.length > CMD_OUT ? `…${t.slice(-CMD_OUT)}` : t;
};
export function shellRun(text) {
  const t = String(text ?? "");
  let m = /^\s*<bash-input>([\s\S]*)<\/bash-input>\s*$/.exec(t);
  if (m) return m[1].trim() ? { cmd: m[1].trim() } : null;
  m = /^\s*<bash-stdout>([\s\S]*?)<\/bash-stdout>\s*<bash-stderr>([\s\S]*?)<\/bash-stderr>\s*$/.exec(t);
  if (m) {
    const stdout = m[1].trim() === "(Bash completed with no output)" ? "" : m[1];
    const ok = Boolean(m[1].trim());
    return { out: cmdOut(ok ? stdout || m[2] : m[2]), state: ok ? "done" : "failed" };
  }
  m = /^\s*<user_shell_command>\s*<command>([\s\S]*?)<\/command>\s*(?:<result>([\s\S]*?)<\/result>)?\s*<\/user_shell_command>\s*$/.exec(t);
  if (m && m[1].trim()) {
    const r = m[2] ?? "";
    const code = /^\s*Exit code:\s*(-?\d+)/m.exec(r);
    const out = /^Output:\n?([\s\S]*)$/m.exec(r);
    return { cmd: m[1].trim(), out: cmdOut(out ? out[1] : r.trim()), state: code && code[1] === "0" ? "done" : "failed" };
  }
  return null;
}

export class Conversation {
  constructor(kind) {
    this.kind = kind;
    this.items = [];
    // The Autopilot wake (an older log's) whose turn runs now.
    this.pilot = null;
    this.replies = new Map();
    this.calls = new Map();
    this.open = new Map();
    this.doing = null;
    this.meta = {};
    // Reactions by message id: [{ emoji, by: "you" | "agent" }].
    this.reactions = new Map();
    // The suggested replies (a list) the agent's words so far ended with (agentText), until the reply takes it.
    this.suggestion = null;
    // Calls that only wait, while open (`waiting`: the newest open call is one); and the jobs
    // the agent left running in the background, until their end is logged: { id (its call),
    // task (Claude Code's task id, once its result says), kind: "shell" | "monitor", label, cmd,
    // at } (core/bg-jobs.js checks they still run). `stops`: the agent's own TaskStop calls.
    this.waits = new Set();
    this.waiting = false;
    this.bg = [];
    this.stops = new Map();
    // Claude Code's own helpers (Agent/Task calls) by call id: { desc, done }. One launched to
    // run on its own is done when its task-notification comes.
    this.helpers = new Map();
    // The messages each call sent other agents (sent()), by its id, until its result says whether they got there.
    this.sentBy = new Map();
    // the rows each such call made (not the ones it sent again), to take back when its command went on in the background
    this.madeBy = new Map();
    this.questions = new Map();
    this.asyncQuestions = new Map();
    this.asyncQuestionCalls = new Map();
    // Claude Code's queue of what was typed while it works, in order: { id, raw, at, text?,
    // images? } (text only for the person's words; a job's end has a place too).
    this.queue = [];
  }

  push(item) {
    this.items.push(item);
    return item;
  }

  // A call to an MCP tool (mcp__<server>__<tool>): a place for its view, should it have one (MCP Apps; the service
  // finds the call shepherdr-mcp kept, service/mcp/records.js matchCall): { kind: "app", id, at, server, tool, input }.
  mcpApp(name, input, off, at) {
    const m = mcpTool(name);
    if (m) this.push({ kind: "app", id: `mcp${off}`, at, server: m.server, tool: m.tool, input: input ?? {} });
  }

  // A `!` command the person ran (shellRun): its row ({ kind: "command", id, at, text, state, out? }), running until
  // what it printed comes. A command whose end never came (cut from the log) shows as done once the chat moves on.
  command(run, off, at) {
    const open = this.items.findLast((x) => x.kind === "command" && x.state === "running");
    if (run.cmd) {
      if (open) open.state = "done";
      this.push({ kind: "command", id: `k${off}`, at, text: run.cmd, state: run.state ?? "running", ...(run.state ? { out: run.out } : {}) });
    } else if (open) {
      open.state = run.state;
      open.out = run.out;
    }
  }

  // The messages a command sent other agents (sendsOf), each its own item after the call's row:
  // { kind: "sent", id, at, to, text, how }.
  // call: the call that ran it; its step is the message's own row now (relay: the tools row leaves it out, not said
  // twice), and its result says whether it was delivered (delivery()).
  sent(command, off, at, call = null) {
    const sends = sendsOf(command);
    if (!sends.length) return;
    const step = call ? this.calls.get(call) : null;
    if (step) step.relay = true;
    // A send tried again (`|| hc send …`, or `--force` after a refusal) shows once: one already sent this turn.
    const turn = this.items.slice(this.items.findLastIndex((x) => x.kind === "user" || x.kind === "mark") + 1);
    const by = (x) => {
      if (!call) return;
      x.call = call;
      this.sentBy.set(call, [...(this.sentBy.get(call) ?? []), x]);
      if (this.sentBy.size > 200) this.sentBy.delete(this.sentBy.keys().next().value);
    };
    sends.forEach((m, i) => {
      const again = turn.find((x) => x.kind === "sent" && x.to === m.to && x.text === m.text);
      if (again) { delete again.state; delete again.why; by(again); return; }
      const x = turn[turn.push(this.push({ kind: "sent", id: `s${off}:${i}`, at, ...m })) - 1];
      by(x);
      if (call) {
        this.madeBy.set(call, [...(this.madeBy.get(call) ?? []), x]);
        if (this.madeBy.size > 200) this.madeBy.delete(this.madeBy.keys().next().value);
      }
    });
  }

  // What the call that sent messages printed (its result's words; failed: it exited with an error): whether they
  // were delivered. Herdr's words: tell-assistant's "Delivered to …" / "Not delivered yet, held for …" (the person is
  // writing to it, or its agent stopped and it waits for the next) / "Not delivered to …: why"; reply's "…: sent to t3";
  // hc send's error. A send whose call has no result yet has no state; one answered with none of these words is
  // delivered (feed()).
  delivery(call, words, failed) {
    const mine = this.sentBy.get(call);
    if (!mine?.length) return;
    const t = String(words ?? "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trim();
    // The command went on in the background before it ended (Claude Code moves one past its timeout there): whether
    // it sends anything is unknown, so its messages are no rows; the call shows as an ordinary command.
    if (!failed && MOVED.test(t)) {
      const gone = new Set(this.madeBy.get(call) ?? []);
      for (let i = this.items.length - 1; i >= 0; i--) if (gone.has(this.items[i])) this.items.splice(i, 1);
      this.madeBy.delete(call);
      for (const x of mine) { delete x.state; delete x.why; delete x.call; }
      this.sentBy.delete(call);
      const step = this.calls.get(call) ?? this.items.flatMap((x) => (x.kind === "tools" ? x.steps : [])).find((x) => x.id === call);
      if (step) delete step.relay;
      return;
    }
    const no = /Not delivered to [^:\n]*: ?([^\n]*)/.exec(t);
    let state = "delivered", why = "";
    if (/Not delivered yet|\bheld for\b|\bkept for\b|"held":\s*true/.test(t)) {
      state = "waiting";
      why = /: (the person is writing[^\n.;]*|its agent[^\n.;]*|\S+ can't be reached from here)/.exec(t)?.[1] ?? "";
    } else if (no || failed) {
      state = "failed";
      why = (no?.[1] ?? t.split("\n").map((l) => l.replace(/^(Error|error|shepherdr-task|hc):\s*/, "").trim()).find((l) => l && !/^Exit code/.test(l)) ?? "").replace(/\.$/, "");
    }
    for (const x of mine) { x.state = state; if (why) x.why = why.slice(0, 200); else delete x.why; }
  }

  // Tool calls in a row join the last item when it is a tools row.
  step(id, off, st, helper = null) {
    if (!st) return;
    const last = this.items[this.items.length - 1];
    const s = { id, kind: st.kind, line: st.line, count: st.count ?? 1, helper, ...(st.shell ? { shell: st.shell, at: st.at } : {}) };
    if (last?.kind === "tools") last.steps.push(s);
    else this.push({ kind: "tools", id: `t${off}`, steps: [s] });
    if (this.pilot) this.pilot.steps++;
    this.calls.set(id, s);
    this.open.set(id, st.doing);
    if (st.waiting) this.waits.add(id);
    if (st.bg) this.bg = [...this.bg.slice(-20), { id, ...st.bg, at: st.at ?? Date.now() }];
    if (this.open.size > 50) this.open.delete(this.open.keys().next().value);
    this.doing = st.doing;
    this.waiting = Boolean(st.waiting);
  }

  // The agent's own question, by its call id: once the call has its result the dialog is gone,
  // answered or not (`closed`: "answered" | "dismissed").
  asked(id, item) {
    this.push(item);
    this.questions.set(id, item);
    if (this.questions.size > 20) this.questions.delete(this.questions.keys().next().value);
  }

  done(id, off) {
    const q = this.questions.get(id);
    if (q) q.closed ??= "dismissed";
    const s = this.calls.get(id);
    if (s) { s.out = off; this.calls.delete(id); }
    this.waits.delete(id);
    if (!this.open.delete(id)) return;
    this.doing = this.open.size ? [...this.open.values()].pop() : null;
    this.waiting = this.open.size ? this.waits.has([...this.open.keys()].pop()) : false;
  }

  user(id, u) {
    this.waiting = false;
    // the Recap ask: its turn's words are the recap (recapping); anything else said to it ends that
    this.recapping = Boolean(u?.recap);
    if (u?.recap) return;
    // taken from the queue: it shows as said now
    const q = u?.text ? this.queue.findIndex((x) => x.text === u.text) : -1;
    if (q >= 0) this.queue.splice(q, 1);
    for (const r of u?.reactions ?? []) this.react("you", r);
    // Task news: an item per line, at the moment Herdr told it.
    (u?.news ?? []).forEach((n, i) => this.push({ kind: "news", id: `${id}:n${i}`, at: u.at, ...n }));
    // An Autopilot wake (an older log's): an item no chat shows; anything else said to it
    // ends that wake's watch.
    this.pilot = null;
    if (u?.pilot) {
      this.pilot = { kind: "pilot", id: `${id}:p`, at: u.at, reason: u.pilot.reason, steps: 0, said: false, quiet: false };
      this.push(this.pilot);
    }
    // Only reactions: nothing to show, but the agent's turn before it is over (its actions and
    // pills stay while it answers, and its answer is a turn of its own).
    if (!u?.text && !u?.images) { if (u?.reactions?.length) this.push({ kind: "mark", id }); return; }
    // A reply names the message it answers. An old blockquote reply counts when it matches an
    // earlier message's start; else it stays a quote.
    let text = u.text, replyTo = u.replyTo ?? null;
    if (u.quoted && this.items.some((x) => (x.kind === "user" || x.kind === "agent") && x.text && names(x.text, u.quoted.slice(0, 60)))) {
      replyTo = u.quoted;
      text = u.rest;
    }
    // Claude Code logged this very message already, taken in mid-turn (its queued_command), and logs it again when a
    // stopped turn hands it back (or the other way round): it is one message, shown once. The same words again after
    // the agent answered, or a while later, are a message of their own.
    const li = this.items.findLastIndex((x) => x.kind === "user");
    const prev = li >= 0 ? this.items[li] : null;
    if (prev && prev.text === text && !prev.from && !u.from && (prev.images || 0) === (u.images || 0) && Math.abs((u.at ?? 0) - (prev.at ?? 0)) < 10 * 60_000
      && !this.items.slice(li + 1).some((x) => x.kind === "agent" || x.kind === "ask" || x.kind === "user")) return;
    // a new message from the person: no step of an earlier turn is still running (SHEP-430)
    this.open.clear();
    this.waits.clear();
    this.push({ kind: "user", id, text, replyTo, ...(u.replyTask && replyTo === u.replyTo ? { replyTask: u.replyTask } : {}), from: u.from, ...(u.assistant ? { assistant: u.assistant } : {}), at: u.at, images: u.images || 0 });
    this.doing = null;
  }

  // A change to Claude Code's queue: enqueue adds, dequeue takes the oldest, remove takes that
  // one (taken in mid-turn).
  queueOp(l, off) {
    const c = typeof l.content === "string" ? l.content : "";
    if (l.operation === "enqueue") {
      // its pictures are "[Image #1]" markers in the words there
      const images = (c.match(/\[Image #\d+\]/g) ?? []).length;
      const u = c && !c.includes("<task-notification>") ? claudeUser(c.replace(/\[Image #\d+\]\s*/g, "")) : null;
      if (u || images) this.queue.push({ id: `q${off}`, raw: c, at: time(l.timestamp), text: u?.text ?? "", images });
      else this.queue.push({ id: `q${off}`, raw: c, at: time(l.timestamp) });
      if (this.queue.length > 50) this.queue.shift();
    } else if (l.operation === "dequeue" || !c) this.queue.shift();
    else {
      const i = this.queue.findIndex((x) => x.raw === c);
      if (i >= 0) this.queue.splice(i, 1);
    }
  }

  // What the person typed that waits in the queue for the agent to take: [{ id, text, images, at }].
  queued() {
    return this.queue.filter((x) => x.text !== undefined);
  }

  // The helpers still running: [{ desc }]. One silent for three hours is taken as gone (its
  // session ended without telling).
  running() {
    const old = Date.now() - 3 * 3600000;
    return [...this.helpers.values()].filter((h) => !h.done && (!h.at || h.at > old));
  }

  // A call that left a job running in the background (its result named the task): a shell started
  // so, or one moved there mid-run, gets its task id.
  backgrounded(id, task) {
    const j = this.bg.find((x) => x.id === id);
    if (j) { j.task = task; return; }
    const s = this.calls.get(id);
    if (s?.shell) this.bg = [...this.bg.slice(-20), { id, task, ...s.shell, at: s.at ?? Date.now() }];
  }

  // A background job ended (by its call id or its task id): a shell, a watcher, a helper.
  ended(id, task) {
    if (id) { const h = this.helpers.get(id); if (h) h.done = true; }
    // #1101: a background agent's end note may name it by its task id alone.
    if (task) for (const h of this.helpers.values()) if (h.task === task) h.done = true;
    this.bg = this.bg.filter((j) => !(id && j.id === id) && !(task && j.task === task));
  }

  // Claude Code's note to the agent that a job ended (<task-notification>). A watcher's note of
  // one line it printed (no status) isn't an end.
  notified(text) {
    // a job's end wakes it: a turn of its own, not the recap's
    this.recapping = false;
    const id = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(text)?.[1];
    const task = /<task-id>([^<]+)<\/task-id>/.exec(text)?.[1];
    if (id || (task && /<status>/.test(text))) this.ended(id ?? null, /<status>/.test(text) ? task ?? null : null);
  }

  // What the person wrote to answer the agent, as their own message right after its question:
  // a question's answer in their words (an option picked on the card is not a message), or the
  // words that declined a request (mods/chat cards.js replyWith()).
  answers(l, off) {
    const at = time(l.timestamp);
    const said = [];
    const r = l.toolUseResult;
    if (r && typeof r === "object" && r.answers && typeof r.answers === "object") {
      const qs = Array.isArray(r.questions) ? r.questions : [];
      for (const [q, a] of Object.entries(r.answers)) {
        const labels = (qs.find((x) => x?.question === q)?.options ?? []).flatMap((o) => {
          const l = String(o?.label ?? o).trim();
          return [l, l.replace(/\s*\(recommended\)\s*$/i, "")];
        });
        const picked = String(a ?? "").split(",").map((x) => x.trim()).filter(Boolean);
        if (a && !(picked.length && picked.every((x) => labels.includes(x)))) said.push(String(a).trim());
      }
    }
    for (const b of l.message.content) {
      if (b?.type !== "tool_result") continue;
      const words = typeof b.content === "string" ? b.content : Array.isArray(b.content) ? b.content.map((x) => x?.text ?? "").join("\n") : "";
      this.delivery(String(b.tool_use_id ?? ""), words, b.is_error === true);
      // Its question got an answer: picked, written, or words from the chat (not dismissed).
      const q = this.questions.get(String(b.tool_use_id ?? ""));
      if (q) q.closed = "answered";
      const c = typeof b.content === "string" ? b.content : Array.isArray(b.content) ? b.content.map((x) => x?.text ?? "").join("\n") : "";
      const m = /wrote in the chat instead: ([\s\S]*)$/.exec(c);
      if (m && m[1].trim()) said.push(m[1].trim());
    }
    if (said.length) { this.waiting = false; this.push({ kind: "user", id: `ua${off}`, text: said.join("\n\n"), at, answer: true }); }
  }

  // A reaction lands on the latest message its `to` names: any message for the person's
  // reactions, the person's for the agent's.
  react(by, r) {
    const kinds = by === "you" ? ["agent", "user"] : ["user"];
    const target = [...this.items].reverse().find((x) => kinds.includes(x.kind) && x.text && names(x.text, r.to));
    if (!target) return;
    const list = (this.reactions.get(target.id) ?? []).filter((x) => !(x.by === by && x.emoji === r.emoji));
    if (r.on !== false) list.push({ emoji: r.emoji, by });
    this.reactions.set(target.id, list);
  }

  // The suggested replies a reply ends with: { suggests } for its item (at most 5, in order: one per option when it
  // asks with options; the page shows at most 3 otherwise), else nothing. Taken once.
  takeSuggest() {
    const s = this.suggestion;
    this.suggestion = null;
    return s?.length ? { suggests: s.slice(0, 5) } : {};
  }

  // What the agent wrote, without its reaction and no-reply lines (those act instead).
  agentText(text) {
    const out = [];
    // the newest words decide: a suggestion belongs to the reply it ends, never to an earlier block's words
    this.suggestion = null;
    let fenced = false;
    for (const line of String(text).split("\n")) {
      // The suggestion line: kept for the reply (takeSuggest), never shown. An empty one counts as none; in a code
      // block it is just words.
      if (line.trim().startsWith("```")) fenced = !fenced;
      const sug = !fenced ? tagOf(line) : null;
      if (sug && "suggest" in sug) {
        const one = unattr(sug.suggest).replace(/\s+/g, " ").trim();
        if (one && !(this.suggestion ??= []).includes(one)) this.suggestion.push(one);
        continue;
      }
      // A react tag also counts at the start of a paragraph, its words after it on the same line;
      // one that still doesn't read (a broken tag) never shows as text either, only what follows it.
      const t = /^\s*<hc\s/.test(line) ? tagAt(line) : null;
      if (t?.a.react || /^\s*<hc\s+react=/.test(line)) {
        const end = line.indexOf("/>");
        if (t?.a.react) this.react("agent", { emoji: t.a.react, to: t.a.to ?? "", on: true });
        const rest = t ? t.rest : end < 0 ? "" : line.slice(end + 2).trim();
        if (rest) out.push(rest);
        continue;
      }
      const a = tagOf(line);
      // <no-reply> too (an Assistant's answer to task news it has nothing to add to).
      if (!(a && "no-reply" in a) && !/^<hc\s+no-reply\s*\/>/.test(line.trim()) && !/^<\/?no-reply\b/.test(line.trim())) out.push(line);
      else if (this.pilot) { this.pilot.quiet = true; if (a?.why) this.pilot.why = unattr(a.why); }
    }
    const said = out.join("\n").trim();
    if (said && this.pilot) this.pilot.said = true;
    return said;
  }

  feed(records) {
    for (const r of records) {
      if (r.kind === "R") {
        const ids = r.data.split(" ").filter(Boolean);
        const async = ids.includes("ASYNC");
        const task = ids.find((x) => x.startsWith("TASK="))?.slice(5);
        for (const id of ids) {
          if (id === "ASYNC" || id.startsWith("TASK=")) continue;
          if (task) this.backgrounded(id, task);
          // A background call answered without a task id never started (cancelled, denied, failed): no job.
          else this.bg = this.bg.filter((j) => j.id !== id || j.task);
          // The agent stopped a job itself (TaskStop): gone once that call is answered.
          if (this.stops.has(id)) { this.ended(null, this.stops.get(id)); this.stops.delete(id); }
          // A helper that answered (not one launched to run on its own) is done.
          const h = this.helpers.get(id);
          if (h && !async) h.done = true;
          if (h && task) h.task = task;
          // a send's call answered: delivered, unless its words (read whole next, delivery()) say otherwise
          for (const x of this.sentBy.get(id) ?? []) if (!x.state) x.state = "delivered";
          this.done(id, r.off);
        }
        continue;
      }
      if (r.kind === "N") {
        const [id, task] = r.data.split(" ").map((x) => (x === "-" ? null : x));
        this.ended(id ?? null, task ?? null);
        continue;
      }
      if (r.kind === "T") {
        // A call too big to send whole: its name and small fields ("file_path=…").
        const [name, ...all] = r.data.split("\x1f");
        const callId = all.find((f) => f.startsWith("="))?.slice(1);
        const fields = all.filter((f) => !f.startsWith("="));
        const input = Object.fromEntries(fields.map((f) => { const i = f.indexOf("="); let v = f.slice(i + 1); try { v = JSON.parse(`"${v.replace(/\\$/, "")}"`); } catch {} return [f.slice(0, i), v]; }));
        if (name) this.step(callId || `big${r.off}`, r.off, claudeStep(name, input) ?? { kind: "tool", line: `Used ${name}`, doing: "Working" });
        continue;
      }
      const l = parse(r.data);
      if (!l || typeof l !== "object") continue;
      if (this.kind === "codex") this.codex(l, r.off); else this.claude(l, r.off);
    }
  }

  claude(l, off) {
    if (l.isSidechain) return;
    // the CLI version that wrote it (Update <agent>: core/agent-update.js runningVersion)
    if (typeof l.version === "string" && l.timestamp) this.meta = { ...this.meta, version: l.version, versionAt: time(l.timestamp) };
    // a /model, /effort or /fast run in place (SHEP-181): what it runs on from now, before its next turn says so
    const local = l.type === "user" && typeof l.message?.content === "string" ? l.message.content : l.type === "system" && l.subtype === "local_command" && typeof l.content === "string" ? l.content : null;
    if (local?.startsWith("<local-command-stdout>")) {
      const meta = claudeSwitch(local);
      if (meta) this.meta = { ...this.meta, ...meta, at: time(l.timestamp), settingsAt: time(l.timestamp) };
    }
    if (l.type === "queue-operation") { this.queueOp(l, off); return; }
    if (l.type === "system") {
      // its own recap (written when you come back after a while) and its heads-up notes, without their settings hint
      const text = typeof l.content === "string" ? l.content.replace(/\s*\(disable recaps in \/config\)\s*$/i, "").replace(/\s*·\s*turn off with .*$/i, "").trim() : "";
      if (text && l.subtype === "away_summary") this.push({ kind: "recap", id: `r${off}`, text, at: time(l.timestamp), own: true });
      else if (text && l.subtype === "informational") this.push({ kind: "heads", id: `h${off}`, text, at: time(l.timestamp) });
      return;
    }
    if (l.type === "user" && l.origin?.kind === "task-notification") {
      // A helper or a background job finished (Claude Code tells the agent so): it's done.
      const c = l.message?.content;
      this.notified(typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => b?.text ?? "").join("\n") : "");
      return;
    }
    if (l.type === "user") {
      // After a message with images, Claude Code notes where each came from: the chat shows them.
      if (l.isMeta) {
        const c = l.message?.content;
        const texts = typeof c === "string" ? [c] : Array.isArray(c) ? c.filter((b) => b?.type === "text").map((b) => b.text) : [];
        const last = this.items[this.items.length - 1];
        for (const t of texts) {
          const m = /^\[Image: source: (.+)\]$/.exec(String(t ?? "").trim());
          if (m && last?.kind === "user") (last.paths ??= []).push(m[1]);
        }
        return;
      }
      if (l.isCompactSummary || l.isVisibleInTranscriptOnly) return;
      // a `!` command the person ran in its shell (bash mode): its own row, with what it printed
      const run = typeof l.message?.content === "string" ? shellRun(l.message.content) : null;
      if (run) { this.command(run, off, time(l.timestamp)); return; }
      if (Array.isArray(l.message?.content) && l.message.content.some((b) => b?.type === "tool_result")) { this.answers(l, off); return; }
      if (l.origin?.kind && l.origin.kind !== "human") return;
      const u = claudeUser(l.message?.content);
      if (u) this.user(`u${off}`, { ...u, at: time(l.timestamp) });
    } else if (l.type === "attachment" && l.attachment?.type === "queued_command") {
      // A message typed while the agent was busy, taken in mid-turn.
      const a = l.attachment;
      // Or a job's end, read by the agent mid-turn.
      if (a.commandMode === "task-notification") { this.notified(String(a.prompt ?? "")); return; }
      if (a.commandMode !== "prompt" || (a.origin?.kind && a.origin.kind !== "human")) return;
      const u = claudeUser(a.prompt);
      if (u) this.user(`u${off}`, { ...u, at: time(a.timestamp ?? l.timestamp) });
    } else if (l.type === "assistant") {
      if (l.isApiErrorMessage) {
        const err = (l.message?.content ?? []).filter((b) => b?.type === "text").map((b) => b.text).join("\n");
        if (err) this.push({ kind: "error", id: `e${off}`, text: err });
        return;
      }
      const m = l.message ?? {};
      const id = String(m.id ?? l.uuid);
      if (m.model && m.model !== "<synthetic>") {
        const u = m.usage ?? {};
        const used = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0);
        this.meta = { ...this.meta, model: m.model, effort: l.perTurnEffort ?? this.meta.effort, speed: u.speed ?? this.meta.speed, used: used || this.meta.used, at: time(l.timestamp) };
      }
      for (const b of Array.isArray(m.content) ? m.content : []) {
        const told = narration(l, b);
        if (b?.type === "thinking" && !told && !this.open.size) this.doing = "Thinking";
        const said = b?.type === "text" ? this.agentText(b.text ?? "") : told ? this.agentText(b.thinking) : "";
        if (said) {
          // One reply can be written over several lines with the same id.
          const prev = this.replies.get(id);
          if (prev && this.items[this.items.length - 1] === prev) {
            prev.text += "\n\n" + said;
            // the newest words' suggestion, if they end with one
            delete prev.suggests;
            const sg = this.takeSuggest();
            if (prev.kind !== "recap") Object.assign(prev, sg);
          } else {
            const sg = this.takeSuggest();
            const item = { kind: this.recapping ? "recap" : "agent", id: `a${off}`, text: said, at: time(l.timestamp), ...(this.recapping ? {} : sg) };
            this.replies.set(id, item);
            if (this.replies.size > 20) this.replies.delete(this.replies.keys().next().value);
            this.push(item);
          }
        } else if (b?.type === "tool_use") {
          if (b.name === "AskUserQuestion") {
            const qs = Array.isArray(b.input?.questions) ? b.input.questions : [];
            const text = qs.map((q) => q?.question).filter(Boolean).join("\n\n");
            if (text) this.asked(String(b.id), { kind: "ask", id: `q${off}`, text });
            this.open.set(b.id, "Asking you something");
            this.doing = "Asking you something";
          } else {
            if (b.name === "Agent" || b.name === "Task") this.helpers.set(String(b.id), { desc: String(b.input?.description ?? "a helper"), done: false, at: time(l.timestamp) });
            if (b.name === "TaskStop" || b.name === "KillShell") {
              this.stops.set(String(b.id), String(b.input?.task_id ?? b.input?.shell_id ?? ""));
              if (this.stops.size > 20) this.stops.delete(this.stops.keys().next().value);
            }
            const st = claudeStep(String(b.name ?? ""), b.input ?? {});
            if (st) st.at = time(l.timestamp) || Date.now();
            this.step(String(b.id), off, st, b.name === "Agent" || b.name === "Task" ? String(b.id) : null);
            if (b.name === "Bash" && ARTIFACT.test(String(b.input?.command ?? ""))) this.push({ kind: "artifact", id: `art${off}`, at: time(l.timestamp) });
            this.mcpApp(String(b.name ?? ""), b.input, off, time(l.timestamp));
            // a command run in the background only starts: a send in it is no message yet (it may never run)
            if (b.name === "Bash" && !b.input?.run_in_background) this.sent(String(b.input?.command ?? ""), off, time(l.timestamp), String(b.id));
          }
        }
      }
    }
  }

  closeAsyncQuestions(turn) {
    for (const [id, q] of this.asyncQuestions) {
      if (turn && q.turn && turn !== q.turn) continue;
      q.closed = "dismissed";
      this.asyncQuestions.delete(id);
    }
    this.asyncQuestionCalls.clear();
  }

  addAsyncQuestions(call, questions, turn, at) {
    if (typeof call !== "string" || !Array.isArray(questions)) return;
    for (const [i, q] of questions.entries()) {
      if (typeof q?.title !== "string" || !q.title.trim()) continue;
      const id = JSON.stringify(["request_user_input_async", call, i]);
      if (this.asyncQuestions.has(id)) continue;
      // The terminal shows at most 32 choices and omits labels longer than 512 bytes.
      const choices = (Array.isArray(q.options) ? q.options.slice(0, 32) : [])
        .filter((option) => typeof option === "string" && new TextEncoder().encode(option).length <= 512);
      this.asyncQuestions.set(id, this.push({ kind: "async-ask", id, call, turn, text: q.title, choices, at }));
    }
  }

  codexQuestionReplies(text) {
    const match = /^<send_user_message_question_reply>\s*([\s\S]+?)\s*<\/send_user_message_question_reply>$/.exec(text);
    if (!match) return null;
    const value = parse(match[1]);
    const replies = Array.isArray(value) ? value : [value];
    if (!replies.length || !replies.every((r) => typeof r?.questionItemId === "string" && typeof r.question === "string" && typeof r.answer === "string")) return null;
    return replies.map((r) => {
      for (const [id, q] of this.asyncQuestions) {
        if (id !== r.questionItemId && q.call !== r.questionItemId) continue;
        q.closed = "answered";
        this.asyncQuestions.delete(id);
      }
      return r.answer;
    }).join("\n\n");
  }

  codex(l, off) {
    const p = l.payload;
    if (!p || typeof p !== "object") return;
    if (l.type === "session_meta" && typeof p.cli_version === "string") this.meta = { ...this.meta, version: p.cli_version, versionAt: time(l.timestamp ?? p.timestamp) };
    if (l.type === "response_item") {
      if (p.type === "message" && p.role === "user") {
        const items = Array.isArray(p.content) ? p.content : [];
        // a `!` command the person ran in Codex's shell: its own row, with what it printed and its exit code
        const run = items.length === 1 && typeof items[0]?.text === "string" ? shellRun(items[0].text) : null;
        if (run?.cmd) { this.command(run, off, time(l.timestamp)); return; }
        const kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds;
        const words = items.map((it, i) => {
          if (it?.type !== "input_text" || typeof it.text !== "string") return "";
          if (Array.isArray(kinds) && kinds.length === items.length) return kinds[i] === "user.text" ? it.text.trim() : "";
          return CODEX_INJECTED.test(it.text) ? "" : it.text.trim();
        }).filter(Boolean).join("\n\n");
        const replies = this.codexQuestionReplies(words);
        if (replies === null && words) this.closeAsyncQuestions();
        const u = replies === null ? (words ? cleanUser(words) : null) : { text: replies };
        if (u) this.user(`u${off}`, { ...u, at: time(l.timestamp) });
      } else if (p.type === "message" && p.role === "assistant") {
        const words = this.agentText((Array.isArray(p.content) ? p.content : []).filter((it) => it?.type === "output_text" && it.text?.trim()).map((it) => it.text.trim()).join("\n\n"));
        const sg = this.takeSuggest();
        if (words) this.push({ kind: this.recapping ? "recap" : "agent", id: `a${off}`, text: words, at: time(l.timestamp), ...(this.recapping ? {} : sg) });
      } else if ((p.type === "function_call" || p.type === "custom_tool_call" || p.type === "local_shell_call") && p.name !== "wait" && p.name !== "sleep") {
        const cid = String(p.call_id ?? p.id ?? `c${off}`);
        if (p.name === "request_user_input_async") {
          // Legacy rollouts omit the completed item. The accepted function call has the same ID.
          this.asyncQuestionCalls.set(cid, { questions: parse(p.arguments)?.questions,
            turn: p.internal_chat_message_metadata_passthrough?.turn_id, at: time(l.timestamp) });
          return;
        }
        // Codex's own questions (Plan mode): answered in its terminal, shown here as asked.
        if (p.name === "request_user_input") {
          let a = p.arguments;
          try { a = typeof a === "string" ? JSON.parse(a) : a; } catch {}
          const text = (Array.isArray(a?.questions) ? a.questions : []).map((q) => [q?.question, ...(Array.isArray(q?.options) ? q.options.map((o) => `- ${o?.label ?? o}`) : [])].filter(Boolean).join("\n")).join("\n\n");
          // its questions as they were asked, for the card that answers them on its screen (core/asks.js codexSteps)
          const questions = codexQuestions(a);
          if (text) this.asked(cid, { kind: "ask", id: `q${off}`, text, ...(questions.length ? { questions } : {}) });
          this.open.set(cid, "Asking you something");
          this.doing = "Asking you something";
          return;
        }
        const st = codexStep(String(p.name ?? "shell"), p.arguments ?? p.input ?? p.action);
        // Codex's helpers count as running until its turn ends (its log says no more).
        if (st?.spawn) this.helpers.set(cid, { desc: st.spawn, done: false, untilTurn: true });
        this.step(cid, off, st, st?.spawn ? cid : null);
        if (ARTIFACT.test(JSON.stringify(p.arguments ?? p.input ?? p.action ?? ""))) this.push({ kind: "artifact", id: `art${off}`, at: time(l.timestamp) });
        this.sent(codexCommand(p.arguments ?? p.input ?? p.action), off, time(l.timestamp), cid);
      } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
        const asked = this.asyncQuestionCalls.get(p.call_id);
        if (asked) {
          this.asyncQuestionCalls.delete(p.call_id);
          if (parse(p.output)?.accepted === true) this.addAsyncQuestions(p.call_id, asked.questions, asked.turn, asked.at);
          return;
        }
        // what a send's call printed: whether it was delivered
        const o = p.output;
        const words = typeof o === "string" ? o : String(o?.output ?? o?.content ?? "");
        let code = null;
        try { code = JSON.parse(words)?.metadata?.exit_code ?? null; } catch {}
        code ??= Number(/(?:Exit code|Process exited with code):? (\d+)/.exec(words)?.[1] ?? 0);
        let out = words;
        try { out = JSON.parse(words)?.output ?? words; } catch {}
        this.delivery(String(p.call_id ?? ""), out, code !== 0);
      }
    } else if (l.type === "event_msg" && p.type === "item_completed" && p.item?.type === "McpToolCall") {
      // Codex's MCP call, whether the model called it or a script did (code mode: tools.mcp__<server>__<tool>())
      this.mcpApp(`mcp__${p.item.server}__${p.item.tool}`, p.item.arguments, off, time(l.timestamp));
    } else if (l.type === "event_msg" && p.type === "item_completed" && p.item?.type === "AgentMessage" && p.item.delivery === "async") {
      this.asyncQuestionCalls.delete(p.item.id);
      this.addAsyncQuestions(p.item.id, p.item.questions, p.turn_id, time(l.timestamp));
    } else if (p.type === "thread_settings_applied" && p.thread_settings) {
      // its settings as applied: at start, and on a /model or /fast in place (SHEP-181)
      const t = p.thread_settings;
      const profile = t.active_permission_profile?.id;
      const perm = profile === ":read-only" ? "read-only" : t.permission_profile?.type === "disabled" ? "full" :
        profile === ":workspace" ? (t.approvals_reviewer === "auto_review" ? "approve" : "auto") : null;
      this.meta = { ...this.meta, model: t.model ?? this.meta.model, effort: t.reasoning_effort ?? this.meta.effort,
        ...(perm ? { perm } : {}),
        ...(t.service_tier !== undefined ? { speed: t.service_tier === "ultrafast" ? "ultrafast" : ["fast", "priority"].includes(t.service_tier) ? "fast" : "standard" } : {}), at: time(l.timestamp), settingsAt: time(l.timestamp) };
    } else if (l.type === "turn_context") {
      this.meta = { ...this.meta, model: p.model ?? this.meta.model, effort: p.effort ?? p.reasoning_effort ?? this.meta.effort, at: time(l.timestamp) };
    } else if (l.type === "event_msg" && p.type === "error" && typeof p.message === "string" &&
        /access token could not be refreshed|codex mcp login/i.test(p.message)) {
      this.push({ kind: "error", id: `e${off}`, text: p.message, at: time(l.timestamp) });
    } else if (p.type === "token_count") {
      const i = p.info ?? {};
      const used = i.last_token_usage?.total_tokens;
      this.meta = { ...this.meta, used: used ?? this.meta.used, window: i.model_context_window ?? this.meta.window };
    } else if (p.type === "task_complete" || p.type === "turn_aborted") {
      this.closeAsyncQuestions(p.turn_id);
      this.recapping = false;
      for (const h of this.helpers.values()) if (h.untilTurn) h.done = true;
      this.open.clear();
      this.waits.clear();
      this.waiting = false;
      this.doing = null;
    }
  }
}

// Turns LOG's output into its header line and records.
export function records(stdout) {
  const lines = stdout.split("\n");
  const head = lines.shift() ?? "";
  const out = [];
  for (const line of lines) {
    const a = line.indexOf("\t");
    if (a < 1 || line[0] === "#") continue;
    const b = line.indexOf("\t", a + 1);
    if (b < 0) continue;
    out.push({ off: Number(line.slice(0, a)), kind: line.slice(a + 1, b), data: line.slice(b + 1) });
  }
  return { head: head.trim().split(" "), records: out };
}

// A tool's output from the line LOG's `results` sent back for it (possibly cut at 64 KB):
// its first few lines.
export function resultText(line, id) {
  let text = null;
  const l = parse(line);
  if (l) {
    const c = l.message?.content;
    if (Array.isArray(c)) {
      const b = c.find((x) => x?.type === "tool_result" && x.tool_use_id === id) ?? c.find((x) => x?.type === "tool_result");
      const v = b?.content;
      text = typeof v === "string" ? v : Array.isArray(v) ? v.map((x) => x?.text ?? "").join("\n") : null;
    }
    const o = l.payload?.output;
    if (text === null && o !== undefined) text = typeof o === "string" ? o : String(o?.output ?? o?.content ?? JSON.stringify(o));
  } else {
    // Cut short: take the first string after its content key, up to the cut.
    const m = /"(?:content|text|output)":"((?:[^"\\]|\\.)*)/.exec(modernNames(line));
    if (m) { try { text = JSON.parse(`"${m[1].replace(/\\[^"]{0,5}$/, "")}"`); } catch { text = m[1]; } }
  }
  if (text === null) return null;
  const rows = String(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n");
  const shown = rows.slice(0, 8).map((r) => (r.length > 160 ? r.slice(0, 159) + "…" : r));
  if (rows.length > 8) shown.push(`… ${rows.length - 8} more lines`);
  return shown.join("\n").trim() || "(no output)";
}

// The open row's summary: "Read 3 files, ran 2 commands".
export function summary(steps) {
  const n = {};
  for (const s of steps) n[s.kind] = (n[s.kind] ?? 0) + (s.count ?? 1);
  const say = (k, one, many) => n[k] ? (n[k] === 1 ? one : many.replace("#", n[k])) : null;
  const parts = [
    say("read", "read a file", "read # files"),
    say("edit", "edited a file", "edited # files"),
    say("run", "ran a command", "ran # commands"),
    say("search", "searched", "searched # times"),
    say("web", "looked on the web", "looked on the web # times"),
    say("agent", "asked a helper", "asked # helpers"),
    say("plan", "updated its plan", "updated its plan"),
    say("tool", "used a tool", "used # tools"),
  ].filter(Boolean);
  const s = parts.join(", ");
  return s ? s[0].toUpperCase() + s.slice(1) : "Worked";
}

