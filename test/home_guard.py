"""Every test runs on a throwaway home, never the person's (SHEP-147). Each test file imports this first.

On import: HOME is a throwaway folder for the whole run (so `~` in a test, a program it runs, or the shepherdr-task it
starts lands there), and the agent's own terminal and chat (HC_TERMINAL_*, SHEPHERDR_BROWSER_TASK and the rest) are
dropped, so nothing reaches the real herdr-core, the real chat's question hook (~/.local/share/shepherdr-tools/ask/ask-hook.sh)
or its cards. shepherdr-task itself refuses hc and herdr-app on a changed HOME (base.not_real).

Then a Python audit hook fails a test at once, with what it touched, when it opens a file in the real home's Herdr
folders, or starts a program with the real HOME (or none, which falls back to it)."""
import os
import pwd
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _real_home():
    try:
        return pwd.getpwuid(os.getuid()).pw_dir
    except KeyError:
        return os.path.expanduser("~")


REAL = os.path.realpath(_real_home())
# The person's Herdr and Shepherdr state: data, settings, the synced question hook, chat cards, agents' own configs.
REAL_DIRS = [os.path.join(REAL, p) for p in (
    ".herdr", ".config/herdr-app", ".config/herdr-core", ".config/shepherdr", ".local/share/herdr", ".local/share/shepherdr-tools",
    ".local/share/shepherdr", ".local/state/herdr-core", ".local/state/shepherdr", ".cache/shepherdr", ".claude", ".codex")]
# What the person's environment points at its own terminal, chat and agent with.
DROP = ("HC_TERMINAL_SOCKET", "HC_TERMINAL_ID", "HC_SCOPE", "HC_SOCKET", "HC_SESSION", "SHEPHERDR_BROWSER_TASK",
        "SHEPHERDR_ASK_CHAINED", "HERDR_APP_HOME", "HERDR_BROWSER_TASK", "HERDR_BROWSER_SPACE", "HERDR_ASK_CHAINED", "SHEPHERDR_HOME", "SHEPHERDR_DATA", "SHEPHERDR_TASK_STORE",
        "SHEPHERDR_TASK_SETTINGS", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME",
        "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN")


class RealHome(AssertionError):
    pass


def _inside(path, dirs):
    p = os.path.realpath(path)
    return any(p == d or p.startswith(d + os.sep) for d in dirs)


def touches(path):
    """Whether opening this path reaches the person's real Herdr state (this repo's own files don't count: a worktree
    lives under ~/.local/share/shepherdr)."""
    if not isinstance(path, (str, bytes, os.PathLike)):
        return False
    path = os.fsdecode(path)
    if not os.path.isabs(path):
        path = os.path.join(os.getcwd(), path)
    return _inside(path, REAL_DIRS) and not _inside(path, [os.path.realpath(ROOT)])


# The person's installed commands (shepherdr-task's zipapp and the links beside it): a test may read them, never write
# them. One once replaced the real ~/.local/bin/shepherdr-task (SHEP-227), and a copy changed under running shepherdr-tasks
# broke their imports (SHEP-259).
REAL_BIN = [os.path.join(REAL, ".local", "bin")]
_WRITES = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND


def writes_bin(path):
    if not isinstance(path, (str, bytes, os.PathLike)):
        return False
    path = os.fsdecode(path)
    if not os.path.isabs(path):
        path = os.path.join(os.getcwd(), path)
    # the folder itself, not where a link in it leads: ~/.local/bin/shepherdr-task may lead into this repo
    d, base = os.path.split(path)
    return _inside(os.path.join(os.path.realpath(d), base), REAL_BIN) or _inside(d, REAL_BIN)


def _audit(event, args):
    if event == "open":
        if touches(args[0]):
            raise RealHome(f"a test opened {args[0]} in the real home: use a throwaway folder (test/home_guard.py)")
        flags = args[2] if len(args) > 2 and isinstance(args[2], int) else 0
        if flags & _WRITES and writes_bin(args[0]):
            raise RealHome(f"a test wrote {args[0]}, the person's installed command: use a throwaway folder "
                           "(test/home_guard.py)")
    elif event in ("os.rename", "os.remove", "os.symlink", "os.chmod", "os.truncate", "os.link", "os.unlink"):
        # a link's or a hard link's target (its first argument) is only read
        for p in (args[1:2] if event in ("os.symlink", "os.link") else args[:2]):
            if writes_bin(p):
                raise RealHome(f"a test changed {p}, the person's installed command ({event}): use a throwaway folder "
                               "(test/home_guard.py)")
    elif event == "subprocess.Popen":
        env = args[3] if len(args) > 3 and args[3] is not None else os.environ
        home = env.get("HOME") if hasattr(env, "get") else None
        if home is None:
            home = env.get(b"HOME") if hasattr(env, "get") else None
        if not home or os.path.realpath(os.fsdecode(home)) == REAL:
            raise RealHome(f"a test ran {args[1]!r} with {'the real' if home else 'no'} HOME: give it a throwaway "
                           "HOME (test/home_guard.py)")


for k in DROP:
    os.environ.pop(k, None)
if os.path.realpath(os.environ.get("HOME") or REAL) == REAL:
    os.environ["HOME"] = tempfile.mkdtemp(prefix="shep-test-home-")
# git commits in throwaway repos need a name; the real ~/.gitconfig is out of reach now
for k, v in (("GIT_AUTHOR_NAME", "Test"), ("GIT_AUTHOR_EMAIL", "test@example.invalid"),
             ("GIT_COMMITTER_NAME", "Test"), ("GIT_COMMITTER_EMAIL", "test@example.invalid")):
    os.environ.setdefault(k, v)
sys.addaudithook(_audit)
