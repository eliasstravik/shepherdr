"""Fixes for reported problems in shepherdr-task, in TaskFlow's throwaway repo and store; hc and gh are never run."""
import home_guard  # noqa: F401  (first: every test on a throwaway home, never the real one)
import os
import sys
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_shepherdr_task as T  # noqa: E402

sys.path.insert(0, T.BIN)


class Flow(unittest.TestCase):
    setUp, patch, git, commit, args = T.TaskFlow.setUp, T.TaskFlow.patch, T.TaskFlow.git, T.TaskFlow.commit, T.TaskFlow.args
    remote = T.ReadyMergeGit.remote

    def no_helpers(self):
        import shepherdr_task.github as github
        self.patch(github, "live_agents", lambda key: self.live)
        self.patch(github, "live_helpers", lambda key: [])
        self.patch(github, "after_accept", lambda s, t: None)
        return github


class NoAnswerIsNotStopped(Flow):
    """#1781, #1793, #1837: hc failing or too busy to answer is no proof that a task's agent stopped."""

    def silent(self):
        import shepherdr_task.agents as agents
        self.patch(agents, "hc_json", lambda *a: None)
        return agents.live_agents("f#1")

    def test_no_answer_is_told_apart_from_no_agents(self):
        import shepherdr_task.agents as agents
        self.assertTrue(agents.unknown(self.silent()))
        self.patch(agents, "hc_json", lambda *a: {"terminals": []})
        self.assertFalse(agents.unknown(agents.live_agents("f#1")))

    def test_no_second_agent_is_started(self):
        self.live = self.silent()
        self.patch(self.commands, "start_again", lambda *a, **k: self.fail("started another agent"))
        with self.assertRaisesRegex(self.commands.Fail, "still runs"):
            self.commands.cmd_resume(self.args(space=None, agent=None, argv=None, parent=None))
        with self.assertRaisesRegex(self.commands.Fail, "still runs"):
            self.commands.tell(self.store, self.task, "hi", self.args())

    def test_a_task_at_work_never_shows_stopped(self):
        import shepherdr_task.output as output
        self.patch(output, "subagents", lambda key: [])
        self.task.update(alive=True, started=1)
        self.assertEqual(output.view(self.store, self.task, self.silent())["status"], "working")

    def test_its_folder_stays(self):
        github = self.no_helpers()
        self.live = self.silent()
        self.patch(github, "remove_worktree", lambda s, t: self.fail("removed its folder"))
        github.finish(self.store, self.task, even_if_busy=True)
        self.assertEqual(self.task["state"], "done")


class MessageOnItsWay(Flow):
    def test_a_message_just_sent_keeps_the_folder(self):
        """#1713: marked as done in the moment a reply was on its way: the folder went under the working agent."""
        github = self.no_helpers()
        gone = []
        self.patch(github, "remove_worktree", lambda s, t: gone.append(1))
        self.task["told_at"] = int(time.time() * 1000)
        github.finish(self.store, self.task, even_if_busy=True)
        self.assertEqual(gone, [])
        self.task.update(state="ready", told_at=1)
        github.finish(self.store, self.task, even_if_busy=True)
        self.assertEqual(gone, [1])


class DraftsWait(Flow):
    """#1709: a draft pull request was taken out of draft and merged by itself once its checks passed."""

    def look(self, **view):
        self.asked = []
        self.patch(self.commands, "pr_view", lambda t: {"state": "OPEN", "mergeable": "MERGEABLE", "headRefOid": "a", "statusCheckRollup": [], **view})
        self.patch(self.commands, "note_checks", lambda *a: None)
        self.patch(self.commands, "gh", lambda *a, **k: (self.asked.append(a[:2]), (True, "", ""))[1])
        self.task.update(state="ready", auto_merge="checks", pr={"number": 9, "url": "u", "repo": "o/r"})

    def test_it_never_merges_by_itself(self):
        self.look(isDraft=True, mergeStateStatus="BLOCKED")
        self.assertEqual(self.commands.merge_now(self.store, self.task), self.commands.WAITS_DRAFT)
        self.assertEqual(self.asked, [])
        self.assertTrue(self.commands.merge_waits(self.commands.WAITS_DRAFT))
        self.assertNotIn("auto_merge", self.task)

    def test_what_github_says_wins_over_what_was_asked(self):
        self.assertFalse(self.commands.is_draft({"pr_draft": True}, {"isDraft": False}))
        self.assertTrue(self.commands.is_draft({"pr_draft": True}, {}))


class AcceptSaysWhatIsNotMerged(Flow):
    """#1696, #1711, #1765: Mark as done said done while the work sat on an unmerged branch."""

    def here(self):
        self.no_helpers()
        self.git(self.main, "switch", "-q", "-c", "feature")
        self.commit(self.main, "work", "a.txt")
        self.task.update(state="ready", mode="here", folder_branch="main", folder_start=self.git(self.main, "rev-parse", "main"))
        for k in ("worktree", "branch", "base"):
            self.task.pop(k)

    def test_a_folder_task_on_its_own_branch_is_refused(self):
        self.here()
        self.patch(self.commands, "github", lambda s: None)
        with self.assertRaisesRegex(self.commands.Fail, "on the branch feature"):
            self.commands.cmd_accept(self.args())
        self.assertEqual(self.task["state"], "ready")
        self.git(self.main, "branch", "-f", "main", "feature")  # merged by hand: done
        self.commands.cmd_accept(self.args())
        self.assertEqual(self.task["state"], "done")

    def test_its_open_pull_request_is_merged(self):
        self.here()
        tip, merged = self.git(self.main, "rev-parse", "HEAD"), []
        self.patch(self.commands, "github", lambda s: "o/r")
        self.patch(self.commands, "pr_for_branch", lambda t, repo: {"number": 7, "url": "u", "headRefOid": tip})
        self.patch(self.commands, "merge_now", lambda s, t, accept=False, **k: merged.append((t["pr"]["number"], t["base"])))
        self.commands.cmd_accept(self.args())
        self.assertEqual(merged, [(7, "main")])

    def test_a_branch_built_elsewhere_is_merged(self):
        self.no_helpers()
        self.patch(self.commands, "github", lambda s: None)
        tip = self.commit(self.task["worktree"], "work", "a.txt")
        self.git(self.main, "worktree", "remove", "--force", self.task.pop("worktree"))
        self.task["state"] = "ready"
        self.commands.cmd_accept(self.args())
        self.assertEqual((self.task["state"], self.git(self.main, "rev-parse", "main")), ("done", tip))

    def test_a_folder_task_that_stayed_on_its_branch_is_done(self):
        self.no_helpers()
        self.task.update(state="ready", mode="here", folder_branch="main")
        self.task.pop("worktree")
        self.commands.cmd_accept(self.args())
        self.assertEqual(self.task["state"], "done")


class PushKeepsNewerWork(Flow):
    def test_a_branch_rebased_elsewhere_is_never_pushed_over(self):
        """#1750: fetched since, so the lease passed and the rebased head was rewound."""
        import shepherdr_task.github as github
        remote, wt = self.remote(), self.task["worktree"]
        self.commit(wt, "mine", "a.txt")
        github.pr_push(self.store, self.task, None)
        other = os.path.join(self.root, "other")
        self.git(self.root, "clone", "-q", "-b", "task/1", remote, other)
        for k, v in (("user.name", "O"), ("user.email", "o@example.com")):
            self.git(other, "config", k, v)
        self.git(other, "commit", "-q", "--amend", "-m", "rebased")
        self.git(other, "push", "-q", "--force", "origin", "task/1")
        theirs = self.git(other, "rev-parse", "HEAD")
        self.git(wt, "fetch", "-q", "origin")
        with self.assertRaisesRegex(github.Fail, "newer commits on GitHub"):
            github.pr_push(self.store, self.task, None)
        self.assertEqual(self.git(remote, "rev-parse", "task/1"), theirs)

    def test_its_own_rebase_still_goes_through(self):
        import shepherdr_task.github as github
        remote, wt = self.remote(), self.task["worktree"]
        self.commit(wt, "mine", "a.txt")
        self.git(wt, "push", "-q", "-u", "origin", "task/1")
        self.git(wt, "commit", "-q", "--amend", "-m", "mine, better")
        github.pr_push(self.store, self.task, None)
        self.assertEqual(self.git(remote, "rev-parse", "task/1"), self.git(wt, "rev-parse", "HEAD"))


class RepoItPushesTo(Flow):
    def test_origin_never_upstream_and_a_changed_remote_counts_at_once(self):
        """#1846: gh prefers a remote named upstream, and its answer was kept for an hour."""
        import shepherdr_task.github as github
        self.patch(github.shutil, "which", lambda p, **k: "/bin/gh")
        self.patch(github, "gh", lambda *a, **k: (True, a[2] if not a[2].startswith("-") else "them/app", ""))
        self.git(self.main, "remote", "add", "upstream", "https://github.com/them/app.git")
        self.git(self.main, "remote", "add", "origin", "git@github.com:me/app.git")
        self.assertEqual(github.github(self.store), "me/app")
        self.git(self.main, "remote", "set-url", "origin", "https://github.com/me/app2")
        self.assertEqual(github.github(self.store), "me/app2")


class StrangersStayOnGitHub(unittest.TestCase):
    """#1707: anyone's comment on a pull request was handed to the task's agent."""

    def test_only_people_who_can_push_and_named_bots(self):
        from unittest import mock
        import shepherdr_task.ghnews as ghnews
        ghnews._WRITES.clear()
        rights = {"owner": "admin", "mate": "write", "reader": "read"}

        def gh(*a, **k):
            who = a[1].split("/")[-2]
            return (True, rights[who], "") if who in rights else (False, "", "HTTP 404")
        file = {"everywhere": {"tasks": {"trusted_bots": ["CodeRabbitAI"]}}}
        with mock.patch.object(ghnews, "gh", gh), mock.patch.object(ghnews, "read_settings", lambda: file):
            ok = [ghnews.trusted("o/r", u) for u in ({"login": "owner"}, {"login": "mate"}, {"login": "reader"}, {"login": "x"}, None,
                                                     {"login": "coderabbitai[bot]", "type": "Bot"}, {"login": "other[bot]", "type": "Bot"})]
        self.assertEqual(ok, [True, True, False, False, False, True, False])


class TheMergeQueue(Flow):
    """#1692, #1780, #1849: what GitHub's merge queue said was read wrong."""

    def setUp(self):
        super().setUp()
        self.requeued = []

    def look(self, q, **view):
        import shepherdr_task.tick as tick
        self.patch(tick, "queue_entry", lambda t: {"in": False, "auto": False, "state": "OPEN", **q})
        self.patch(tick, "dropped", lambda *a: self.requeued.append(a[1]) or False)
        self.task.update(state="ready", merge_queued=1, queued_head="a", pr={"number": 9, "url": "u", "repo": "o/r"})
        report = {"attention": []}
        tick.queue_pass(self.store, self.task, {"state": "OPEN", "mergeable": "MERGEABLE", "headRefOid": "a", **view}, report)
        return report

    def test_removed_because_it_merged_is_no_problem(self):
        self.assertEqual(self.look({"reason": "merged"}), {"attention": []})
        self.assertNotIn("attention", self.task)

    def test_a_drop_belongs_to_the_commit_that_was_queued(self):
        self.task.update(head="b", merge_asked=1)
        self.look({"reason": "merge_conflict"}, headRefOid="b")
        self.assertNotIn("queue_out", self.task)
        self.assertNotIn("attention", self.task)
        self.assertEqual(self.task["auto_merge"], "checks")
        self.look({"reason": "merge_conflict"})
        self.assertEqual(self.task["queue_out"]["head"], "a")

    def test_only_a_handed_in_commit_goes_back_by_itself(self):
        """A commit pushed after ready, one somebody took out, or a merge nobody asked for: the person's call."""
        import shepherdr_task.tick as tick
        self.patch(tick, "merge_policy", lambda s, t: "ask")
        for facts, why in (({"head": "a", "merge_asked": 1}, "merge_conflict"), ({"head": "b", "merge_asked": 1}, "manual"),
                           ({"head": "b"}, "merge_conflict"), ({"head": "a", "merge_asked": 1}, "FAILED_CHECKS")):
            for k in ("merge_asked", "auto_merge", "attention", "head"):
                self.task.pop(k, None)
            self.task.update(facts)
            self.look({"reason": why}, headRefOid="b")
            self.assertNotIn("auto_merge", self.task, (facts, why))
            self.assertIn("attention", self.task, (facts, why))
        self.assertEqual(self.requeued, [], "the queue's own second try is for the commit that was in it")

    def test_an_earlier_removal_is_not_this_one(self):
        import json
        import shepherdr_task.github as github
        node = {"reason": "FAILED_CHECKS", "createdAt": "2026-12-01T10:00:00Z"}
        self.patch(github, "gh", lambda *a, **k: (True, json.dumps({"data": {"repository": {"pullRequest": {
            "state": "OPEN", "timelineItems": {"nodes": [node]}}}}}), ""))
        at = github.gh_ms(node["createdAt"])
        task = {"pr": {"number": 1, "repo": "o/r"}, "merge_queued": at + 3600000}
        self.assertIsNone(github.queue_entry(task)["reason"])
        self.assertEqual(github.queue_entry({**task, "merge_queued": at - 1000})["reason"], "FAILED_CHECKS")


class ChecksThatDecide(Flow):
    LINK = "https://github.com/o/r/actions/runs/{}/job/1"

    def row(self, name, run, conclusion="", at="2026-12-01T10:00:00Z", status="COMPLETED"):
        return {"name": name, "workflowName": "CI", "detailsUrl": self.LINK.format(run), "conclusion": conclusion, "startedAt": at, "status": status}

    def test_a_job_cancelled_in_a_replaced_run_says_nothing(self):
        """#1845: the newer run hadn't got to that job yet, so its cancelled one counted as failing."""
        import shepherdr_task.github as github
        late = "2026-12-01T10:05:00Z"
        rows = [self.row("build", 1, "CANCELLED"), self.row("deploy", 1, "CANCELLED"), self.row("build", 2, "", late, "IN_PROGRESS")]
        left = github.latest_checks(rows)
        self.assertEqual([(c["name"], c["status"]) for c in left], [("build", "IN_PROGRESS")])
        self.assertTrue(github.pr_pending({"statusCheckRollup": left}))
        # cancelled in the newest run: it is still said
        self.assertEqual(len(github.latest_checks([self.row("build", 3, "CANCELLED", late)])), 1)

    def failing(self, required):
        import shepherdr_task.github as github
        self.no_helpers()
        self.merged = []
        self.view = {"state": "OPEN", "mergeable": "MERGEABLE", "headRefOid": "a", "statusCheckRollup": [{"name": "lint", "conclusion": "FAILURE"}]}
        self.patch(self.commands, "pr_view", lambda t: dict(self.view))
        self.patch(github, "required_checks", lambda t: required)
        self.patch(self.commands, "merge_method", lambda repo: "--squash")
        for name in ("note_checks", "checks_since", "expected_checks"):
            self.patch(self.commands, name, lambda *a: None)
        self.patch(self.commands, "checks_missing", lambda *a: None)
        self.patch(self.commands, "merge_policy", lambda s, t: "ask")
        self.patch(self.commands, "gh", lambda *a, **k: (self.merged.append(a[:2]), (True, "", ""))[1])
        self.task.update(state="ready", pr={"number": 9, "url": "u", "repo": "o/r"})

    def test_a_failed_check_nobody_requires_asks_the_person(self):
        """#1824: refused for good, though GitHub would merge it."""
        self.failing(set())
        with self.assertRaises(SystemExit):
            self.commands.cmd_accept(self.args())
        self.assertEqual((self.task["state"], self.merged), ("ready", []))
        self.assertNotIn("merge_failed", self.task)
        self.commands.cmd_accept(self.args(anyway=self.commands.anyway_question("a", ["lint"])))
        self.assertEqual(self.merged, [("pr", "merge")])

    def test_the_yes_is_for_what_the_person_saw(self):
        """A new commit, or another failed check, since the question was shown: asked again."""
        ask = self.commands.anyway_question
        self.assertNotEqual(ask("a" * 39 + "1", ["lint"]), ask("a" * 39 + "2", ["lint"]))
        self.assertNotEqual(ask("a", ["lint, types"]), ask("a", ["lint", "types"]))
        self.failing(set())
        yes = self.commands.anyway_question("a", ["lint"])
        for commit, checks in (("b", ["lint"]), ("a", ["lint", "types"])):
            self.view.update(headRefOid=commit, statusCheckRollup=[{"name": n, "conclusion": "FAILURE"} for n in checks])
            with self.assertRaises(SystemExit):
                self.commands.cmd_accept(self.args(anyway=yes))
            self.assertEqual((self.merged, self.task["state"]), ([], "ready"))

    def test_a_required_one_still_stops_it(self):
        self.failing({"lint"})
        self.patch(self.commands, "merge_failed", lambda *a: "t9")
        with self.assertRaises(SystemExit):
            self.commands.cmd_accept(self.args(anyway=self.commands.anyway_question("a", ["lint"])))
        self.assertEqual(self.merged, [])


class HeldMessages(Flow):
    """#1697, #1757, #1826: a message that waited arrived after what it asked for was done."""

    def setUp(self):
        super().setUp()
        import shepherdr_task.news as news
        self.news = news
        self.patch(news, "STORE", self.root)
        self.patch(news, "HELD", os.path.join(self.root, ".held.json"))
        self.store.path = os.path.join(self.root, "list.json")
        self.save()

    def save(self):
        import json
        with open(self.store.path, "w") as f:
            json.dump({"folder": self.main, "tasks": self.store.data["tasks"]}, f)

    def test_a_round_recorded_meanwhile(self):
        x = {"about": self.news.asks(self.store, self.task, "review", rounds=2)}
        self.task["reviews"] = [{"result": "report"}]
        self.save()
        self.assertFalse(self.news.outdated(x))
        self.task["reviews"].append({"result": "report"})
        self.save()
        self.assertTrue(self.news.outdated(x))

    def test_a_conflict_solved_meanwhile_is_never_sent(self):
        sent = []
        self.task["merge_failed"] = "It conflicts"
        self.save()
        self.patch(self.news, "hc_json", lambda *a: {"state": "live", "address": "t9", "status": {"state": "idle"}})
        self.patch(self.news, "front", lambda k: "agent" if k else "gone")
        self.patch(self.news, "typing", lambda *a, **k: None)
        self.patch(self.news, "plain_send", lambda a, text: sent.append(text) or True)
        for fixed in (True, False):
            self.news.hold("t9", "fix it", about=self.news.asks(self.store, self.task, "fix"))
            if fixed:
                self.task.pop("merge_failed")
            else:
                self.task["merge_failed"] = "It conflicts again"
            self.save()
            self.news.held_pass({})
            self.assertEqual(sent, [] if fixed else ["fix it"])

    def test_a_dialog_is_no_one_typing(self):
        """#1647"""
        ask = "Which one?\n❯ 1. The first\n  2. The second\nEnter to select"
        self.assertTrue(self.news.dialog_open(ask))
        self.assertFalse(self.news.dialog_open("────────────\n❯ 1. buy milk\n────────────"))
        self.patch(self.news, "screen_raw", lambda *a: ask)
        self.assertEqual(self.news.typing("t1", {"state": "live"}), "question")


class ConflictToldOnce(Flow):
    def test_handed_in_again_as_it_was_is_the_persons(self):
        """#1843: the same notice woke the agent at every new commit on the base."""
        import shepherdr_task.tick as tick
        told = []
        self.no_helpers()
        for name in ("seen_pr", "note_checks", "refuse_queue", "back_in_queue", "checks_since", "expected_checks", "checks_missing", "pr_news"):
            self.patch(tick, name, lambda *a, **k: None)
        self.patch(tick, "pr_view", lambda t: {"state": "OPEN", "mergeable": "CONFLICTING", "headRefOid": "a", "statusCheckRollup": []})
        self.patch(tick, "collision", lambda *a, **k: {"base": "main", "ref": "origin/main", "files": ["a.txt"], "commits": [], "by": []})
        self.patch(tick, "resting", lambda s, t: {"address": "t9"})
        self.patch(tick, "merge_failed", lambda *a: told.append(1))
        self.task.update(state="ready", pr={"number": 9, "url": "u", "repo": "o/r"})
        for _ in range(3):
            self.task["pr"]["checked"] = 0
            tick.facts(self.store, self.task, {"attention": [], "done": []})
        self.assertEqual(told, [1])
        self.assertTrue(self.task["attention"].startswith("It conflicts"))


class MergedAndSettled(Flow):
    """#1738, #1742: a merged task kept asking, or came back with no agent."""

    def test_its_later_commits_were_carried_over(self):
        import shepherdr_task.tick as tick
        self.patch(tick, "live_agents", lambda key: [])
        self.commit(self.task["worktree"], "extra", "a.txt")
        self.task.update(state="ready", attention="Pull request #4 for task/1 is already merged, and task/1 has commits since.")
        self.assertFalse(tick.settled(self.store, self.task))
        self.git(self.main, "commit", "-q", "--allow-empty", "-m", "other")
        self.git(self.main, "cherry-pick", "task/1")
        self.assertTrue(tick.settled(self.store, self.task))

    def test_its_branch_is_gone(self):
        import shepherdr_task.tick as tick
        self.patch(tick, "live_agents", lambda key: [])
        self.commit(self.task["worktree"], "extra", "a.txt")
        self.task.update(state="ready", attention="Pull request #4 for task/1 is already merged, and task/1 has commits since.")
        self.git(self.main, "worktree", "remove", "--force", self.task["worktree"])
        self.git(self.main, "branch", "-D", "task/1")
        self.assertTrue(tick.settled(self.store, self.task))

    def test_reopened_and_its_agent_gone(self):
        import shepherdr_task.tick as tick
        live = []
        self.patch(tick, "live_agents", lambda key: live)
        self.task.update(was_merged=True, reopened_at=int(time.time() * 1000))
        self.assertFalse(tick.settled(self.store, self.task))
        self.task["reopened_at"] = 1
        self.assertTrue(tick.settled(self.store, self.task))
        live.append({"address": "t9", "status": {"state": "idle"}})
        self.assertFalse(tick.settled(self.store, self.task))


class ReviewStillHolds(Flow):
    def branch(self, theirs, mine, solved):
        """A reviewed commit, the base merged into it with a conflict in gen.txt, solved as given."""
        wt = self.task["worktree"]
        self.write(wt, "gen.txt", mine)
        self.write(wt, "work.txt", "work\n")
        self.git(wt, "add", "-A")
        reviewed = self.commit(wt, "work")
        self.write(self.main, "gen.txt", theirs)
        self.git(self.main, "add", "-A")
        self.commit(self.main, "base moved")
        import subprocess
        subprocess.run(["git", "-C", wt, "merge", "main"], capture_output=True)
        self.write(wt, "gen.txt", solved)
        self.git(wt, "add", "-A")
        self.git(wt, "commit", "-q", "-m", "merge")
        return wt, reviewed, self.git(wt, "rev-parse", "HEAD")

    def write(self, cwd, name, text):
        with open(os.path.join(cwd, name), "w") as f:
            f.write(text)

    def test_a_conflict_solved_with_the_bases_file(self):
        """#1732"""
        wt, was, head = self.branch("theirs\n", "mine\n", "theirs\n")
        self.assertTrue(self.commands.base_merges_only(self.store, self.task, wt, {was}, head))

    def test_one_solved_another_way_is_reviewed(self):
        wt, was, head = self.branch("theirs\n", "mine\n", "both\n")
        self.assertFalse(self.commands.base_merges_only(self.store, self.task, wt, {was}, head))

    def test_one_committed_with_its_marks_is_reviewed(self):
        """Committed exactly as git left it, conflict marks and all."""
        wt, was, head = self.branch("theirs\n", "mine\n", "both\n")
        first, other = self.git(wt, "rev-parse", f"{head}^1"), self.git(wt, "rev-parse", f"{head}^2")
        tree = self.commands.git(wt, "merge-tree", "--write-tree", "--name-only", "--no-messages", first, other)[1].splitlines()[0]
        marked = self.git(wt, "commit-tree", tree, "-p", first, "-p", other, "-m", "merge")
        self.assertFalse(self.commands.base_merges_only(self.store, self.task, wt, {was}, marked))

    def test_a_fix_of_its_own_is_never_a_base_merge(self):
        """#1821: a line moved within a file adds and takes away the same lines as before."""
        wt = self.task["worktree"]
        self.write(wt, "a.txt", "one\ntwo\n")
        self.git(wt, "add", "-A")
        was = self.commit(wt, "work")
        self.git(wt, "mv", "a.txt", "b.txt")
        self.git(wt, "mv", "b.txt", "a.txt")
        self.git(wt, "commit", "-q", "--allow-empty", "-m", "a fix")
        head = self.git(wt, "rev-parse", "HEAD")
        self.assertFalse(self.commands.carried_over(self.store, self.task, wt, {was}, head))


class AnotherBase(Flow):
    def test_a_release_branch_is_not_rebased(self):
        """#1827: told to rebase commits that were there to be released as they are."""
        import shepherdr_task.stack as stack
        self.remote()
        self.git(self.main, "push", "-q", "origin", "main")
        wt = self.task["worktree"]
        self.git(self.main, "branch", "dev", "main")
        tip = self.commit(wt, "from dev", "a.txt")
        self.git(self.main, "branch", "-f", "dev", tip)
        self.task.update(base="dev", start=tip)
        res = stack.move(self.store, self.task, "main")
        self.assertTrue(res["holds"])
        self.assertNotIn("command", res)
        self.assertEqual((self.task["base"], self.git(wt, "rev-parse", "HEAD")), ("main", tip))

    def test_the_folders_own_branch_counts_as_stacked(self):
        """#1764"""
        import shepherdr_task.stack as stack
        self.task["base"] = "feature"
        self.assertFalse(stack.stacked(self.task))
        self.assertTrue(stack.stacked(self.task, self.store))
        self.task["base"] = "main"
        self.assertFalse(stack.stacked(self.task, self.store))


class CodexJobs(Flow):
    """#1721, #1743, #1844: ended commands counted as running."""

    def test_only_what_still_runs(self):
        import shepherdr_task.agents as agents
        procs = ["/bin/zsh -lc npm run dev -- --port 3000", "node server.js"]
        self.assertTrue(agents.still_runs("npm run dev -- --port 3000", procs))
        self.assertTrue(agents.still_runs("node server.js\n", procs))
        self.assertFalse(agents.still_runs("cat notes.md", procs))
        self.assertTrue(agents.still_runs(None, procs))
        self.assertFalse(agents.still_runs("cat notes.md", []))

    def test_a_job_of_the_agent_before_it(self):
        import shepherdr_task.agents as agents
        self.patch(agents, "agent_log", lambda t, a=None: "log")
        self.patch(agents, "background_jobs", lambda log: ({"b1": 100, "b2": 300}, 0))
        self.task["agents"] = [{"address": "t0", "at": 50}, {"address": "t9", "at": 200}]
        self.assertEqual(agents.own_jobs(self.task, {"address": "t9"})[0], {"b2": 300})


class TimeLimits(unittest.TestCase):
    def test_a_command_that_never_answers_is_a_failed_one(self):
        """#1617, #1662, #1728: one held the task list for hours."""
        import shepherdr_task.base as base
        t0 = time.time()
        r = base.run(["sleep", "20"], timeout=1)
        self.assertLess(time.time() - t0, 5)
        self.assertEqual(r.returncode, 124)
        self.assertIn("no answer", r.stderr)


class SmallOnes(Flow):
    def test_after_given_twice_keeps_both(self):
        """#1744"""
        import shepherdr_task.queues as queues
        self.assertEqual(queues.parse_after(self.store, ["1", "1"])[0], queues.parse_after(self.store, "1,1")[0])

    def test_the_merge_steps_leave_the_folder_last(self):
        """#1794"""
        words = self.commands.local_merge_msg(self.store, self.task)
        self.assertLess(words.index("shepherdr-task done"), words.index("worktree remove"))

    def test_archiving_ends_a_resting_agent(self):
        """#1777"""
        ran = []
        self.live = [{"address": "t9", "state": "live", "status": {"state": "idle"}}]
        self.patch(self.commands, "workers", lambda s, t: self.live)
        self.patch(self.commands, "run", lambda a, **k: ran.append(a))
        self.patch(self.commands, "stop_note", lambda *a, **k: None)
        self.commands.cmd_archive(self.args())
        self.assertEqual(ran, [["hc", "kill", "t9"]])
        self.assertTrue(self.task["archived"])

    def test_another_account_is_named(self):
        """#1787"""
        from shepherdr_task.provider import provider_error
        got = provider_error("This session belongs to another account, so nothing was sent.", "invalid_request", 400)
        self.assertIn("another account", got["reason"])

    def test_a_notice_never_ends_a_busy_turn(self):
        """#1648"""
        from shepherdr_task.assistant_settings import NOTICE_END
        self.assertIn("carry on", NOTICE_END)


class Schedules(Flow):
    def test_a_window_over_midnight(self):
        """#1656"""
        import datetime
        import shepherdr_task.automations as autos
        rule = autos.parse_every("every 2 hours from 20:00 to 07:00")
        at = lambda *a: int(datetime.datetime(2026, 12, *a).timestamp() * 1000)
        day = datetime.datetime.fromtimestamp
        hours = []
        t = at(1, 12)
        for _ in range(7):
            t = autos.next_run(rule, t)
            hours.append((day(t / 1000).day, day(t / 1000).hour))
        self.assertEqual(hours, [(1, 20), (1, 22), (2, 0), (2, 2), (2, 4), (2, 6), (2, 20)])

    def test_resume_starts_one_whose_space_went(self):
        """#1636"""
        import shepherdr_task.automations as autos
        a = {"id": 1, "title": "Daily", "space": "old", "space_paused": True, "paused": False, "every": None, "on": ["merged"]}
        self.store.data["automations"] = [a]
        self.patch(autos, "open_store", lambda args: self.store)
        self.patch(autos, "core_spaces", lambda: [{"id": "new", "folder": self.main}])
        self.patch(autos, "auto_view", lambda s, a: dict(a))
        self.patch(autos, "ensure_scheduler", lambda **k: None)
        self.patch(autos, "say", lambda *a: None)
        import argparse
        autos.cmd_auto(argparse.Namespace(auto="resume", id="1", all=False, space=None, json=True, folder=None))
        self.assertEqual((a.get("space_paused"), a["space"]), (None, "new"))

    def test_runs_cut_off_end_when_the_next_one_starts(self):
        """#1809: 72 of them, each with an agent, held 8.5 GB."""
        import shepherdr_task.automations as autos
        import shepherdr_task.github as github
        killed, done = [], []
        self.patch(autos, "live_agents", lambda key: [{"address": "t9", "status": {"state": "idle"}}])
        self.patch(autos, "run", lambda a, **k: killed.append(a[-1]))
        self.patch(github, "finish", lambda s, t, **k: done.append(t["id"]))
        self.task.update(automation=5, stopped_by="error")
        autos.end_cut_off(self.store, {"id": 5})
        self.assertEqual((killed, done), (["t9"], [1]))
        self.commit(self.task["worktree"], "work", "a.txt")  # it left work: only its agent ends
        self.task.update(stopped_by="error")
        autos.end_cut_off(self.store, {"id": 5})
        self.assertEqual((killed, done), (["t9", "t9"], [1]))



class ADeletedFolder(Flow):
    """#1683: tasks of a folder deleted since stayed in Up next: every command said No such folder."""

    def test_done_archive_and_rm_still_work(self):
        import json
        import shepherdr_task.store as store
        root = os.path.join(self.root, "lists")
        os.makedirs(root)
        self.patch(store, "STORE", root)
        gone = os.path.realpath(os.path.join(self.root, "gone"))
        path = store.store_path(gone)[1]
        with open(path, "w") as f:
            json.dump({"folder": gone, "prefix": "GON", "tasks": [{"id": 1, "title": "Old", "state": "todo"}]}, f)
        args = self.args(folder=gone)
        with self.assertRaisesRegex(store.Fail, "No such folder"):
            store.open_store(args)
        with store.open_store(args, gone=True) as s:
            self.assertEqual(s.find("1")["title"], "Old")
            s.find("1")["state"] = "done"
            s.dirty = True
        self.assertEqual(json.load(open(path))["tasks"][0]["state"], "done")
        # a folder no list knows is still refused
        with self.assertRaisesRegex(store.Fail, "No such folder"):
            store.open_store(self.args(folder=gone + "2"), gone=True)


class AnAgentThatNeverStarted(unittest.TestCase):
    """#1663: oh-my-zsh asked to update, so the agent never started, and the task read Working."""

    def test_the_shell_in_front_of_its_own_command(self):
        from unittest import mock
        import shepherdr_task.agents as agents
        import shepherdr_task.tick as tick
        k = {"address": "t1", "state": "live", "labels": {}, "status": {"state": "unknown"},
             "foreground": {"name": "zsh", "argv": ["zsh", "-lic", '"$@"; exec "$0" -i', "zsh", "claude"]}}
        self.assertTrue(agents.never_started(k))
        self.assertFalse(agents.never_started({**k, "foreground": {"name": "claude"}}))
        self.assertFalse(agents.never_started({**k, "foreground": {"name": "fish", "argv": ["fish", "-ic", "claude; exec fish -i"]}}))
        self.assertFalse(agents.never_started({**k, "foreground": {"name": "zsh", "argv": ["zsh", "-i"]}}))
        for young, want in ((True, None), (False, ("error", agents.NOT_STARTED))):
            with mock.patch.object(tick, "starting", lambda t: young), mock.patch.object(tick, "held_ask", lambda a: True):
                self.assertEqual(tick.stopped_now(None, {}, [k]), want)


class StartingLetsTheListGo(unittest.TestCase):
    """#1836, #1831: a start held the whole list while it fetched and checked out a worktree: every other command waited."""
    run_cmd, add, task = T.Scheduled.run_cmd, T.Scheduled.add, T.Scheduled.task

    def setUp(self):
        import shepherdr_task.commands as commands
        real = commands.begin
        T.Scheduled.setUp(self)
        import shepherdr_task.launch as launch
        self.launch, self.launched = launch, []

        def launch_it(s, t, argv, *a, **k):
            self.launched.append(s.ref(t))
            t.setdefault("agents", []).append({"address": "t9", "agent": "claude", "at": int(time.time() * 1000)})
            return t["agents"][-1]
        for mod, name, new in ((commands, "begin", real), (commands, "launch", launch_it), (commands, "brief", lambda *a, **k: ""),
                               (launch, "WORKTREES", os.path.join(self.tmp, "worktrees")), (commands, "worktrees_on", lambda *a: True), (commands, "parent_for", lambda *a: None)):
            p = mock.patch.object(mod, name, new)
            p.start()
            self.addCleanup(p.stop)

    def during_checkout(self, do):
        """Runs `do` while the start's `git worktree add` runs."""
        git = self.launch.git

        def slow(cwd, *args, **k):
            if args[:2] == ("worktree", "add"):
                do()
            return git(cwd, *args, **k)
        p = mock.patch.object(self.launch, "git", slow)
        p.start()
        self.addCleanup(p.stop)

    def other(self, change):
        with self.store_mod.Store(self.store_mod.locate(self.folder)) as s:
            change(s)
            s.dirty = True

    def start(self):
        self.add("First")
        self.run_cmd(self.commands.cmd_start, id="1", worktree=True)

    def test_another_command_goes_in_meanwhile_and_no_second_agent_starts(self):
        seen = []

        def meanwhile():
            self.other(lambda s: s.data.update(marked=True))
            try:
                self.run_cmd(self.commands.cmd_start, id="1")
            except self.Fail as e:
                seen.append(str(e))
        self.during_checkout(meanwhile)
        self.start()
        self.assertIn("already running", seen[0])
        t = self.task(1)
        self.assertEqual((self.launched, t["state"], "starting" in t, os.path.isdir(t["worktree"])), (["APP-1"], "running", False, True))
        with self.store_mod.Store(self.store_mod.locate(self.folder)) as s:
            self.assertTrue(s.data["marked"])

    def test_a_task_removed_meanwhile_gets_no_agent(self):
        self.during_checkout(lambda: self.other(lambda s: s.data["tasks"].clear()))
        with self.assertRaisesRegex(self.Fail, "changed while"):
            self.start()
        self.assertEqual(self.launched, [])


if __name__ == "__main__":
    unittest.main()
