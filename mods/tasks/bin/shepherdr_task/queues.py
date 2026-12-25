"""Queues: tasks that come after others, and a machine too busy to start more."""

import json
import os
import re
import subprocess
import sys

from .base import beside_store, ENTRY, Fail, guard, HOME, now, STORE
from .store import parse_ref, prefixes_in_use, quoted, read_list, store_path


# ---- queues ---------------------------------------------------------------------------------

# Another machine's task, as Shepherdr names it: its machine first ("vm-b:SHE-12", or "vm-b/SHE-12").
REMOTE = re.compile(r"(.+?)[:/]([A-Za-z]+[0-9]*-[0-9]+)")
EXT_EVERY = 60000  # how often a queue asks another machine about a task it waits for (ms)


def parse_after(s, text):
    """--after: (this folder's task numbers, other tasks). Tasks here by title or key ("Add the API route", HAT-3, 3),
    comma-separated (SHEP-322; keys alone may be split by spaces too). Another folder's on this machine by its key
    ("WEB-2"), another machine's with the machine first ("vm-b:HAT-12"): {ref, machine, prefix, id}."""
    if isinstance(text, (list, tuple)):  # #1744: --after given more than once: all of them
        text = ",".join(text)
    ids, ext = [], []
    keyish = re.compile(r"#?[0-9]+|[A-Za-z]+[0-9]*-[0-9]+|.+?[:/][A-Za-z]+[0-9]*-[0-9]+")
    words = [w for w in re.split(r"[,\s]+", text or "") if w.strip()]
    parts = words if all(keyish.fullmatch(w) for w in words) else [p.strip() for p in (text or "").split(",") if p.strip()]
    for part in parts:
        m = REMOTE.fullmatch(part)
        if m and keyish.fullmatch(part):
            pre, n = parse_ref(m.group(2))
            ext.append({"ref": f"{m.group(1)}:{pre}-{n}", "machine": m.group(1), "prefix": pre, "id": n})
            continue
        try:
            pre, n = parse_ref(part)
        except Fail:
            pre = n = None
        if pre and pre != s.prefix and pre in prefixes_in_use():
            ext.append({"ref": f"{pre}-{n}", "machine": None, "prefix": pre, "id": n})
            continue
        ids.append(s.find(part)["id"])
    return ids, ext


def ext_state(x):
    """Another task's state now ("done", "running", ...): None when it isn't there (removed: it
    holds nothing up); raises Fail when its machine or folder can't be asked."""
    ref = f"{x['prefix']}-{x['id']}"
    if not x.get("machine"):
        folder = prefixes_in_use().get(x["prefix"])
        if not folder:
            return None
        d = read_list(store_path(folder)[1])
        if d is None:
            raise Fail(f"Couldn't read {ref}'s list.")
        t = next((t for t in d.get("tasks") or [] if t.get("id") == x["id"]), None)
        if t and t.get("title"):
            x["title"] = t["title"]  # SHEP-322: what a reason says instead of its key
        return t.get("state") if t else None
    args = [sys.executable, ENTRY, "--on", x["machine"], "show", ref, "--json"]
    guard(["hc"])
    try:
        r = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=60)
    except subprocess.TimeoutExpired:
        raise Fail(f"{x['machine']} didn't answer.")
    try:
        d = json.loads(r.stdout)
    except ValueError:
        d = None
    if isinstance(d, dict) and d.get("state"):
        if d.get("title"):
            x["title"] = d["title"]
        return d["state"]
    err = (d or {}).get("error") if isinstance(d, dict) else None
    if err and ("No task" in err or "isn't a task" in err):
        return None
    last = ((r.stderr or "").strip().splitlines() or [f"Couldn't ask {x['machine']}."])[-1]
    raise Fail(err or re.sub(r"^[\w.]*Fail: ", "", last))


def refresh_ext(s, task, force=False, budget=None):
    """Asks again about the other tasks it waits for: another folder's at once, another machine's
    at most every EXT_EVERY (budget: how many machine calls are left this pass, a [n] list)."""
    for x in task.get("after_ext") or []:
        if x.get("state") == "done":
            continue
        if x.get("machine") and not force:
            if now() - (x.get("checked") or 0) < EXT_EVERY or (budget is not None and budget[0] <= 0):
                continue
            if budget is not None:
                budget[0] -= 1
        try:
            st = ext_state(x)
            x.pop("error", None)
            x["state"] = st or "gone"
        except Fail as e:
            x["error"] = str(e)
        x["checked"] = now()
        s.dirty = True


def waiting_ext(task):
    """The other tasks it waits for that aren't done (a removed one holds nothing up), as refs."""
    return [x["ref"] for x in task.get("after_ext") or [] if x.get("state") not in ("done", "gone")]


def after_refs(s, task):
    """Everything it comes after, as people write it: HAT-3, WEB-2, vm-b:HAT-12."""
    return [f"{s.prefix}-{i}" for i in task.get("after") or []] + [x["ref"] for x in task.get("after_ext") or []]


def set_after(s, task, ids, ext=()):
    """Sets the tasks this one comes after, refusing unknown tasks and loops. Other folders' and
    machines' tasks must be there now (asked once here)."""
    known = {t["id"]: t for t in s.data["tasks"]}
    for i in ids:
        if i == task["id"]:
            raise Fail(f"{s.name(task)} can't come after itself.")
        if i not in known:
            raise Fail(f"No task {s.prefix}-{i} here.")
    # A loop: following "after" from the new ones leads back to this task.
    seen, todo = set(), list(ids)
    while todo:
        i = todo.pop()
        if i == task["id"]:
            raise Fail(f"That makes a loop: {s.name(task)} would end up waiting for itself.")
        if i in seen or i not in known:
            continue
        seen.add(i)
        todo.extend(known[i].get("after") or [])
    checked = []
    for x in ext:
        x = dict(x)
        try:
            st = ext_state(x)
        except Fail as e:
            raise Fail(f"Couldn't check {x['ref']}: {e}")
        if st is None:
            raise Fail(f"There is no task {x['ref']}" + (f" on {x['machine']}." if x.get("machine") else " on this machine."))
        x.update(state=st, checked=now())
        checked.append(x)
    task["after"] = ids
    if checked:
        task["after_ext"] = checked
    else:
        task.pop("after_ext", None)
    s.dirty = True


def waiting_for(s, task):
    """The tasks it comes after that aren't done yet (removed ones don't hold it up)."""
    known = {t["id"]: t for t in s.data["tasks"]}
    return [i for i in task.get("after") or [] if i in known and known[i]["state"] != "done"]


def queue_reason(s, task):
    """Why a start has to wait, in plain words: 'after "Add the API route"', or its machine too busy
    ("vm-a's memory is 92% full", HERD-40); None when it can go. Never a count: any number of tasks
    run at once (3.2)."""
    refresh_ext(s, task)
    known = {t["id"]: t for t in s.data["tasks"]}
    # SHEP-322: by title, never by key
    wait = [quoted(known[i].get("title")) for i in waiting_for(s, task)] + [
        quoted(x["title"]) if x.get("title") else "a task on " + x["machine"] if x.get("machine") else "a task in another folder"
        for x in task.get("after_ext") or [] if x.get("state") not in ("done", "gone")]
    if wait:
        return "after " + ", ".join(wait)
    return machine_hold()


# ---- the machine's room (HERD-40) -------------------------------------------------------------
# New tasks wait while this machine's memory, CPU load or disk is over its start limit (Settings
# > Machines, as Shepherdr's). Herdr's tick on another machine passes that machine's name and
# limits (--machine, --hold: the settings live where the window is); they're kept in
# machine-hold.json so a start or the scheduler's tick there use them too, until this machine's
# settings file is saved after them (#768).

# Beside the task lists, not among them: the Tasks panel reads and watches every file there.
HOLD_FILE = beside_store("machine-hold", "machine-hold.json")
_hold = {}


def set_hold(machine=None, limits=None):
    """This process's machine name and limits, as Herdr's tick sent them (kept for later runs,
    written only when they change)."""
    _hold.clear()
    _hold.update({"machine": machine, "limits": limits})
    try:
        with open(HOLD_FILE) as f:
            if json.load(f) == {"machine": machine, "limits": limits}:
                os.utime(HOLD_FILE)  # still current: newer than a settings file it agrees with
                return
    except (OSError, ValueError):
        pass
    try:
        os.makedirs(os.path.dirname(HOLD_FILE), exist_ok=True)
        tmp = f"{HOLD_FILE}.{os.getpid()}.tmp"
        with open(tmp, "w") as f:
            json.dump({"machine": machine, "limits": limits}, f)
        os.replace(tmp, HOLD_FILE)
    except OSError:
        pass


# What fills a disk that holds new tasks (SHEP-275): its biggest folders, found by du in the background
# (`shepherdr-task _disk-top`, never in a tick or a start) and kept here a while; the hold says them once known.
DISK_TOP = os.path.join(os.path.dirname(HOLD_FILE), "disk-top.json")
DISK_TOP_MS = 30 * 60000      # how long what was found stands
DISK_TOP_RETRY_MS = 10 * 60000  # a look that never wrote back (du slow, killed) is tried again after this


def disk_top(path):
    """What fills `path`'s disk, in a few words, as last found (None until then); starts a fresh look in
    the background when there's none or it's old."""
    try:
        with open(DISK_TOP) as f:
            d = json.load(f)
    except (OSError, ValueError):
        d = {}
    mine = d.get("path") == path
    if not (mine and now() - (d.get("at") or 0) < DISK_TOP_MS) and now() - (d.get("started") or 0) >= DISK_TOP_RETRY_MS:
        write_disk_top({**(d if mine else {}), "path": path, "started": now()})
        try:
            subprocess.Popen([sys.executable, ENTRY, "_disk-top", path], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, start_new_session=True)
        except OSError:
            pass
    return d.get("words") if mine else None


def write_disk_top(d):
    try:
        os.makedirs(os.path.dirname(DISK_TOP), exist_ok=True)
        tmp = f"{DISK_TOP}.{os.getpid()}.tmp"
        with open(tmp, "w") as f:
            json.dump(d, f)
        os.replace(tmp, DISK_TOP)
    except OSError:
        pass


def cmd_disk_top(args):
    """Background: finds what fills a disk (machine.biggest) and keeps it for disk_top()."""
    from .machine import biggest, biggest_words
    top = biggest(args.path)
    write_disk_top({"path": args.path, "at": now(), "started": now(), "words": biggest_words(top) if top else None})
    return 0


def machine_hold():
    """Why new tasks wait on this machine now ("vm-a's memory is 92% full"), or None. Sampled once per
    run; anything that fails to read leaves the queue alone."""
    if "reason" in _hold:
        return _hold["reason"]
    try:
        from .machine import hold_reason, sample
        from . import settings
        from .settings import machine_limits, machine_name
        if "limits" not in _hold:
            try:
                with open(HOLD_FILE) as f:
                    _hold.update(json.load(f))
                # Settings saved since a tick kept its limits win (#768): Settings > Machines apply
                # at once, never shadowed by an old --hold.
                if os.path.getmtime(settings.SETTINGS) > os.path.getmtime(HOLD_FILE):
                    _hold["limits"] = None
            except (OSError, ValueError):
                _hold.setdefault("machine", None)
                _hold.setdefault("limits", None)
        limits = _hold.get("limits") if _hold.get("limits") is not None else machine_limits(_hold.get("machine"))
        h = sample()
        why = hold_reason(h, limits)
        if why and why.startswith("disk"):
            # SHEP-275: what fills it, once a look in the background found out.
            full = max(h.get("disks") or [], key=lambda x: x["pct"], default=None)
            top = disk_top(HOME if full["path"] == "home" else full["path"]) if full else None
            if top:
                why += f" (biggest: {top})"
        name = _hold.get("machine") or machine_name()
        reason = (f"{name}'s {why}" if name else f"This computer's {why}") if why else None
    except Exception:
        reason = None
    _hold["reason"] = reason
    return reason
