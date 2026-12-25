// The service's PATH is written when Shepherdr is installed, with the folder of the Node nvm used then. After an nvm
// upgrade that is an old Node, or a folder that's gone (#1828). So each start puts nvm's default now in its place.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const nums = (v: string) => v.replace(/^v/, "").split(".").map(Number);
const newest = (a: string, b: string) => { const x = nums(a), y = nums(b); return y[0]! - x[0]! || y[1]! - x[1]! || y[2]! - x[2]!; };

/** The version folder nvm's default names (an alias to an alias, "22", "node"), among those with a node; else null. */
function nvmDefault(root: string): string | null {
  let want = "default";
  for (let i = 0; i < 6; i++) {
    try { want = readFileSync(join(root, "alias", want), "utf8").trim(); } catch { break; }
    if (!want || want.includes("..")) return null;
  }
  let have: string[] = [];
  try { have = readdirSync(join(root, "versions", "node")).filter((v) => /^v\d+\.\d+\.\d+$/.test(v) && existsSync(join(root, "versions", "node", v, "bin", "node"))).sort(newest); } catch {}
  if (want === "node" || want === "stable") return have[0] ?? null;
  const v = want.replace(/^v/, "");
  return /^\d+(\.\d+){0,2}$/.test(v) ? have.find((h) => h === `v${v}` || h.startsWith(`v${v}.`)) ?? null : null;
}

/** PATH with each nvm version folder in it replaced by nvm's default now; one that can't be told stays. */
export function currentNode(path: string): string {
  const out = path.split(":").map((dir) => {
    const m = /^(.+)\/versions\/node\/v[^/]+\/bin\/?$/.exec(dir);
    const v = m && nvmDefault(m[1]!);
    return v ? join(m![1]!, "versions", "node", v, "bin") : dir;
  });
  return [...new Set(out)].join(":");
}
