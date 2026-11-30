"""The installer's hold (~/.herdr/sync-hold) stops every way a helper reaches another machine: the
scheduler's sync, `shepherdr-task machines sync`, shepherdr-task's and shepherdr-artifact's self-copy when they
run a command there, and `shepherdr-secret install --on`. Every hc call is swapped for a recorder, so
nothing reaches a machine and nothing runs with another HOME."""
import home_guard  # noqa: F401  (first: every test on a throwaway home, never the real one)
import importlib.machinery
import json
import importlib.util
import os
import shutil
import sys
import tempfile
import types
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(ROOT, "mods", "tasks", "bin"))
from shepherdr_task import base, cli, machines  # noqa: E402


def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


artifact = load("shepherdr_artifact_under_test", os.path.join(ROOT, "mods", "artifacts", "bin", "shepherdr-artifact"))
secret = load("shepherdr_secret_under_test", os.path.join(ROOT, "bin", "shepherdr-secret"))


class Calls:
    """Stands in for subprocess.run / run: records each call, answers with `code`."""
    def __init__(self, code=0):
        self.calls, self.code = [], code

    def __call__(self, args, *a, **k):
        self.calls.append(list(args))
        # shepherdr-task's look for its source there (cli.remote_run): the other machine holds none
        if list(args[-3:-1]) == ["sh", "-c"] and "mods/tasks/bin/shepherdr_task" in args[-1]:
            return types.SimpleNamespace(returncode=1, stdout="", stderr="")
        return types.SimpleNamespace(returncode=self.code, stdout="", stderr="")

    def writes(self):
        return [c for c in self.calls if c[:3] == ["hc", "file", "write"]]


class Hold(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="shepherdr-hold-")
        self.hold = os.path.join(self.dir, "sync-hold")
        self.store = os.path.join(self.dir, "tasks")
        self.patches = [mock.patch.object(base, "SYNC_HOLDS", (self.hold,)), mock.patch.object(artifact, "SYNC_HOLDS", (self.hold,)),
                        mock.patch.object(secret, "SYNC_HOLDS", (self.hold,)), mock.patch.object(cli, "STORE", self.store),
                        mock.patch.object(artifact, "STORE", self.store)]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        shutil.rmtree(self.dir, ignore_errors=True)

    def held(self, on=True):
        if on:
            with open(self.hold, "w") as f:
                f.write("held by shepherdr 3.0.0 install at now: run `shepherdr doctor`\n")
        elif os.path.exists(self.hold):
            os.remove(self.hold)

    def test_shepherdr_task_self_copy(self):
        for on in (True, False):
            self.held(on)
            shutil.rmtree(self.store, ignore_errors=True)
            calls = Calls()
            with mock.patch.object(cli.subprocess, "run", calls), mock.patch.object(cli, "run", calls), \
                    mock.patch.object(cli, "guard", lambda a: None), mock.patch.object(cli, "bundle", lambda: b"new shepherdr-task"), \
                    mock.patch.object(cli.shutil, "which", lambda n: os.path.join(ROOT, "bin", "shepherdr-secret")), mock.patch("sys.stdout"), mock.patch("sys.stderr"):
                cli.remote("m1", ["list"])
            secrets = [c for c in calls.calls if c[1:3] == ["install", "--on"]]
            if on:
                self.assertEqual(calls.writes(), [], "held: shepherdr-task copied itself anyway")
                self.assertEqual(secrets, [], "held: shepherdr-secret went along anyway")
                self.assertTrue(any("exec" in c for c in calls.calls), "held: the copy already there still runs")
            else:
                self.assertEqual(len(calls.writes()), 1)
                self.assertEqual(len(secrets), 1)

    def test_a_hold_whose_install_finished_goes(self):
        """#1419: an install that got to its end whole left its hold (older installers wanted `shepherdr doctor`):
        shepherdr-task takes it away; one whose install isn't done, or isn't whole, stays."""
        share = os.path.join(self.dir, "share")
        os.makedirs(share)

        def record(**rec):
            with open(os.path.join(share, "installed.json"), "w") as f:
                json.dump(rec, f)

        line = "held by shepherdr 3.2.18 install at 20261125-101500: run `shepherdr doctor`"
        with mock.patch.object(base, "SHARE", share):
            for rec, held in (({}, True), ({"at": "20261124-090000"}, True), ({"at": "20261125-101500", "whole": False}, True),
                              ({"at": "20261125-101500"}, False), ({"at": "20261125-101500", "whole": True}, False)):
                with open(self.hold, "w") as f:
                    f.write(line + "\n")
                record(**rec)
                self.assertEqual(base.sync_held(), line if held else None, rec)
                self.assertEqual(os.path.exists(self.hold), held, rec)
            os.remove(os.path.join(share, "installed.json"))
            self.held()
            self.assertTrue(base.sync_held(), "no record: still held")

    def test_shepherdr_task_missing_there_while_held(self):
        self.held()
        calls = Calls(code=127)
        with mock.patch.object(cli.subprocess, "run", calls), mock.patch.object(cli, "run", calls), \
                mock.patch.object(cli, "guard", lambda a: None), mock.patch.object(cli, "bundle", lambda: b"x"), \
                mock.patch.object(cli.shutil, "which", lambda n: None):
            with self.assertRaisesRegex(base.Fail, "wait"):
                cli.remote("m1", ["list"])
        self.assertEqual(calls.writes(), [])

    def test_shepherdr_artifact_self_copy(self):
        for on in (True, False):
            self.held(on)
            shutil.rmtree(self.store, ignore_errors=True)
            calls = Calls()
            with mock.patch.object(artifact.subprocess, "run", calls), mock.patch.object(artifact, "run", calls), \
                    mock.patch("sys.stdout"), mock.patch("sys.stderr"):
                artifact.remote("m1", ["list"])
            self.assertEqual(len(calls.writes()), 0 if on else 1)
        self.held()
        calls = Calls(code=127)
        shutil.rmtree(self.store, ignore_errors=True)
        with mock.patch.object(artifact.subprocess, "run", calls), mock.patch.object(artifact, "run", calls):
            with self.assertRaisesRegex(artifact.Fail, "wait"):
                artifact.remote("m1", ["list"])
        self.assertEqual(calls.writes(), [])

    def test_shepherdr_secret_install_on(self):
        self.held()
        calls = Calls()
        with mock.patch.object(secret.subprocess, "run", calls):
            with self.assertRaisesRegex(secret.Fail, "wait"):
                secret.cmd_install("m1")
        self.assertEqual(calls.calls, [])

    def test_machines_sync_and_scheduler(self):
        links = [{"name": "m1", "state": "connected"}]
        man = {"version": "v2", "files": [], "links": [], "touch": []}
        for on in (True, False):
            self.held(on)
            synced, spawned, state = [], [], {"seen": "v2", "seen_at": 0, "machines": {}}
            with mock.patch.object(machines, "connected_machines", lambda: links), mock.patch.object(machines, "manifest", lambda: man), \
                    mock.patch.object(machines, "sync_machine", lambda n, m, op, force, link=None: synced.append(n) or {"machine": n, "state": "current", "details": [], "version": "v2"}), \
                    mock.patch.object(machines, "_save_state", lambda fn: fn(state)), \
                    mock.patch.object(machines, "_spawn", lambda argv, log: spawned.append(argv)), \
                    mock.patch.object(machines, "_busy", lambda n: False), mock.patch.object(machines, "_reach_cache", lambda: {"at": machines.now()}):
                machines.machines_pass({})
                rows = machines.sync(op="install")["machines"]
                check = machines.sync(op="check")["machines"]
            if on:
                self.assertEqual(rows[0]["state"], "held")
                self.assertEqual(synced, ["m1"], "held: only the read-only check reached the machine")
                self.assertEqual(spawned, [], "held: the scheduler started a sync")
            else:
                self.assertEqual(rows[0]["state"], "current")
                self.assertEqual(synced, ["m1", "m1"])
                self.assertEqual(spawned, [["machines", "sync", "--auto", "m1"]])
            self.assertEqual(check[0]["state"], "current")


if __name__ == "__main__":
    unittest.main()
