import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VIEW_WORDS, CHECK_WORDS, PR_STATES, against, dirEntries, markOf, noChanges, againstLine, filesCount } from "./worktree.js";

// A task's Files, Changes and Pull request, in these words.
const PR_WORDS = ["askingGitHub", "noPr", "noBranch", "openOnGitHub", "copyLink", "copied", "checks", "noChecks"];

describe("the task views' words", () => {
  test("every word of Pull request is there", () => {
    const said = Object.entries({ ...Object.fromEntries(PR_WORDS.map((k) => [k, VIEW_WORDS[k]])), ...CHECK_WORDS, ...PR_STATES });
    for (const [k, w] of said) expect([k, typeof w === "string" && w.length > 0]).toEqual([k, true]);
  });
  test("the templated lines", () => {
    expect(noChanges("main")).toBe("No changes against main");
    expect(noChanges(null)).toBe("No uncommitted changes");
    expect(againstLine("main")).toBe("Against main");
    expect(againstLine(null)).toBe("Uncommitted");
    expect(filesCount(1)).toBe("1 file");
    expect(filesCount(1200)).toBe("1,200 files");
  });
});

describe("Files lists a folder", () => {
  test("folders first, then by name", () => {
    expect(dirEntries("f\0b.txt\0d\0src\0f\0a.txt\0")).toEqual([{ name: "src", dir: true }, { name: "a.txt", dir: false }, { name: "b.txt", dir: false }]);
  });
  test("a change's letter", () => {
    expect(["??", "A ", "UU", " D", " M"].map(markOf)).toEqual(["A", "A", "U", "D", "M"]);
  });
});

// SHEP-580: the folder's own main far behind origin's (tasks merge on GitHub), with a commit of its own: a task
// started from origin's tip shows only its own work, never every merge since as "changes".
describe("what a task changed, against its base", () => {
  test("the newer of the local base and origin's", async () => {
    const root = mkdtempSync(join(tmpdir(), "against-"));
    try {
      const run = (cwd, ...args) => {
        const r = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args]);
        if (r.exitCode !== 0) throw new Error(r.stderr.toString());
        return r.stdout.toString().trim();
      };
      const origin = join(root, "origin.git"), main = join(root, "repo"), other = join(root, "other"), wt = join(root, "wt");
      run(root, "init", "-q", "--bare", "-b", "main", origin);
      run(root, "clone", "-q", origin, main);
      run(main, "commit", "-q", "--allow-empty", "-m", "first");
      run(main, "push", "-q", "origin", "main");
      run(root, "clone", "-q", origin, other);
      for (const i of [1, 2, 3]) run(other, "commit", "-q", "--allow-empty", "-m", `merged ${i}`);
      run(other, "push", "-q", "origin", "main");
      const tip = run(other, "rev-parse", "HEAD");
      run(main, "commit", "-q", "--allow-empty", "-m", "a local note, never pushed");
      run(main, "fetch", "-q", "origin");
      run(main, "worktree", "add", "-q", "-b", "task/x", wt, "origin/main");
      run(wt, "commit", "-q", "--allow-empty", "-m", "its own work");
      const git = async (args) => { try { return { code: 0, stdout: run(wt, ...args) }; } catch { return { code: 1, stdout: "" }; } };
      expect(await against(git, { base: "main", start: tip })).toEqual({ rev: tip, label: "main" });
      // no origin copy of the base (a stacked task's unpushed base): the local one, as before
      const local = run(main, "rev-parse", "main");
      run(main, "branch", "stack", local);
      expect((await against(git, { base: "stack", start: null })).rev).toBe(run(wt, "merge-base", "HEAD", "stack"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
