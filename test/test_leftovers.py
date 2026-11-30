"""Finished tasks' leftovers stop on their own (SHEP-565): real throwaway processes, a fake tailscale, a temp state dir.

Only a finished task's orphans stop, after the grace; a running task's, an untagged process, Shepherdr's own and a kept
one never do. Their private shares close, each stop is logged, and usage.json says the memory by task."""
import home_guard  # noqa: F401  (first: every test on a throwaway home, never the real one)
import json
import shlex
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "mods", "tasks", "bin"))
from herdr_task import archive, browsers, leftovers as L  # noqa: E402

LISTEN = ("import socket,time,sys; s=socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); "
          "s.bind(('127.0.0.1',0)); s.listen(); print(s.getsockname()[1], flush=True); time.sleep(300)")


class Leftovers(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.procs = []
        for name, value in (("DIR", os.path.join(self.dir, "state")), ("GRACE_S", 0), ("EVERY_S", 0), ("KILL_S", 0)):
            p = mock.patch.object(L, name, value)
            p.start()
            self.addCleanup(p.stop)
        self.lists = {"dev-shop": {"1": {"id": 1, "title": "Fix login", "state": "done"},
                                   "2": {"id": 2, "title": "Add search", "state": "running"}}}
        for p in (mock.patch.object(L, "tasks_here", lambda: self.lists),
                  mock.patch.object(archive, "busy_task_keys", lambda: set())):
            p.start()
            self.addCleanup(p.stop)
        # a fake tailscale: says one share proxies to the port it's given, and logs what it's asked
        self.ts_log = os.path.join(self.dir, "ts.log")
        self.ts = os.path.join(self.dir, "tailscale")
        os.environ["HERDR_TASK_TAILSCALE"] = self.ts
        self.addCleanup(os.environ.pop, "HERDR_TASK_TAILSCALE", None)
        self.addCleanup(self.reap)

    def reap(self):
        for pid in self.procs:
            try:
                os.kill(pid, 9)
            except OSError:
                pass

    def fake_tailscale(self, port):
        status = {"TCP": {"443": {"HTTPS": True}}, "Web": {"demo.ts.net:443": {"Handlers": {
            "/shop": {"Proxy": f"http://127.0.0.1:{port}"}, "/other": {"Proxy": "http://127.0.0.1:1"}}}}}
        with open(self.ts, "w") as f:
            f.write("#!/bin/sh\necho \"$*\" >> %s\n[ \"$2\" = status ] && echo '%s'\nexit 0\n" % (self.ts_log, json.dumps(status)))
        os.chmod(self.ts, 0o755)

    def spawn(self, key=None, listen=False, cwd=None):
        """A detached process (an orphan, as a dev server left by a task's agent: not under this test's terminal)."""
        env = {k: v for k, v in os.environ.items() if k != L.TAG}
        if key:
            env[L.TAG] = key
        out = os.path.join(self.dir, "out-%d" % len(self.procs))
        cmd = "exec %s -c %s" % (sys.executable, shlex.quote(LISTEN)) if listen else "exec sleep 300"
        r = subprocess.run(["sh", "-c", '(%s) > "%s" 2>/dev/null & echo $!' % (cmd, out)], env=env, cwd=cwd,
                           stdout=subprocess.PIPE, universal_newlines=True, start_new_session=True)
        pid = int(r.stdout.strip())
        self.procs.append(pid)
        port = None
        t = time.time() + 5
        while listen and time.time() < t and not port:
            try:
                with open(out) as fh:
                    port = int(fh.read().strip() or 0) or None
            except (OSError, ValueError):
                pass
            time.sleep(0.05)
        t = time.time() + 5
        while time.time() < t and pid not in L.scan():
            time.sleep(0.05)
        return pid, port

    def alive(self, pid):
        try:
            with open("/proc/%d/stat" % pid) as f:
                return f.read().split(")")[-1].split()[0] != "Z"
        except OSError:
            return False

    def gone(self, pid, wait=5):
        t = time.time() + wait
        while time.time() < t:
            if not self.alive(pid):
                return True
            time.sleep(0.05)
        return False

    def passes(self, n=2):
        report = {}
        for _ in range(n):
            L.leftover_pass(report, force=True)
        return report

    def test_a_done_tasks_server_stops_and_its_share_closes(self):
        server, port = self.spawn("dev-shop#1", listen=True)
        self.fake_tailscale(port)
        report = self.passes()
        self.assertTrue(self.gone(server))
        self.assertIn("leftovers_stopped", report)
        with open(self.ts_log) as f:
            calls = f.read()
        self.assertIn("serve --https=443 --set-path /shop off", calls)
        self.assertNotIn("/other", calls)
        with open(os.path.join(L.DIR, "stopped.log")) as f:
            logged = [json.loads(x) for x in f]
        self.assertEqual(logged[0]["task"], "dev-shop#1")
        self.assertEqual(logged[0]["shares"], ["https:443/shop"])

    def test_never_a_running_tasks_an_untagged_one_or_an_unknown_lists(self):
        self.fake_tailscale(1)
        running, _ = self.spawn("dev-shop#2")
        plain, _ = self.spawn(None)
        other, _ = self.spawn("dev-elsewhere#1")
        self.passes(3)
        for p in (running, plain, other):
            self.assertTrue(self.alive(p))

    def test_a_removed_task_counts_as_finished(self):
        self.fake_tailscale(1)
        p, _ = self.spawn("dev-shop#9")
        self.passes()
        self.assertTrue(self.gone(p))

    def test_waits_out_the_grace(self):
        self.fake_tailscale(1)
        with mock.patch.object(L, "GRACE_S", 3600):
            p, _ = self.spawn("dev-shop#1")
            self.passes(3)
            self.assertTrue(self.alive(p))

    def test_kept_for_the_person_stays_until_stop(self):
        self.fake_tailscale(1)
        folder = tempfile.mkdtemp(dir=self.dir)
        p, _ = self.spawn("dev-shop#1", cwd=folder)
        k = L.keep(folder=folder, why="Elias's demo", what="shop preview")
        self.passes(3)
        self.assertTrue(self.alive(p))
        with open(os.path.join(L.DIR, "usage.json")) as fh:
            u = json.load(fh)
        self.assertEqual(u["kept"][0]["what"], "shop preview")
        self.assertTrue(u["kept"][0]["running"])
        stopped = L.unkeep(k["id"])
        self.assertTrue(self.gone(p))
        self.assertEqual([d["pid"] for d in stopped], [p])
        self.assertEqual(L.kept(), [])

    def test_kept_by_pid_is_forgotten_once_it_ends(self):
        self.fake_tailscale(1)
        p, _ = self.spawn("dev-shop#2")
        L.keep(pid=p, why="x")
        os.kill(p, 9)
        self.gone(p)
        self.passes(1)
        self.assertEqual(L.kept(), [])

    def test_shepherdrs_own_is_never_stopped(self):
        for cmd in ("/home/demo/.local/bin/herdr-core serve", "/usr/bin/python3 /home/demo/.local/bin/herdr-task tick",
                    "/bin/python3 /home/demo/.local/share/herdr/artifacts/bin/herdr-artifact _serve",
                    "bun /home/demo/shepherdr/service/main.ts", "/home/demo/.local/share/shepherdr/agent-browser/0.41.1/agent-browser"):
            self.assertTrue(L.own({"cmd": cmd}), cmd)
        for cmd in ("node /tmp/x/node_modules/.bin/vite preview", "python3 -m http.server 4331 --bind 127.0.0.1",
                    "/home/demo/.agent-browser/browsers/chrome-1/chrome --headless=new --use-mock-keychain --password-store=basic"):
            self.assertFalse(L.own({"cmd": cmd}), cmd)

    def test_children_go_with_their_parent_and_chrome_takes_its_parents_task(self):
        procs = {1: {"pid": 1, "ppid": 0, "kb": 1, "cmd": "/usr/lib/systemd/systemd --user", "cwd": "/", "key": None, "profile": None},
                 10: {"pid": 10, "ppid": 1, "kb": 1000, "cmd": "agent-browser", "cwd": "/w", "key": "dev-shop#1", "profile": None},
                 11: {"pid": 11, "ppid": 10, "kb": 2000, "cmd": "a-browser --remote-debugging-port=0", "cwd": "/w", "key": None, "profile": None},
                 20: {"pid": 20, "ppid": 1, "kb": 1, "cmd": "/home/demo/.local/bin/herdr-core hold", "cwd": "/", "key": None, "profile": None},
                 21: {"pid": 21, "ppid": 20, "kb": 1, "cmd": "claude", "cwd": "/w", "key": "dev-shop#1", "profile": None}}
        L.attribute(procs, self.lists)
        self.assertEqual(procs[11]["owner"], "dev-shop#1")
        self.assertFalse(procs[10]["boxed"])
        self.assertTrue(procs[21]["boxed"])
        self.assertEqual(sorted(L._tree(procs, [procs[10]])), [10, 11])

    def test_a_done_tasks_worktree_claims_untagged_ones(self):
        wt = "/home/demo/.local/share/shepherdr/worktrees/shop/task-fix-login"
        self.lists["dev-shop"]["1"]["worktree"] = wt
        procs = {5: {"pid": 5, "ppid": 1, "kb": 1, "cmd": "a-browser --user-data-dir=/tmp/claude-1000/%s/x/prof" % L.mangled(wt), "cwd": "/",
                     "key": None, "profile": None},
                 6: {"pid": 6, "ppid": 1, "kb": 1, "cmd": "node vite", "cwd": wt + "/web", "key": None, "profile": None}}
        L.attribute(procs, self.lists)
        self.assertEqual(procs[5]["owner"], "dev-shop#1")
        self.assertEqual(procs[6]["owner"], "dev-shop#1")

    def test_usage_by_task_and_space_browser(self):
        procs = {1: {"pid": 1, "ppid": 0, "kb": 2048, "owner": "dev-shop#1", "space_browser": None, "cmd": "", "cwd": ""},
                 2: {"pid": 2, "ppid": 0, "kb": 4096, "owner": None, "space_browser": "sp1", "cmd": "", "cwd": ""},
                 3: {"pid": 3, "ppid": 0, "kb": 1024, "owner": "dev-shop#9", "space_browser": None, "cmd": "", "cwd": ""}}
        u = L.usage(procs, self.lists, [], [])
        self.assertEqual([(r["key"], r["mb"], r["state"]) for r in u["tasks"]],
                         [("browser:sp1", 4, "browser"), ("dev-shop#1", 2, "done"), ("dev-shop#9", 1, "removed")])


class SpaceBrowsers(unittest.TestCase):
    """A space's browser still running without its .cdp file was never closed (vm-stravik: five, about 9 GB)."""

    def test_an_idle_space_browser_without_its_cdp_file_closes(self):
        root = tempfile.mkdtemp()
        os.makedirs(os.path.join(root, "spaces"))
        used = os.path.join(root, "spaces", "sp9.used")
        open(used, "w").close()
        os.utime(used, (time.time() - 3 * 86400,) * 2)
        prof = os.path.join(root, "spaces", "sp9")
        procs = {7: {"pid": 7, "ppid": 1, "kb": 1, "cmd": "agent-browser", "cwd": "/", "key": None, "profile": prof}}
        closed = []
        with mock.patch.object(browsers, "ROOT", root), mock.patch.object(browsers, "browser_path", lambda: "/bin/true"), \
                mock.patch.object(browsers, "idle_ms", lambda: 600000), \
                mock.patch.object(browsers, "_close_space", lambda bp, sp, why: closed.append(sp)), \
                mock.patch.object(L, "scan", lambda: {k: dict(v) for k, v in procs.items()}), \
                mock.patch.object(L, "tasks_here", lambda: {}), \
                mock.patch.object(L.WHERE, "path", lambda kind: root if kind == "browser" else "/nowhere"), \
                mock.patch.object(browsers.time, "sleep", lambda s: None), \
                mock.patch.object(L, "_stop", lambda procs, tops, why, force=False: closed.append(("stop", [t["pid"] for t in tops]))):
            report = {}
            browsers.browser_pass(report)
        self.assertEqual(closed, ["sp9", ("stop", [7])])
        self.assertEqual(report["browsers_closed"], ["sp9"])


if __name__ == "__main__":
    unittest.main()
