// #1828: the service's saved PATH kept the Node of the day it was installed.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentNode } from "./node-path.ts";

test("nvm's default now, whatever the PATH was saved with", () => {
  const root = mkdtempSync(join(tmpdir(), "nvm-"));
  const bin = (v: string) => join(root, "versions", "node", v, "bin");
  const alias = (name: string, to: string) => { mkdirSync(join(root, "alias", "lts"), { recursive: true }); writeFileSync(join(root, "alias", name), `${to}\n`); };
  try {
    for (const v of ["v22.9.0", "v22.10.1", "v24.1.0"]) { mkdirSync(bin(v), { recursive: true }); writeFileSync(join(bin(v), "node"), ""); }
    mkdirSync(bin("v22.99.0"), { recursive: true });  // no node in it
    const now = (to: string) => { alias("default", to); return currentNode(`/a:${bin("v20.0.0")}:/usr/bin`); };
    expect(now("22")).toBe(`/a:${bin("v22.10.1")}:/usr/bin`);
    expect(now("v22.9.0")).toBe(`/a:${bin("v22.9.0")}:/usr/bin`);
    expect(now("node")).toBe(`/a:${bin("v24.1.0")}:/usr/bin`);
    alias("lts/jod", "v22.9.0");
    expect(now("lts/jod")).toBe(`/a:${bin("v22.9.0")}:/usr/bin`);
    // not to be told: as saved
    expect(now("lts/unknown")).toBe(`/a:${bin("v20.0.0")}:/usr/bin`);
    expect(currentNode("/opt/node/bin:/usr/bin")).toBe("/opt/node/bin:/usr/bin");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
