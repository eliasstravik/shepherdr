"""Leftovers (SHEP-565): what a task started and left running after it finished (dev servers, previews, test servers,
browsers, watchers) is stopped, and the private shares (tailscale serve) that pointed at them are closed. Nothing is
deleted: only processes stop, and each stop is logged (stopped.log).

Whose a process is: the task key its environment carries (SHEPHERDR_BROWSER_TASK, which every task's shell has and every
process it starts inherits), else its nearest ancestor's (Chrome overwrites its own), else a Done task's worktree in
its folder or command line. A process is only stopped when all of these hold:
- its task is finished here: Done (archived too), stopped back to the list, failed, or removed. Never a running or
  Ready task's;
- it is an orphan: no herdr-core terminal above it (a live agent's own processes are its terminal's business);
- it isn't Shepherdr's own (herdr-core, shepherdr-task, shepherdr-artifact's server, a space's browser, the service);
- it isn't kept: a task (or the person) keeps one for the person with `shepherdr-task keep`, listed in Settings ›
  Machines with a Stop button;
- it has looked like this for GRACE_S (an agent checking its proof just after merge isn't cut off).
A process with no task of Shepherdr's is never touched.

Every pass also writes usage.json: memory in use per task (and per space browser) here, the kept ones and the last
stops, which Settings › Machines shows (machine.py reads it)."""

import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time

from .base import HOME, STORE, WHERE

DIR = os.environ.get("SHEPHERDR_TASK_LEFTOVERS") or os.path.join(WHERE.roots["state"], "leftovers")
GRACE_S = 10 * 60      # a finished task's process seen this long before it's stopped
KILL_S = 30            # still there this long after SIGTERM: SIGKILL
EVERY_S = 60           # a pass at most this often (the tick runs more often)
MAC = sys.platform == "darwin"
TAG = "SHEPHERDR_BROWSER_TASK"
# Shepherdr's own and herdr-core's: never stopped here, whoever started them
OWN = re.compile(r"(^|/)(herdr-core|hc|shepherdr-task|shepherdr-artifact|shepherdr-browser|shepherdr-desktop|shepherdr-mcp|shepherdr-secret|"
                 r"shepherdr|tailscaled?)(\s|$)|/shepherdr/agent-browser/|service/main\.ts|shepherdr_task|tailscale")
FINISHED = ("done", "todo", "failed")


def path(name):
    return os.path.join(DIR, name)


def _read_json(p, dflt):
    try:
        with open(p) as f:
            return json.load(f)
    except (OSError, ValueError):
        return dflt


def _write_json(p, d):
    os.makedirs(DIR, exist_ok=True)
    tmp = p + ".tmp"
    with open(tmp, "w") as f:
        json.dump(d, f)
    os.replace(tmp, p)


def _log(entry):
    os.makedirs(DIR, exist_ok=True)
    with open(path("stopped.log"), "a") as f:
        f.write(json.dumps(entry) + "\n")


# ---- what runs here --------------------------------------------------------------------------------------------------

def _tags(env_text):
    m = re.search(r"(?:^|[\0 ])%s=([^\0 ]+)" % TAG, env_text)
    s = re.search(r"(?:^|[\0 ])AGENT_BROWSER_PROFILE=([^\0 ]+)", env_text)
    return (m.group(1) if m else None), (s.group(1) if s else None)


def scan():
    """{pid: {pid, ppid, kb, cmd, cwd, key, profile}} for this user's processes (key: its own task tag)."""
    out = {}
    if not MAC and os.path.isdir("/proc"):
        uid = os.getuid()
        for d in os.listdir("/proc"):
            if not d.isdigit():
                continue
            p = "/proc/" + d
            try:
                if os.stat(p).st_uid != uid:
                    continue
                with open(p + "/stat") as f:
                    st = f.read()
                ppid = int(st[st.rindex(")") + 2:].split()[1])
                with open(p + "/cmdline", "rb") as f:
                    cmd = f.read().replace(b"\0", b" ").decode("utf8", "replace").strip()
                kb = 0
                with open(p + "/status") as f:
                    for line in f:
                        if line.startswith("VmRSS:"):
                            kb = int(line.split()[1])
                            break
                try:
                    with open(p + "/environ", "rb") as f:
                        env = f.read().decode("utf8", "replace")
                except OSError:
                    env = ""
                try:
                    cwd = os.readlink(p + "/cwd")
                except OSError:
                    cwd = ""
            except (OSError, ValueError, IndexError):
                continue
            if not cmd:
                continue  # a kernel thread or a zombie
            key, profile = _tags(env)
            out[int(d)] = {"pid": int(d), "ppid": ppid, "kb": kb, "cmd": cmd, "cwd": cwd, "key": key, "profile": profile}
        return out
    # macOS: ps, with each process's environment after its command (-E: only this user's processes show theirs)
    try:
        base = subprocess.run(["ps", "-x", "-ww", "-o", "pid=,ppid=,rss=,command="], stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, universal_newlines=True, timeout=20).stdout
        envs = subprocess.run(["ps", "-x", "-E", "-ww", "-o", "pid=,command="], stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, universal_newlines=True, timeout=20).stdout
    except (OSError, subprocess.SubprocessError):
        return out
    env_of = {}
    for line in envs.splitlines():
        parts = line.strip().split(None, 1)
        if len(parts) == 2 and parts[0].isdigit():
            env_of[int(parts[0])] = parts[1]
    for line in base.splitlines():
        parts = line.strip().split(None, 3)
        if len(parts) < 4 or not parts[0].isdigit():
            continue
        pid = int(parts[0])
        key, profile = _tags(env_of.get(pid, ""))
        out[pid] = {"pid": pid, "ppid": int(parts[1]), "kb": int(parts[2] or 0), "cmd": parts[3], "cwd": "", "key": key, "profile": profile}
    return out


def _chain(procs, pid):
    """pid's ancestors, nearest first."""
    seen, out = set(), []
    p = procs.get(pid)
    while p and p["ppid"] not in seen and p["ppid"] in procs:
        seen.add(p["ppid"])
        p = procs[p["ppid"]]
        out.append(p)
    return out


def own(p):
    return bool(OWN.search(p["cmd"]))


def mangled(folder):
    """A folder as Claude Code names its per-folder state (its scratchpads under /tmp/claude-<uid>/<this>/)."""
    return re.sub(r"[^A-Za-z0-9]", "-", folder)


def tasks_here():
    """{key: task or None}: every task on this machine's lists by key (None: a list that no longer has it)."""
    from .store import read_list, store_files
    out = {}
    for p in store_files():
        d = read_list(p)
        if not d:
            continue
        slug = os.path.basename(p)[:-5]
        out[slug] = {str(t.get("id")): t for t in d.get("tasks") or []}
    return out


def task_of(lists, key):
    """(known, task): known False when the key's list isn't on this machine (leave it alone)."""
    slug, _, tid = (key or "").partition("#")
    if slug not in lists:
        return False, None
    return True, lists[slug].get(tid)


def attribute(procs, lists):
    """Each process's task key (its own tag, its nearest tagged ancestor's, else a finished task's worktree in its
    folder or command) and whether it is under a herdr-core terminal."""
    trees = []
    for slug, tasks in lists.items():
        for tid, t in tasks.items():
            wt = t.get("worktree")
            if wt and t.get("state") in FINISHED and len(wt) > 8:
                trees.append((wt, mangled(wt), f"{slug}#{tid}"))
    for pid, p in procs.items():
        up = _chain(procs, pid)
        p["boxed"] = any(re.search(r"(^|/)(herdr-core|hc)(\s|$)", a["cmd"]) for a in up)
        p["owner"] = p["key"] or next((a["key"] for a in up if a["key"]), None)
        if not p["owner"]:
            for wt, mg, key in trees:
                if p["cwd"].startswith(wt + "/") or p["cwd"] == wt or wt in p["cmd"] or mg in p["cmd"] or mg in p["cwd"]:
                    p["owner"] = key
                    break
        p["space_browser"] = None
        prof = p["profile"] or next((a["profile"] for a in up if a["profile"]), None)
        spaces = os.path.join(WHERE.path("browser"), "spaces") + os.sep
        if prof and prof.startswith(spaces):
            p["space_browser"] = prof[len(spaces):]
    return procs


# ---- kept for the person ---------------------------------------------------------------------------------------------

def kept():
    return [k for k in _read_json(path("kept.json"), []) if isinstance(k, dict) and k.get("id")]


def is_kept(p, keep):
    for k in keep:
        if k.get("pid") and k["pid"] == p["pid"]:
            return k
        f = k.get("folder")
        if f and (p["cwd"] == f or p["cwd"].startswith(f.rstrip("/") + "/") or f in p["cmd"]):
            return k
    return None


def keep(pid=None, folder=None, why="", what="", key=None):
    """One kept for the person: a process (and what it started), or every process in a folder. Returns its entry."""
    if not pid and not folder:
        raise ValueError("Say which: --pid or --dir.")
    procs = scan()
    if pid and pid not in procs:
        raise ValueError(f"No process {pid} of yours runs here.")
    entry = {"id": "k%x" % int(time.time() * 1000), "pid": pid or None, "folder": os.path.abspath(os.path.expanduser(folder)) if folder else None,
             "key": key or (procs.get(pid) or {}).get("key") or os.environ.get(TAG), "why": why.strip()[:200],
             "what": (what.strip() or (procs[pid]["cmd"] if pid else os.path.basename(folder.rstrip("/"))))[:120], "at": int(time.time() * 1000)}
    _write_json(path("kept.json"), kept() + [entry])
    return entry


def unkeep(kid, stop=True):
    """A kept one dropped, and (stop) its processes stopped now. Returns what was stopped."""
    keep_list = kept()
    k = next((x for x in keep_list if x["id"] == kid), None)
    if not k:
        raise ValueError("Nothing kept by that name here.")
    _write_json(path("kept.json"), [x for x in keep_list if x["id"] != kid])
    if not stop:
        return []
    procs = scan()
    for p in procs.values():
        p.setdefault("owner", p["key"])
    hits = [p for p in procs.values() if is_kept(p, [k]) and not own(p)]
    return _stop(procs, hits, "kept-stopped", force=False)


# ---- stopping --------------------------------------------------------------------------------------------------------

def _tree(procs, roots):
    """roots and everything below them, each once."""
    kids = {}
    for p in procs.values():
        kids.setdefault(p["ppid"], []).append(p["pid"])
    out, todo = [], [r["pid"] for r in roots]
    while todo:
        pid = todo.pop()
        if pid in out or pid not in procs:
            continue
        out.append(pid)
        todo += kids.get(pid, [])
    return out


def ports_of(pids):
    """The TCP ports these processes listen on."""
    pids = set(pids)
    if not pids:
        return set()
    if not MAC and os.path.isdir("/proc"):
        inodes = {}
        for f in ("/proc/net/tcp", "/proc/net/tcp6"):
            try:
                with open(f) as fh:
                    next(fh)
                    for line in fh:
                        c = line.split()
                        if len(c) > 9 and c[3] == "0A":  # LISTEN
                            inodes[c[9]] = int(c[1].rsplit(":", 1)[1], 16)
            except (OSError, StopIteration, ValueError):
                pass
        out = set()
        for pid in pids:
            try:
                for fd in os.listdir(f"/proc/{pid}/fd"):
                    m = re.match(r"socket:\[(\d+)\]", os.readlink(f"/proc/{pid}/fd/{fd}"))
                    if m and m.group(1) in inodes:
                        out.add(inodes[m.group(1)])
            except OSError:
                pass
        return out
    lsof = shutil.which("lsof") or "/usr/sbin/lsof"
    try:
        text = subprocess.run([lsof, "-nP", "-a", "-p", ",".join(map(str, pids)), "-iTCP", "-sTCP:LISTEN", "-Fn"],
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, universal_newlines=True, timeout=20).stdout
    except (OSError, subprocess.SubprocessError):
        return set()
    return {int(m.group(1)) for m in re.finditer(r"^n.*:(\d+)$", text, re.M)}


def tailscale_cmd():
    return os.environ.get("SHEPHERDR_TASK_TAILSCALE") or shutil.which("tailscale")


def _ts_off(ts, args):
    """One `tailscale serve ... off`. Tailscale wants root for any change once the config serves a file or folder
    (another share's); then `sudo -n` once, which never asks for a password (it fails where one is needed)."""
    run = lambda argv: subprocess.run(argv, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, universal_newlines=True, timeout=30)
    try:
        r = run([ts, "serve", *args])
        if r.returncode == 0:
            return True
        if "root" in (r.stderr or "") and shutil.which("sudo"):
            return run(["sudo", "-n", ts, "serve", *args]).returncode == 0
    except (OSError, subprocess.SubprocessError):
        pass
    return False


def close_shares(ports):
    """Turns off the tailscale serve handlers that proxied to one of these local ports. Returns what it closed."""
    ts = tailscale_cmd()
    if not ports or not ts:
        return []
    try:
        st = json.loads(subprocess.run([ts, "serve", "status", "--json"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                       universal_newlines=True, timeout=20).stdout or "{}")
    except (OSError, subprocess.SubprocessError, ValueError):
        return []
    local = lambda target: (lambda m: int(m.group(1)) if m else None)(
        re.match(r"^(?:https?://)?(?:127\.0\.0\.1|localhost|\[::1\])?:(\d+)(?:/.*)?$", str(target or "")))
    closed = []
    for host, web in (st.get("Web") or {}).items():
        hport = host.rsplit(":", 1)[-1]
        for mount, h in ((web or {}).get("Handlers") or {}).items():
            if local((h or {}).get("Proxy")) in ports:
                if _ts_off(ts, [f"--https={hport}", "--set-path", mount, "off"]):
                    closed.append(f"https:{hport}{mount}")
    for tport, t in (st.get("TCP") or {}).items():
        if local((t or {}).get("TCPForward")) in ports:
            if _ts_off(ts, [f"--tcp={tport}", "off"]):
                closed.append(f"tcp:{tport}")
    return closed


def _alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _stop(procs, roots, why, force=False):
    """SIGTERM (force: SIGKILL) to roots and all below them, their shares closed; each logged."""
    pids = _tree(procs, roots)
    pids = [p for p in pids if p != os.getpid() and p not in {a["pid"] for a in _chain(procs, os.getpid())}]
    if not pids:
        return []
    ports = ports_of(pids)
    sig = signal.SIGKILL if force else signal.SIGTERM
    done = []
    for pid in pids:
        try:
            os.kill(pid, sig)
        except OSError:
            continue
        p = procs[pid]
        done.append({"pid": pid, "task": p.get("owner"), "cmd": p["cmd"][:300], "mb": round(p["kb"] / 1024), "why": why,
                     "signal": "KILL" if force else "TERM"})
    shares = close_shares(ports)
    at = int(time.time() * 1000)
    for d in done:
        _log({"at": at, **d, **({"ports": sorted(ports)} if ports else {}), **({"shares": shares} if shares else {})})
    return done


# ---- the pass --------------------------------------------------------------------------------------------------------

def finished(lists, key):
    known, t = task_of(lists, key)
    if not known:
        return False
    return t is None or t.get("state") in FINISHED


def usage(procs, lists, keep_list, stops):
    """Memory per task (and space browser) here, the kept ones, the last stops: Settings › Machines' lines."""
    by = {}
    for p in procs.values():
        k = ("browser:" + p["space_browser"]) if p.get("space_browser") else p.get("owner")
        if not k:
            continue
        b = by.setdefault(k, {"key": k, "kb": 0, "n": 0})
        b["kb"] += p["kb"]
        b["n"] += 1
    rows = []
    for b in by.values():
        if b["key"].startswith("browser:"):
            title, state = "Space browser", "browser"
        else:
            known, t = task_of(lists, b["key"])
            title, state = ((t or {}).get("title") or "Removed task", (t or {}).get("state") or "removed") if known else (b["key"], "")
        rows.append({"key": b["key"], "title": title, "state": state, "mb": round(b["kb"] / 1024), "n": b["n"]})
    rows.sort(key=lambda r: -r["mb"])
    ks = []
    for k in keep_list:
        hits = [p for p in procs.values() if is_kept(p, [k])]
        ks.append({**k, "running": bool(hits), "mb": round(sum(p["kb"] for p in hits) / 1024)})
    return {"at": int(time.time() * 1000), "tasks": rows[:30], "kept": ks, "stopped": stops[-10:]}


def leftover_pass(report, force=False):
    """Stops finished tasks' leftovers here (see the module's words) and writes usage.json. At most every EVERY_S."""
    state = _read_json(path("state.json"), {})
    t0 = time.time()
    if not force and t0 - state.get("at", 0) < EVERY_S:
        return
    lists = tasks_here()
    procs = attribute(scan(), lists)
    keep_list = kept()
    # kept by pid: dropped once that process is gone
    gone = [k for k in keep_list if k.get("pid") and not k.get("folder") and k["pid"] not in procs]
    if gone:
        keep_list = [k for k in keep_list if k not in gone]
        _write_json(path("kept.json"), keep_list)
    seen, termed = state.get("seen", {}), state.get("termed", {})
    now_seen, due, kill = {}, [], []
    busy = None
    for pid, p in procs.items():
        key = p.get("owner")
        if not key or key.startswith("chat:") or p["boxed"] or own(p) or p.get("space_browser") or is_kept(p, keep_list):
            continue
        if not finished(lists, key):
            continue
        if busy is None:
            from .archive import busy_task_keys
            try:
                busy = busy_task_keys()
            except Exception:
                busy = set()
        if key in busy:
            continue
        sid = f"{pid}:{p['cmd'][:60]}"
        if str(pid) in termed and t0 - termed[str(pid)] >= KILL_S:
            kill.append(p)
            continue
        if str(pid) in termed:
            now_seen[sid] = seen.get(sid, t0)
            continue
        now_seen[sid] = seen.get(sid, t0)
        if t0 - now_seen[sid] >= GRACE_S:
            due.append(p)
    # only the top of each tree: what it started goes with it
    due_pids = {p["pid"] for p in due}
    tops = [p for p in due if p["ppid"] not in due_pids]
    stops = []
    if tops:
        stops += _stop(procs, tops, "task finished")
        for d in stops:
            termed[str(d["pid"])] = t0
    if kill:
        stops += _stop(procs, kill, "still running after SIGTERM", force=True)
    termed = {pid: at for pid, at in termed.items() if int(pid) in procs and t0 - at < 3600}
    _write_json(path("state.json"), {"at": t0, "seen": now_seen, "termed": termed})
    old = _read_json(path("usage.json"), {}).get("stopped") or []
    _write_json(path("usage.json"), usage(procs, lists, keep_list, old + stops))
    if stops:
        report.setdefault("leftovers_stopped", []).extend(f"{d['task']}: {d['cmd'][:60]}" for d in stops)


# ---- shepherdr-task keep -------------------------------------------------------------------------------------------------

def cmd_keep(args):
    from .base import Fail
    try:
        _keep_cmd(args)
    except ValueError as e:
        raise Fail(str(e))


def _keep_cmd(args):
    from .output import say
    if args.stop:
        stopped = unkeep(args.stop, stop=True)
        say(args, {"ok": True, "stopped": stopped}, f"Stopped {len(stopped)} process{'es' if len(stopped) != 1 else ''}; no longer kept.")
        return
    if args.drop:
        unkeep(args.drop, stop=False)
        say(args, {"ok": True}, "No longer kept: it stops once its task is finished.")
        return
    if args.pid or args.dir:
        e = keep(args.pid, args.dir, args.why or "", args.what or "")
        say(args, {"ok": True, "kept": e}, f"Kept for the person ({e['id']}): it keeps running after the task and shows in "
                                           "Settings › Machines with a Stop button.")
        return
    ks = kept()
    say(args, {"ok": True, "kept": ks}, "\n".join(f"{k['id']}  {k['what']}  ({k['why'] or 'no reason given'})" for k in ks) or "Nothing kept here.")
