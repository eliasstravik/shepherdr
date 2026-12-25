import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setConfig } from "./next.ts";
import { Settings, writeSettings } from "./settings.ts";

// #1731: one failed read of the settings file must never become a file with everything else gone.
let was: string | undefined, file: string;
beforeEach(() => {
  was = process.env.SHEPHERDR_TASK_SETTINGS;
  process.env.SHEPHERDR_TASK_SETTINGS = file = join(mkdtempSync(join(tmpdir(), "settings-")), "settings.json");
});
afterEach(() => { if (was === undefined) delete process.env.SHEPHERDR_TASK_SETTINGS; else process.env.SHEPHERDR_TASK_SETTINGS = was; });

test("a change while the file can't be read is refused and leaves the file alone", () => {
  writeFileSync(file, '{"everywhere": {"tasks": {"proof": fal');
  expect(() => setConfig("all", "proof", false)).toThrow("can't be read");
  expect(readFileSync(file, "utf8")).toBe('{"everywhere": {"tasks": {"proof": fal');
});

test("no file yet is no failure, and each write keeps the file before it", () => {
  setConfig("all", "proof", false);
  expect(existsSync(`${file}.bak`)).toBe(false);
  const first = readFileSync(file, "utf8");
  setConfig("all", "merge", "checks");
  expect(readFileSync(`${file}.bak`, "utf8")).toBe(first);
  expect(JSON.parse(readFileSync(file, "utf8")).everywhere.tasks.proof).toBe(false);
});

test("the service keeps the settings it had while the file is unreadable", () => {
  writeSettings({ everywhere: { tasks: { proof: false } } });
  const s: any = new Settings();
  s.read();
  writeFileSync(file, "{");
  s.read();
  expect(s.file.everywhere.tasks.proof).toBe(false);
});
