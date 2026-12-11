import { describe, expect, test } from "bun:test";
import { ChatReader, FIRST_PAGE, PAGE } from "./chat-reader.js";

// The first read of a log is the newest FIRST_PAGE messages (small, so the chat draws at once); the pages before
// it are read PAGE at a time (earlier()). The reader's log() is stubbed: what it asks the shell for is checked.
function reader() {
  const r = new ChatReader({}, "here-addr");
  r.path = "/logs/a.jsonl";
  r.kind = "claude";
  const calls = [];
  r.log = async (args) => { calls.push(args); return { stdout: "missing" }; };
  return { r, calls };
}

describe("the chat's transcript pages", () => {
  test("the first read asks for FIRST_PAGE messages, and FIRST_PAGE is smaller than a page", () => {
    expect(FIRST_PAGE).toBe(50);
    expect(FIRST_PAGE).toBeLessThan(PAGE);
  });

  test("pull() reads the newest FIRST_PAGE messages first", async () => {
    const { r, calls } = reader();
    await r.pull();
    expect(calls).toEqual([["page", "/logs/a.jsonl", "999999999999999", String(FIRST_PAGE)]]);
  });

  test("earlier() reads the page before what is read, PAGE messages", async () => {
    const { r, calls } = reader();
    r.start = 500;
    await r.earlier();
    expect(calls).toEqual([["page", "/logs/a.jsonl", "500", String(PAGE)]]);
  });
});
