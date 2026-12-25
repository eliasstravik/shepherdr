"""Fixes for reported problems in shepherdr-task, in TaskFlow's throwaway repo and store; hc and gh are never run."""
import home_guard  # noqa: F401  (first: every test on a throwaway home, never the real one)
import os
import sys
import time
import unittest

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
        self.patch(self.commands, "merge_now", lambda s, t, accept=False: merged.append((t["pr"]["number"], t["base"])))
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


if __name__ == "__main__":
    unittest.main()
