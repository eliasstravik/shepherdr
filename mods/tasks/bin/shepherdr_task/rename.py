"""Shepherdr's own names said "herdr-" until 3.2.27 (herdr-task, <herdr-news>, the label herdr.task, HERDR_*, ...): Herdr's
name, which made them look like Herdr's. From 3.2.27 they all say "shepherdr-". This moves a machine over, once, by itself:
the installer runs it on install and update (with agents=False: the service restarts right after), and shepherdr-task on
its first start after a sync brought the new copy (a machine that only runs tasks), then on each scheduler round until
nothing old is left.

What it changes, each step safe to run again, backed up first (state/rename-backup/<time>/) and logged
(state/rename.log, and the journal state/rename.json):

  ~/.local/bin/herdr-<tool>        removed (and old .bak copies). While an agent started before the update still runs
                                   (its permission hook and its commands name the old tool), each is a small stand-in
                                   that runs shepherdr-<tool> with its HERDR_* variables as SHEPHERDR_*; it goes once
                                   those agents have restarted.
  ~/.local/share/herdr/            (a task-only machine's synced tools) moved to ~/.local/share/shepherdr-tools/
  herdr-core's templates folder    the old names in our role instructions (also ones the person changed) rewritten
  Shepherdr's task store           pending news, sent news, kept messages: the old tags rewritten; a task's progress
                                   "by" mark; old argv words in task records
  live terminals (Shepherdr's      each herdr.* label set again as shepherdr.*; the old scheduler terminal
  herdr-core session)              (herdr-automations) ended, so shepherdr-automations takes over
  agent-browser                    the sessions named herdr-* closed (their profiles are kept: sign-ins stay)
  Claude Code and Codex            MCP servers the person put behind herdr-mcp (user and local scope) registered again
                                   behind shepherdr-mcp, through their own CLIs (`claude mcp remove|add-json`,
                                   `codex mcp remove|add`); a project's .mcp.json or .codex/config.toml in a space's
                                   folder gets the one word changed (left for the person to commit)

agents_pass() (the scheduler, every round while any is left): an agent started before the update is restarted on its
own conversation once it is idle (a task: `shepherdr-task switch --when-idle`; an Assistant: revive's restart), with a
note naming the new commands. leftovers() lists whatever old name of ours is still on this machine: `shepherdr doctor`,
the service's start and test/test_repo.py's check use it.

Standalone on purpose (like layout.py): the installer imports it from the source it installs. The old names live here,
in core/legacy-names.js (reading old session logs) and in the changelog only: test/test_repo.py checks that."""

import datetime
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import time

TOOLS = ("task", "artifact", "secret", "browser", "desktop", "mcp")
OLD = "herdr"                 # the old prefix: herdr-<tool>, herdr.<label>, <herdr-<tag>>, HERDR_<VAR>
NEW = "shepherdr"
OLD_TOOLS_HOME = os.path.join(".local", "share", "herdr")
NEW_TOOLS_HOME = os.path.join(".local", "share", "shepherdr-tools")
OLD_SCHEDULER = "herdr-automations"
TEMPLATES = os.path.join(".config", "herdr-core", "templates")   # herdr-core's own folder: its name stays
NOTE = ("Shepherdr renamed its tools: herdr-task is now shepherdr-task (likewise herdr-artifact, herdr-secret, "
        "herdr-browser, herdr-desktop and herdr-mcp: shepherdr-artifact, shepherdr-secret, shepherdr-browser, "
        "shepherdr-desktop, shepherdr-mcp), its tags say shepherdr- (<shepherdr-news>, <shepherdr-github>, ...) and its "
        "labels shepherdr. (shepherdr.task, shepherdr.role, ...). Use only the new names from now on, also where your "
        "brief or instructions still show the old ones; everything else stays as it was. No reply needed.")

# Old names of ours, in text: a tool, a tag, a label, a variable (never herdr-core, the Herdr app or herdr.dev, nor a
# person's own folder that happens to start with herdr-, like ~/dev/herdr-projects)
_TOOL = re.compile(r"\b" + OLD + r"-(" + "|".join(TOOLS) + r"|automations)(?![\w-])")
# the repo's own check (test/test_repo.py) is stricter: in Shepherdr's code any herdr-<word> but Herdr's is ours
_TOOL_ANY = re.compile(r"\b" + OLD + r"-(?!core\b|core-|app\b|window-after)([a-z][a-z0-9-]*)")
_TAG = re.compile(r"(</?|&lt;/?)" + OLD + r"-(?!core\b|app\b)")
_LABEL = re.compile(r"\b" + OLD + r"\.(?!dev\b)(?=[a-z])")
_VAR = re.compile(r"\b" + OLD.upper() + r"_(?!APP_HOME|RELEASES_URL)(?=[A-Z])")
_TOOLS_DIR = re.compile(r"\.local/share/" + OLD + r"(?=/|\b)(?!-)")
_SNAKE = re.compile(r"\b" + OLD + r"_(task|artifact|secret)\b")


def modern(text, code=False):
    """`text` with every old name of ours in today's words. code: Shepherdr's own source, where every herdr-<word> but
    Herdr's own is ours; else (a person's files, Shepherdr's data) only the exact names: tools, tags, labels, variables."""
    if not isinstance(text, str) or OLD not in text.lower():
        return text
    text = _TAG.sub(r"\1" + NEW + "-", text)
    text = (_TOOL_ANY if code else _TOOL).sub(NEW + r"-\1", text)
    text = _LABEL.sub(NEW + ".", text)
    text = _VAR.sub(NEW.upper() + "_", text)
    text = _TOOLS_DIR.sub(".local/share/" + NEW + "-tools", text)
    return _SNAKE.sub(NEW + r"_\1", text)


def old_in(text, code=False):
    """Whether `text` names something of ours the old way (code: as modern's)."""
    return isinstance(text, str) and modern(text, code) != text


def test_world(env=None):
    env = os.environ if env is None else env
    return bool(env.get("SHEPHERDR_TASK_STORE") or env.get("SHEPHERDR_NO_MIGRATE") or env.get("SHEPHERDR_TASK_SETTINGS"))


# ---- where ----------------------------------------------------------------------------------------------------

class Ctx:
    """One run: the home it works on, its state folder, the backups, the log. hc/cli: how to run hc and the agents'
    CLIs (tests pass fakes); None: not at all."""

    def __init__(self, home=None, state=None, dry=False, hc=True, cli=True, session=None, env=None, store=None):
        self.home = home or os.path.expanduser("~")
        self.env = dict(os.environ if env is None else env)
        if state is None:
            sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
            from shepherdr_task import layout
            real = os.path.realpath(self.home) == os.path.realpath(os.path.expanduser("~"))
            w = layout.Where(self.home, None if real else {})   # a scratch home (a test, --root) never reads XDG_*
            state, store = w.roots["state"], store or self.env.get("SHEPHERDR_TASK_STORE") or w.path("tasks")
        self.store = store or os.path.join(state, "tasks")
        self.state = state
        self.dry = dry
        self.session = session or self.env.get("SHEPHERDR_SESSION") or "shepherdr"
        # The real hc and agent CLIs only for the person's real home, outside any test: hc reaches the live core by its
        # socket whatever HOME says, so a test's throwaway home would relabel the person's own agents (fakes, given as
        # functions, always run).
        live = self.real_home() and not test_world(self.env)
        # a throwaway core named on purpose (a try on a scratch home) is safe: never Shepherdr's or the Herdr app's
        throwaway = bool(session) and session not in ("shepherdr", "default", self.env.get("SHEPHERDR_GUARD_SESSION"))
        self.hc_on = hc if callable(hc) or live or throwaway else False
        self.cli_on = cli if callable(cli) or live else False
        self.changed = []      # what it did, in words
        self.left = []         # what's left, and why
        self.stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S-%f")

    def real_home(self):
        import pwd
        try:
            real = pwd.getpwuid(os.getuid()).pw_dir
        except KeyError:
            return False
        same = lambda x: bool(x) and os.path.realpath(x) == os.path.realpath(real)
        return same(self.home) and same(self.env.get("HOME") or real)

    def p(self, *rel):
        return os.path.join(self.home, *rel)

    def did(self, line):
        self.changed.append(line)

    def backup(self, path):
        """A copy of `path` (file, link or folder) under state/rename-backup/<time>/, by its place under home."""
        if self.dry or not os.path.lexists(path):
            return
        rel = os.path.relpath(path, self.home) if path.startswith(self.home + os.sep) else path.lstrip(os.sep)
        dest = os.path.join(self.state, "rename-backup", self.stamp, rel)
        n = 1
        while os.path.lexists(dest):   # backed up already in this run: keep both
            dest, n = os.path.join(self.state, "rename-backup", self.stamp, f"{rel}.{n}"), n + 1
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        if os.path.islink(path):
            if not os.path.lexists(dest):
                os.symlink(os.readlink(path), dest)
        elif os.path.isdir(path):
            shutil.copytree(path, dest, symlinks=True, dirs_exist_ok=True)
        else:
            shutil.copy2(path, dest)

    def hc(self, *args, timeout=30):
        """hc in Shepherdr's own session: (code, stdout)."""
        if not self.hc_on:
            return 1, ""
        if callable(self.hc_on):
            return self.hc_on(*args)
        hc = shutil.which("hc") or self.p(".local", "bin", "hc")
        try:
            r = subprocess.run([hc, *args], env={**self.env, "HC_SESSION": self.session}, stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, universal_newlines=True, timeout=timeout)
            return r.returncode, r.stdout
        except (OSError, subprocess.SubprocessError):
            return 1, ""

    def cli(self, argv, cwd=None, timeout=60):
        """An agent's own CLI (claude, codex, agent-browser): (code, stdout)."""
        if not self.cli_on:
            return 1, ""
        if callable(self.cli_on):
            return self.cli_on(argv, cwd)
        exe = shutil.which(argv[0], path=os.pathsep.join([self.env.get("PATH", ""), self.p(".local", "bin"),
                                                          "/opt/homebrew/bin", "/usr/local/bin"]))
        if not exe:
            return 127, ""
        try:
            r = subprocess.run([exe, *argv[1:]], cwd=cwd or self.home, env=self.env, stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, universal_newlines=True, timeout=timeout,
                               stdin=subprocess.DEVNULL)
            return r.returncode, r.stdout
        except (OSError, subprocess.SubprocessError):
            return 1, ""


def _read(path):
    try:
        with open(path, encoding="utf-8") as f:
            return f.read()
    except (OSError, UnicodeDecodeError):
        return None


def _write(path, text):
    tmp = f"{path}.{NEW}-new.{os.getpid()}"
    st = os.stat(path) if os.path.exists(path) else None
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    if st:
        os.chmod(tmp, st.st_mode & 0o7777)
    os.replace(tmp, path)


def _rewrite(c, path, what):
    """The old names in one text file in today's words (backed up first). -> whether it changed."""
    text = _read(path)
    if text is None or not old_in(text):
        return False
    if not c.dry:
        c.backup(path)
        _write(path, modern(text))
    c.did(f"{what}: old names rewritten in {_short(c, path)}")
    return True


def _short(c, path):
    return "~/" + os.path.relpath(path, c.home) if path.startswith(c.home + os.sep) else path


# ---- the old agents (started before the update) ------------------------------------------------------------------

def _terminals(c):
    code, out = c.hc("ls", "--json")
    try:
        ts = (json.loads(out) or {}).get("terminals") if code == 0 else None
    except ValueError:
        ts = None
    full = []
    for t in ts or []:
        code, out = c.hc("get", str(t.get("address")), "--json")
        try:
            k = json.loads(out) if code == 0 else None
        except ValueError:
            k = None
        if isinstance(k, dict) and k.get("address"):
            full.append(k)
    return full


def started_before(k):
    """Whether terminal k (hc get) runs something started with the old names: its command, its template."""
    # SHEP-569: NOTE itself names the old tools, and an agent restarted by agents_pass carries it in its first
    # message, as a takeover's prompt quotes the task's old brief: without this, that agent looked started before and
    # was restarted again every round. So prose (a word with a line break: a prompt, a brief) and NOTE don't count;
    # the commands, hooks and settings Shepherdr passes are one line each.
    words = [str(a).replace(NOTE, "") for a in (k.get("argv") or []) + ((k.get("foreground") or {}).get("argv") or [])
             if "\n" not in str(a)]
    return any(old_in(w) for w in words) or old_in(str(k.get("template") or "")) or k.get("name") == OLD_SCHEDULER


def old_agents(c, terminals=None):
    """The live terminals in Shepherdr's session still running something started with the old names (not the old
    scheduler: that one just goes)."""
    ts = _terminals(c) if terminals is None else terminals
    return [k for k in ts if k.get("state") == "live" and k.get("name") != OLD_SCHEDULER and started_before(k)]


# ---- the steps ---------------------------------------------------------------------------------------------------

def bridge_text(tool):
    return ("#!/bin/sh\n"
            f"# Shepherdr renamed {OLD}-{tool} to {NEW}-{tool} in 3.2.27. This stand-in lasts only while an agent started\n"
            f"# before then still runs (it passes that agent's {OLD.upper()}_* variables on as {NEW.upper()}_*); Shepherdr\n"
            "# removes it once those agents have restarted.\n"
            f"for v in $(env | sed -n 's/^{OLD.upper()}_\\([A-Za-z0-9_]*\\)=.*/\\1/p'); do\n"
            f"  eval \"[ -n \\\"\\${{{NEW.upper()}_$v+x}}\\\" ] || export {NEW.upper()}_$v=\\\"\\${OLD.upper()}_$v\\\"\"\n"
            "done\n"
            f"exec \"$(dirname \"$0\")/{NEW}-{tool}\" \"$@\"\n")


def is_bridge(path):
    return (_read(path) or "").startswith("#!/bin/sh\n# Shepherdr renamed ")


def step_bin(c, bridge):
    """~/.local/bin/herdr-<tool> (and its .bak and half-written copies): gone, or a stand-in while `bridge`."""
    bindir = c.p(".local", "bin")
    for tool in TOOLS:
        new = os.path.join(bindir, f"{NEW}-{tool}")
        for path in sorted(glob.glob(os.path.join(bindir, f"{OLD}-{tool}")) + glob.glob(os.path.join(bindir, f"{OLD}-{tool}.*"))):
            exact = os.path.basename(path) == f"{OLD}-{tool}"
            if exact and bridge and os.path.lexists(new):
                if is_bridge(path) and not os.path.islink(path):
                    continue
                if not c.dry:
                    c.backup(path)
                    os.remove(path)
                    with open(path, "w") as f:
                        f.write(bridge_text(tool))
                    os.chmod(path, 0o755)
                c.did(f"~/.local/bin/{OLD}-{tool}: a stand-in for {NEW}-{tool} until the agents started before the update restart")
                continue
            if exact and bridge and not os.path.lexists(new):
                c.left.append(f"~/.local/bin/{OLD}-{tool} kept: {NEW}-{tool} isn't here yet")
                continue
            if not c.dry:
                c.backup(path)
                os.remove(path)
            c.did(f"removed {_short(c, path)}")


def step_tools_home(c, bridge):
    """A task-only machine's synced tools: ~/.local/share/herdr -> ~/.local/share/shepherdr-tools (its old-named files
    there gone). While `bridge`, the old folder stays as a link to the new one (old agents' hooks name it)."""
    old, new = c.p(OLD_TOOLS_HOME), c.p(NEW_TOOLS_HOME)
    if os.path.isdir(old) and not os.path.islink(old):
        if not c.dry:
            c.backup(old)
            if not os.path.lexists(new):
                os.rename(old, new)
            else:
                # the new copy (a sync wrote it) wins; anything only the old one has comes along
                for top, dirs, files in os.walk(old):
                    for f in files:
                        src = os.path.join(top, f)
                        dest = os.path.join(new, os.path.relpath(src, old))
                        if not os.path.lexists(dest):
                            os.makedirs(os.path.dirname(dest), exist_ok=True)
                            shutil.copy2(src, dest, follow_symlinks=False)
                shutil.rmtree(old)
        c.did(f"moved ~/{OLD_TOOLS_HOME} to ~/{NEW_TOOLS_HOME}")
    if os.path.isdir(new) and not c.dry:
        for top, dirs, files in os.walk(new):
            for f in files:
                if re.match(OLD + r"-(" + "|".join(TOOLS) + r")\b", f):
                    p = os.path.join(top, f)
                    c.backup(p)
                    os.remove(p)
                    c.did(f"removed {_short(c, p)}")
    if bridge and os.path.isdir(new) and not os.path.lexists(old):
        if not c.dry:
            os.symlink(new, old)
        c.did(f"~/{OLD_TOOLS_HOME}: a link to ~/{NEW_TOOLS_HOME} until the agents started before the update restart")
    elif not bridge and os.path.islink(old):
        if not c.dry:
            os.remove(old)
        c.did(f"removed the link ~/{OLD_TOOLS_HOME}")


def step_templates(c, in_use):
    """Our role instructions in herdr-core's templates folder: the old names rewritten, also in ones the person changed
    (and the .new copies an install put beside them). A per-start template named the old way goes once nothing uses
    it."""
    d = c.p(TEMPLATES)
    if not os.path.isdir(d):
        return
    for name in sorted(os.listdir(d)):
        path = os.path.join(d, name)
        if not os.path.isfile(path) or name.endswith(".bak"):
            continue
        if name.startswith(OLD + "-") and name.endswith(".md"):
            if name[:-3] in in_use:
                c.left.append(f"template {name} kept: an agent started from it still runs")
                continue
            if not c.dry:
                c.backup(path)
                os.remove(path)
            c.did(f"removed the old per-start template {name}")
            continue
        if name.endswith((".md", ".md.new")):
            _rewrite(c, path, "role instructions")


# The store's messages on their way to agents, and the sent ones the overview reads: their tags and commands renamed.
# Nothing else there (a feedback draft, the reach map) is rewritten: those are words or names already said.
STORE_MESSAGES = (".news.json", ".held.json", ".newslog.json")


def step_store(c):
    """Shepherdr's task store: the old tags in its own files (pending, sent and kept news, the outbox), and in the
    task lists only what Shepherdr wrote there itself (a progress line's "by", an agent record's argv): never the
    person's titles or briefs."""
    if not os.path.isdir(c.store):
        return
    outbox = os.path.join(c.store, "outbox")
    for path in [os.path.join(c.store, n) for n in STORE_MESSAGES] + sorted(glob.glob(os.path.join(outbox, "*.json"))):
        if os.path.isfile(path):
            _rewrite(c, path, "task store")
    for name in sorted(os.listdir(c.store)):
        path = os.path.join(c.store, name)
        if not os.path.isfile(path) or not name.endswith(".json") or name.startswith("."):
            continue
        text = _read(path)
        if text is None or OLD not in text:
            continue
        try:
            d = json.loads(text)
        except ValueError:
            continue
        changed = False
        for t in (d.get("tasks") or []) if isinstance(d, dict) else []:
            if not isinstance(t, dict):
                continue
            if isinstance(t.get("progress"), dict) and t["progress"].get("by") == OLD:
                t["progress"]["by"], changed = NEW, True
            for a in t.get("agents") or []:
                if isinstance(a, dict) and isinstance(a.get("argv"), list) and any(old_in(str(x)) for x in a["argv"]):
                    a["argv"], changed = [modern(x) if isinstance(x, str) else x for x in a["argv"]], True
        if changed:
            if not c.dry:
                c.backup(path)
                _write(path, json.dumps(d, indent=2, ensure_ascii=False) + "\n")
            c.did(f"task store: Shepherdr's own marks in {name} renamed")


def step_labels(c, terminals):
    """Each live terminal's herdr.* labels set again as shepherdr.* (one call per terminal), the old ones removed."""
    for k in terminals:
        labels = k.get("labels") or {}
        old = {n: v for n, v in labels.items() if n.startswith(OLD + ".")}
        if not old:
            continue
        sets = [f"{NEW}.{n[len(OLD) + 1:]}={v}" for n, v in old.items() if (NEW + "." + n[len(OLD) + 1:]) not in labels]
        sets += [f"{n}=" for n in old]
        if c.dry or c.hc("label", k["address"], *sets)[0] == 0:
            c.did(f"terminal {k['address']}{' (' + k['name'] + ')' if k.get('name') else ''}: {len(old)} label(s) renamed")
        else:
            c.left.append(f"terminal {k['address']}: its labels couldn't be renamed")


def step_scheduler(c, terminals):
    """The old scheduler terminal (herdr-automations): ended and removed; the new one starts as shepherdr-automations."""
    k = next((k for k in terminals if k.get("name") == OLD_SCHEDULER), None)
    if not k:
        return
    if not c.dry:
        if k.get("state") == "live":
            c.hc("kill", k["address"])
        for _ in range(3):
            if c.hc("rm", k["address"])[0] == 0:
                break
            time.sleep(1)
    c.did(f"ended the old scheduler terminal {OLD_SCHEDULER}")


def step_browsers(c):
    """agent-browser's sessions named the old way: closed (their profiles, and so the sign-ins, are kept)."""
    code, out = c.cli(["agent-browser", "session", "list"], timeout=20)
    if code != 0:
        return
    for name in re.findall(r"^\s*(" + OLD + r"-[\w.-]+)\s*$", out, re.M):
        if c.dry or c.cli(["agent-browser", "--session", name, "close"], timeout=30)[0] == 0:
            c.did(f"closed the old browser session {name}")
        else:
            c.left.append(f"browser session {name} couldn't be closed")


def _mcp_old(cmd):
    return isinstance(cmd, str) and os.path.basename(cmd) == f"{OLD}-mcp"


def _mcp_new(cmd):
    return os.path.join(os.path.dirname(cmd), f"{NEW}-mcp") if os.path.dirname(cmd) else f"{NEW}-mcp"


def step_mcp(c, folders=()):
    """MCP servers behind herdr-mcp, registered again behind shepherdr-mcp through each agent's own CLI. Claude Code:
    user and local scope (read from its config, changed only with `claude mcp remove` and `claude mcp add-json`).
    Codex: `codex mcp list --json`, then `codex mcp remove` and `codex mcp add` (one with more than a command, its
    args and env can't be made again by the CLI: said, left for the person). A space folder's own .mcp.json and
    .codex/config.toml: the one word changed in the file, left for the person to commit."""
    cj = _read(c.p(".claude.json"))
    try:
        claude = json.loads(cj) if cj else {}
    except ValueError:
        claude = {}
    found = [("user", None, n, s) for n, s in (claude.get("mcpServers") or {}).items()]
    for proj, pd in (claude.get("projects") or {}).items():
        if isinstance(pd, dict):
            found += [("local", proj, n, s) for n, s in (pd.get("mcpServers") or {}).items()]
    for scope, proj, name, s in found:
        if not isinstance(s, dict) or not _mcp_old(s.get("command")):
            continue
        if scope == "local" and not os.path.isdir(proj):
            continue
        new = {**s, "command": _mcp_new(s["command"])}
        where = f"Claude Code's {name} ({scope}{' in ' + _short(c, proj) if proj else ''})"
        if c.dry:
            c.did(f"{where}: would go behind {NEW}-mcp")
            continue
        r1 = c.cli(["claude", "mcp", "remove", name, "-s", scope], cwd=proj)
        r2 = c.cli(["claude", "mcp", "add-json", name, json.dumps(new), "-s", scope], cwd=proj) if r1[0] == 0 else (1, "")
        if r2[0] == 0:
            c.did(f"{where}: now behind {NEW}-mcp")
        elif r1[0] == 0:
            c.left.append(f"{where}: removed but couldn't be added again: add it back with {NEW}-mcp: {json.dumps(new)}")
        else:
            c.left.append(f"{where} still runs {OLD}-mcp (claude mcp couldn't change it): change its command to {NEW}-mcp")
    code, out = c.cli(["codex", "mcp", "list", "--json"])
    try:
        servers = json.loads(out) if code == 0 and out.strip() else []
    except ValueError:
        servers = []
    for s in servers if isinstance(servers, list) else []:
        tr = (s or {}).get("transport") or {}
        if not _mcp_old(tr.get("command")):
            continue
        name = s.get("name")
        extra = {k for k, v in s.items() if v not in (None, [], {}, False) and k not in ("name", "enabled", "transport", "auth_status", "startup_timeout_sec", "tool_timeout_sec")}
        extra |= {k for k, v in tr.items() if v not in (None, [], {}) and k not in ("type", "command", "args", "env")}
        where = f"Codex's {name}"
        if extra or s.get("enabled") is False or s.get("startup_timeout_sec") or s.get("tool_timeout_sec"):
            c.left.append(f"{where} still runs {OLD}-mcp and has settings `codex mcp add` can't set again: change its command to {NEW}-mcp")
            continue
        if c.dry:
            c.did(f"{where}: would go behind {NEW}-mcp")
            continue
        envs = [x for k, v in (tr.get("env") or {}).items() for x in ("--env", f"{k}={v}")]
        r1 = c.cli(["codex", "mcp", "remove", name])
        r2 = c.cli(["codex", "mcp", "add", name, *envs, "--", _mcp_new(tr["command"]), *(tr.get("args") or [])]) if r1[0] == 0 else (1, "")
        if r2[0] == 0:
            c.did(f"{where}: now behind {NEW}-mcp")
        else:
            c.left.append(f"{where}: couldn't be registered again behind {NEW}-mcp: run `codex mcp add {name} -- {NEW}-mcp {' '.join(tr.get('args') or [])}`")
    for folder in folders:
        if os.path.realpath(folder) == os.path.realpath(c.home):
            continue   # the home folder's .codex/config.toml is Codex's own config: never written (its CLI did that above)
        for rel in (".mcp.json", os.path.join(".codex", "config.toml")):
            path = os.path.join(folder, rel)
            text = _read(path)
            if text and re.search(r"[\"'/]" + OLD + r"-mcp[\"']", text):
                if not c.dry:
                    c.backup(path)
                    _write(path, re.sub(r"([\"'/])" + OLD + r"-mcp([\"'])", r"\1" + NEW + r"-mcp\2", text))
                c.did(f"{_short(c, path)}: its MCP servers now go behind {NEW}-mcp (commit that change in that repo)")


def space_folders(c):
    """The folders of this machine's task lists (each space's), for their own MCP files."""
    out = []
    if os.path.isdir(c.store):
        for name in os.listdir(c.store):
            if name.endswith(".json") and not name.startswith("."):
                try:
                    with open(os.path.join(c.store, name)) as f:
                        folder = (json.load(f) or {}).get("folder")
                except (OSError, ValueError, AttributeError):
                    continue
                if isinstance(folder, str) and os.path.isdir(folder):
                    out.append(folder)
    return sorted(set(out))


# ---- the run -----------------------------------------------------------------------------------------------------

def migrate(home=None, state=None, dry=False, hc=True, cli=True, env=None, session=None, store=None):
    """The move, as far as it can go now. -> {changed: [...], left: [...], waiting: n (agents started before it)}."""
    c = Ctx(home, state, dry, hc, cli, session, env, store)
    terminals = _terminals(c)
    waiting = old_agents(c, terminals)
    bridge = bool(waiting)
    step_bin(c, bridge)
    step_tools_home(c, bridge)
    step_templates(c, {str(k.get("template")) for k in waiting if k.get("template")})
    step_store(c)
    step_labels(c, terminals)
    step_scheduler(c, terminals)
    if not waiting:
        step_browsers(c)
    step_mcp(c, space_folders(c))
    res = {"changed": c.changed, "left": c.left, "waiting": len(waiting), "at": int(time.time() * 1000),
           "restart": restartable(c, terminals)}
    if not dry:
        _journal(c, res)
    return res


def _journal(c, res):
    os.makedirs(c.state, exist_ok=True)
    path = os.path.join(c.state, "rename.json")
    try:
        with open(path) as f:
            j = json.load(f)
    except (OSError, ValueError):
        j = {}
    j.update({"last": res["at"], "waiting": res["waiting"], "left": res["left"], "restart": res["restart"]})
    if res["changed"]:
        j["changed_at"] = res["at"]
    if not res["waiting"] and not res["left"]:
        j.setdefault("done", res["at"])
    with open(path + ".tmp", "w") as f:
        json.dump(j, f, indent=2)
    os.replace(path + ".tmp", path)
    if res["changed"] or res["left"]:
        with open(os.path.join(c.state, "rename.log"), "a") as f:
            at = time.strftime("%Y-%m-%d %H:%M:%S")
            for line in res["changed"]:
                f.write(f"{at} changed: {line}\n")
            for line in res["left"]:
                f.write(f"{at} left: {line}\n")


def pending(home=None, state=None):
    """Whether this machine may still have something to move (cheap: the journal and ~/.local/bin only)."""
    c = Ctx(home, state, hc=False, cli=False)
    try:
        with open(os.path.join(c.state, "rename.json")) as f:
            j = json.load(f)
    except (OSError, ValueError):
        return True
    if j.get("waiting") or j.get("left"):
        return True
    return bool(_old_bins(c)) or os.path.lexists(c.p(OLD_TOOLS_HOME))


def _old_bins(c):
    """~/.local/bin's old helpers of ours (never herdr-core, nor anything else named herdr-)."""
    return sorted(p for p in glob.glob(c.p(".local", "bin", f"{OLD}-*"))
                  if re.match(OLD + r"-(" + "|".join(TOOLS) + r")(\.|$)", os.path.basename(p)))


def ensure(home=None, first_only=False, every_s=60):
    """shepherdr-task's start (first_only: only when this machine never ran it) and the scheduler's round (at most once
    a minute while anything may be left): the move. Never in a test's world, never fails the command."""
    if test_world():
        return None
    try:
        c = Ctx(home, hc=False, cli=False)
        if not c.real_home():
            return None   # only ever the person's own home (a test's throwaway one: nothing)
        try:
            with open(os.path.join(c.state, "rename.json")) as f:
                j = json.load(f)
            last = j.get("last") or 0
        except (OSError, ValueError):
            j, last = {}, None
        if first_only and last is not None:
            return None
        # each minute while an agent started before the update may still be restarted; else 6-hourly (an old agent of
        # a done, stopped or archived task is never restarted: its stand-ins go once it ends)
        if last and time.time() * 1000 - last < (every_s if j.get("restart") else 6 * 3600) * 1000:
            return None
        if not pending(home):
            return None
        import fcntl
        os.makedirs(c.state, exist_ok=True)
        with open(os.path.join(c.state, "rename.lock"), "a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                return None   # another shepherdr-task (or the installer) is moving it now
            return migrate(home)
    except Exception:   # anything: the next run tries again, and `shepherdr doctor` says what's left
        return None


def leftovers(home=None, state=None, hc=True, cli=True, env=None, session=None, store=None):
    """Every old name of ours still on this machine, in words ([] once the move is whole). Read-only."""
    c = Ctx(home, state, True, hc, cli, session, env, store)
    out = []
    terminals = _terminals(c)
    waiting = old_agents(c, terminals)
    in_use = {str(k.get("template")) for k in waiting if k.get("template")}
    for path in _old_bins(c):
        if True:
            out.append(f"{_short(c, path)}" + (" (a stand-in until older agents restart)" if is_bridge(path) else ""))
    if os.path.lexists(c.p(OLD_TOOLS_HOME)):
        out.append(f"~/{OLD_TOOLS_HOME}" + (" (a stand-in link until older agents restart)" if os.path.islink(c.p(OLD_TOOLS_HOME)) else ""))
    d = c.p(TEMPLATES)
    for name in sorted(os.listdir(d)) if os.path.isdir(d) else []:
        if name.endswith(".bak"):
            continue
        if name.startswith(OLD + "-") or (name.endswith((".md", ".md.new")) and old_in(_read(os.path.join(d, name)) or "")):
            out.append(f"herdr-core template {name}" + (" (kept as a stand-in until older agents restart)" if name[:-3] in in_use else ""))
    for k in terminals:
        if any(n.startswith(OLD + ".") for n in (k.get("labels") or {})) or k.get("name") == OLD_SCHEDULER:
            out.append(f"terminal {k['address']}{' (' + k['name'] + ')' if k.get('name') else ''}: old labels or name")
    n = len(waiting)
    if n:
        out.append(f"{n} agent(s) started before the rename, restarted once idle")
    cj = _read(c.p(".claude.json"))
    try:
        claude = json.loads(cj) if cj else {}
    except ValueError:
        claude = {}
    scopes = [(None, claude.get("mcpServers"))] + [(p, (d or {}).get("mcpServers")) for p, d in (claude.get("projects") or {}).items() if isinstance(d, dict)]
    for proj, servers in scopes:
        for name, s in (servers or {}).items():
            if isinstance(s, dict) and _mcp_old(s.get("command")):
                out.append(f"Claude Code's MCP server {name}{' in ' + _short(c, proj) if proj else ''} runs {OLD}-mcp")
    code, so = c.cli(["codex", "mcp", "list", "--json"])
    try:
        servers = json.loads(so) if code == 0 and so.strip() else []
    except ValueError:
        servers = []
    out += [f"Codex's MCP server {s.get('name')} runs {OLD}-mcp" for s in servers if isinstance(servers, list) and isinstance(s, dict)
            and _mcp_old(((s.get("transport") or {}).get("command")))]
    code, so = c.cli(["agent-browser", "session", "list"], timeout=20)
    if code == 0:
        wait = " (kept as a stand-in until older agents restart)" if n else ""
        out += [f"browser session {s}{wait}" for s in re.findall(r"^\s*(" + OLD + r"-[\w.-]+)\s*$", so, re.M)]
    return out


# ---- the agents started before the update (the scheduler's round) -----------------------------------------------

def agents_pass(home=None):
    """Each agent started with the old names, restarted on its own conversation once idle, with NOTE. -> [lines]."""
    if test_world():
        return []
    try:
        with open(os.path.join(Ctx(home, hc=False, cli=False).state, "rename.json")) as f:
            if not json.load(f).get("restart"):
                return []   # none to restart (the last run said so; an older journal without it: none either)
    except (OSError, ValueError, Exception):
        return []
    from .agents import agent_running
    from .base import ENTRY, run
    from .revive import is_assistant
    c = Ctx(home)
    out = []
    tried = _tried(c)
    for k in old_agents(c):
        state = ((k.get("status") or {}).get("state"))
        if state in ("working", "blocked") or not agent_running(k):
            continue
        labels = k.get("labels") or {}
        key = labels.get(f"{NEW}.task") or labels.get(f"{OLD}.task")
        role = labels.get(f"{NEW}.role") or labels.get(f"{OLD}.role")
        if key and role not in ("reviewer", "helper"):
            # SHEP-569: one try per task, ever: a restart that failed (or whose agent exited at start) is
            # reported once here and in rename.log, never tried again round after round
            if key in tried:
                continue
            ref = _task_ref(c, key)
            if not ref:
                continue   # never a done, accepted, stopped or archived task's: switch would start it again
            _try(c, tried, key)
            r = run([sys.executable, ENTRY, "switch", ref[0], "--folder", ref[1], "--when-idle", "--note", NOTE])
            out.append(f"{key}: {'restarted on its conversation' if r.returncode == 0 else 'not restarted (not tried again; restart it yourself): ' + (r.stderr or '').strip()[:200]}")
        elif not key and is_assistant(k):
            if k["address"] in tried:
                continue
            _try(c, tried, k["address"])
            # an Assistant: started again beside itself on its own conversation, NOTE its first message, as the app's
            # own restart does (service/restart.sh: same tab and chat, the old one ends)
            ok = restart_assistant_resumed(c, k)
            out.append(f"Assistant {k['address']}: {'restarted on its conversation' if ok else 'not restarted (not tried again)'}")
    if out:
        with open(os.path.join(c.state, "rename.log"), "a") as f:
            for line in out:
                f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} agents: {line}\n")
    return out


def _tried(c):
    """The task keys and Assistant addresses agents_pass already restarted (or tried to), from state/rename.json."""
    try:
        with open(os.path.join(c.state, "rename.json")) as f:
            return set((json.load(f) or {}).get("tried") or [])
    except (OSError, ValueError, AttributeError, TypeError):
        return set()


def _try(c, tried, who):
    """Remembers `who` in state/rename.json before its one restart (so a crash midway never makes it twice)."""
    tried.add(who)
    path = os.path.join(c.state, "rename.json")
    try:
        with open(path) as f:
            j = json.load(f)
    except (OSError, ValueError):
        j = {}
    if not isinstance(j, dict):
        j = {}
    j["tried"] = sorted(tried)
    _write(path, json.dumps(j, indent=2) + "\n")


def restart_assistant_resumed(c, k):
    """An idle Assistant restarted on its own conversation (its shepherdr.resume record) with NOTE first, through
    service/restart.sh beside the installed service. -> whether it did."""
    from .revive import read_record, resume_argv
    rec = read_record(k) or {}
    labels = k.get("labels") or {}
    if not rec.get("session") or rec.get("kind") not in ("claude", "codex") or not isinstance(rec.get("argv"), list):
        return False
    script = c.p(".local", "share", NEW, "service", "restart.sh")
    if not os.path.isfile(script):
        return False
    argv = resume_argv(rec["kind"], [modern(str(a)) for a in rec["argv"]], rec["session"], NOTE)
    env = {**c.env, "HC_SESSION": c.session, f"{NEW.upper()}_RESTART_RESUME": "1", f"{NEW.upper()}_RESTART_WHEN_IDLE": "1",
           f"{NEW.upper()}_RESTART_CHAT": labels.get(f"{NEW}.chat") or ""}
    try:
        r = subprocess.run(["bash", script, k["address"], json.dumps(argv)], env=env, stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE, universal_newlines=True, timeout=120, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        return False
    return r.returncode == 0 and bool(r.stdout.strip())


def at_work(t):
    """Whether a task is one people still have going: Working, or Ready and not yet accepted. Never one that is done,
    accepted, stopped by the person or archived (or not started): restarting its agent (switch) would bring it back."""
    return (isinstance(t, dict) and t.get("state") in ("running", "ready") and not t.get("archived")
            and not t.get("stopped_by") and not t.get("accepted_at"))


def _task_ref(c, key):
    """(id, folder) for a task key slug#id from its list on this machine, only while that task is at work (at_work)."""
    slug, _, n = str(key).partition("#")
    try:
        with open(os.path.join(c.store, slug + ".json")) as f:
            d = json.load(f)
    except (OSError, ValueError):
        return None
    t = next((t for t in d.get("tasks") or [] if isinstance(t, dict) and str(t.get("id")) == n), None)
    return (n, d.get("folder")) if d.get("folder") and n and at_work(t) else None


def restartable(c, terminals=None):
    """How many old agents agents_pass may still restart: a task's at work, or an Assistant, not tried yet."""
    from .revive import is_assistant
    tried = _tried(c)
    n = 0
    for k in old_agents(c, terminals):
        labels = k.get("labels") or {}
        key = labels.get(f"{NEW}.task") or labels.get(f"{OLD}.task")
        role = labels.get(f"{NEW}.role") or labels.get(f"{OLD}.role")
        if (key or k.get("address")) in tried:
            continue
        n += bool(_task_ref(c, key) and role not in ("reviewer", "helper")) if key else bool(is_assistant(k))
    return n


def cmd_rename(a):
    if a.check:
        left = leftovers()
        if a.json:
            print(json.dumps({"left": left}))
        else:
            print("\n".join(left) if left else f"Nothing named the old way ({OLD}-) is left here.")
        sys.exit(1 if left else 0)
    res = migrate(dry=a.dry_run)
    if a.json:
        print(json.dumps(res))
        return
    for line in res["changed"]:
        print(("would: " if a.dry_run else "") + line)
    for line in res["left"]:
        print("left: " + line)
    if res["waiting"]:
        print(f"{res['waiting']} agent(s) started before the rename keep a stand-in for the old commands until they restart (once idle).")
    if not (res["changed"] or res["left"] or res["waiting"]):
        print("Nothing to move: this machine already uses only the shepherdr- names.")
