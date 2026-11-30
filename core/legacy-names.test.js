// An agent's own session log from before 3.2.27 can't be rewritten: the chat reads its old herdr- tags and commands as
// today's shepherdr- ones (core/legacy-names.js), and leaves Herdr's own names alone.
import { expect, test } from "bun:test";
import { modernNames } from "./legacy-names.js";

test("old tags and commands read as today's", () => {
  expect(modernNames('<herdr-news task="A-1" event="ready">x</herdr-news>')).toBe('<shepherdr-news task="A-1" event="ready">x</shepherdr-news>');
  expect(modernNames("&lt;/herdr-assistant")).toBe("&lt;/shepherdr-assistant");
  expect(modernNames("herdr-task reply 7 hi; herdr-artifact publish ./p")).toBe("shepherdr-task reply 7 hi; shepherdr-artifact publish ./p");
});

test("Herdr's own names and a person's folders stay", () => {
  const theirs = "herdr-core, the herdr-app document, https://herdr.dev, ~/dev/herdr-projects";
  expect(modernNames(theirs)).toBe(theirs);
  expect(modernNames(42)).toBe(42);
});
