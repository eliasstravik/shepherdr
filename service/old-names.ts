// 3.2.27's self-check (shepherdr-task's rename.py): an old herdr- name of ours still on this machine once the update moved
// it over. The service asks at its start, then every 10 minutes while any is left; the warnings line says so (next.ts
// warningsOf). An agent started before the update, and the stand-in for the old commands it still uses, are no warning:
// they go by themselves once it restarts.
import { spawn } from "./spawn.ts";

let left: string[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;

/** What's left, in words ([]: nothing, or not asked yet). */
export const oldNamesLeft = () => left;

/** Only what needs the person: an agent waiting to restart, and its stand-in, go by themselves. */
export const needsHand = (lines: string[]) => lines.filter((x) => !/stand-in|restarted once idle/.test(x));

async function check(bin: string) {
  try {
    const p = spawn([bin, "rename", "--check", "--json"], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const out = await new Response(p.stdout).text();
    await p.exited;
    const got = JSON.parse(out || "{}")?.left;
    left = Array.isArray(got) ? needsHand(got.map(String)) : [];
  } catch {
    left = [];
  }
  return left;
}

/** Starts the check (none under test: SHEPHERDR_TASK_STORE or SHEPHERDR_NO_MIGRATE). */
export function watchOldNames(bin = "shepherdr-task") {
  if (process.env.SHEPHERDR_TASK_STORE || process.env.SHEPHERDR_NO_MIGRATE || timer) return;
  const round = async () => {
    const got = await check(bin);
    // the update itself, and its agents' restarts, may still be finishing: look again while anything is left
    timer = got.length ? setTimeout(round, 10 * 60_000) : null;
  };
  timer = setTimeout(round, 60_000);
}
