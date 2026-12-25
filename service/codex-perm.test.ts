import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setConfig } from "./next.ts";

// SHEP-565: Settings › Agents › Codex permission, Everywhere's only: Full access kept as agents.codex_perm, Auto unsets it.
function withFile(d: any, fn: (path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "shep-565-"));
  const was = process.env.SHEPHERDR_TASK_SETTINGS;
  const path = join(dir, "settings.json");
  process.env.SHEPHERDR_TASK_SETTINGS = path;
  try {
    writeFileSync(path, JSON.stringify(d));
    fn(path);
  } finally {
    process.env.SHEPHERDR_TASK_SETTINGS = was;
    rmSync(dir, { recursive: true, force: true });
  }
}
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

test("Codex permission: set for every space, Auto back to Shepherdr's default, nothing else changes", () => {
  withFile({ everywhere: { agents: { reactions: false } } }, (path) => {
    setConfig("all", "codexPerm", "full");
    expect(read(path).everywhere.agents).toEqual({ reactions: false, codex_perm: "full" });
    setConfig("all", "codexPerm", "auto");
    expect(read(path).everywhere.agents).toEqual({ reactions: false });
    expect(() => setConfig("all", "codexPerm", "yolo")).toThrow();
    expect(() => setConfig("sp1", "codexPerm", "full", { id: "sp1", name: "shop", machine: null })).toThrow();
  });
});

test("a pick saved over a hand-set command line is refused, so neither is lost or ignored quietly (#1745)", () => {
  const worker = { agent: "claude", argv: ["my-claude", "--flag"] };
  withFile({ everywhere: { worker } }, (path) => {
    expect(() => setConfig("all", "agents.Tasks", { agent: "claude", model: "opus", perm: "plan" })).toThrow(/own command line/);
    expect(read(path).everywhere.worker).toEqual(worker);
    // Reset is the person's word that it goes
    setConfig("all", "agents.Tasks", null);
    expect(read(path).everywhere?.worker).toBeUndefined();
  });
});
