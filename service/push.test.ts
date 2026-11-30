// @ts-nocheck: WebCrypto buffer types are too narrow for a test written byte by byte
import { expect, test } from "bun:test";
import { encrypt, alertsOf, agentAlerts, pushChanges, wants } from "./push.ts";

// decrypting as the browser would (RFC 8291) gives back the alert
test("an alert encrypted for a subscription decrypts with its keys", async () => {
  const s = crypto.subtle;
  const ua = (await s.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const uaPub = new Uint8Array(await s.exportKey("raw", ua.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64url");
  const body = await encrypt(new TextEncoder().encode('{"title":"SHEP-7 needs you"}'), b64(uaPub), b64(auth));
  const salt = body.slice(0, 16), idlen = body[20], asPub = body.slice(21, 21 + idlen), sealed = body.slice(21 + idlen);
  const hmac = async (k: Uint8Array, d: Uint8Array) => new Uint8Array(await s.sign("HMAC", await s.importKey("raw", k, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), d));
  const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
  const e = (t: string) => new TextEncoder().encode(t);
  const asKey = await s.importKey("raw", asPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await s.deriveBits({ name: "ECDH", public: asKey }, ua.privateKey, 256));
  const ikm = await hmac(await hmac(auth, shared), cat(e("WebPush: info\0"), uaPub, asPub, new Uint8Array([1])));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, cat(e("Content-Encoding: aes128gcm\0"), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, cat(e("Content-Encoding: nonce\0"), new Uint8Array([1])))).slice(0, 12);
  const plain = new Uint8Array(await s.decrypt({ name: "AES-GCM", iv: nonce }, await s.importKey("raw", cek, "AES-GCM", false, ["decrypt"]), sealed));
  expect(plain[plain.length - 1]).toBe(2);
  expect(new TextDecoder().decode(plain.slice(0, -1))).toBe('{"title":"SHEP-7 needs you"}');
});

// the window's toast words: who and what, an Assistant by its space, its Notify followed
test("alerts say what the window's toasts say", () => {
  const place = (level: string) => ({ name: "Notify", level: "sp1", rows: [{ key: "notify", value: level }] });
  const snap = (level = "Needs me") => ({
    places: [{ id: "sp1", name: "tt-repo", chat: "sp1" }],
    tasks: [{ id: "HERD-4", name: "Fix login", status: "ready", place: "sp1" }],
    needs: [{ id: "q1", chat: "sp1", place: "sp1", question: { kind: "Question", title: "Rerun CI?" } }, { id: "q2", chat: "HERD-5/worker", place: "sp1", task: "HERD-5" }],
    settings: [place(level)],
    alerts: [{ id: "a1", title: "HERD-4 · Stuck", body: "why", notify: true }],
  });
  const a = [...alertsOf(snap()).values()];
  expect(a.map((x) => x.title)).toEqual(["#tt-repo · Needs you", "HERD-5 · Needs you", "Fix login · Ready for review", "HERD-4 · Stuck"]);
  expect(a[0].body).toBe("Rerun CI?");
  // another machine's task by its machine's name, never its raw id ("m3:HERD-6")
  const far = { ...snap(), machines: [{ machine: "m3", name: "MacBook" }], needs: [{ id: "q3", chat: "m3:HERD-6/worker", place: "sp1", task: "m3:HERD-6" }], tasks: [], alerts: [] };
  expect([...alertsOf(far).values()].map((x) => x.title)).toEqual(["HERD-6 on MacBook · Needs you"]);
  // Notify Off: nothing from its Assistant; tasks as always
  expect([...alertsOf(snap("Off")).values()].map((x) => x.title)).toEqual(["HERD-5 · Needs you", "Fix login · Ready for review", "HERD-4 · Stuck"]);
});

test("an agent's own alert, from its label", () => {
  const snap = { places: [{ id: "sp1", name: "tt-repo", chat: "sp1" }], tasks: [], settings: [] };
  const terms = [{ address: "t1", state: "live", labels: { "shepherdr.role": "coordinator", "shepherdr.alert": JSON.stringify({ id: "x", at: 5, title: "Can't wait", body: "Look now" }) } }];
  const out = agentAlerts(terms, snap, (a) => (a === "t1" ? "sp1" : null), "/nonexistent");
  expect(out).toEqual([{ id: "x", at: 5, title: "#tt-repo · Can't wait", what: "Can't wait", body: "Look now", chat: "sp1", place: "sp1", notify: true }]);
});

test("inferred task waits stay quiet while requests for the person still alert", () => {
  const need = { id: "attention", chat: "SHOP-1/worker", task: "SHOP-1", place: "sp1" };
  const snap = { tasks: [{ id: "SHOP-1", name: "Fix login", status: "need" }], places: [], settings: [] };
  expect(alertsOf({ ...snap, needs: [{ ...need, assistantFirst: true }] }).size).toBe(0);
  const permission = { ...need, id: "q1", question: { kind: "Question", title: "Allow this command?" } };
  const secret = { ...need, id: "secret", secret: { name: "API_KEY" } };
  const hands = { ...need, id: "hands", hands: true, text: "Sign in to the shop" };
  expect([...alertsOf({ ...snap, needs: [permission, secret, hands] }).keys()]).toEqual([
    "need:SHOP-1/worker:q1", "need:SHOP-1/worker:secret", "need:SHOP-1/worker:hands",
  ]);
});

test("a cleared need gets a quiet replacement even when there is no new alert", () => {
  const need = { id: "q1", chat: "SHOP-1/worker", task: "SHOP-1", place: "sp1", question: { kind: "Question", title: "Deploy now?" } };
  const tasks = [{ id: "SHOP-1", name: "Fix login", status: "need", place: "sp1" }];
  const before = alertsOf({ needs: [need], tasks });
  expect(pushChanges(before, before, 1)).toEqual([]);
  expect(pushChanges(before, new Map(), 0)).toEqual([{
    title: "No longer waiting", body: "Fix login", tag: "SHOP-1", place: "sp1", topic: "needs",
    url: "./?place=sp1&task=SHOP-1", waits: true, resolved: true, badge: 0, open: [], replacedBy: [],
  }]);
  const [resolved, ready] = pushChanges(before, alertsOf({ tasks: [{ ...tasks[0], status: "ready" }] }), 1);
  expect(resolved).toMatchObject({ resolved: true, replacedBy: [{ topic: "ready", place: "sp1" }] });
  expect(wants({ topics: ["needs"] }, ready)).toBe(false);
  expect(ready).toMatchObject({ topic: "ready", tag: "SHOP-1" });
});

test("SHEP-255: an alert carries the task it is about: its chat's, or a task's helper's by its shepherdr.task label; a helper of no task's none", () => {
  const snap = { places: [{ id: "sp1", name: "home", chat: "sp1" }], tasks: [{ id: "SHOP-1", place: "sp1" }, { id: "vmb:SHOP-2", place: "vmb/sp2" }], settings: [] };
  const al = (id: string) => JSON.stringify({ id, at: 5, title: "Look", body: "now" });
  const terms = [
    { address: "t1", name: "worker", state: "live", labels: { "shepherdr.task": "shop#1", "shepherdr.alert": al("a") } },
    { address: "vmb/t2", name: "shop-2-review", state: "live", labels: { "shepherdr.task": "shop#2", "shepherdr.role": "reviewer", "shepherdr.alert": al("b") } },
    { address: "t3", name: "vm-signin", state: "live", labels: { "shepherdr.alert": al("c") } },
  ];
  const chats: Record<string, string> = { t1: "SHOP-1/worker", "vmb/t2": "shop-2-review", t3: "vm-signin" };
  const out = agentAlerts(terms, snap, (a) => chats[a] ?? null, "/nonexistent");
  expect(out.map((a) => [a.id, a.task ?? null])).toEqual([["a", "SHOP-1"], ["b", "vmb:SHOP-2"], ["c", null]]);
  // the sign-in helper's still reaches the person (a toast, a push): only Tasks leaves it out
  expect(out[2].notify).toBe(true);
});

test("SHEP-322: an agent's alert names its task by title, never its key (--task too)", () => {
  const snap = { places: [{ id: "sp1", name: "home", chat: "sp1" }], tasks: [{ id: "SHOP-1", name: "Fix login", place: "sp1" }, { id: "SHOP-3", name: "Docs", place: "sp1" }], settings: [] };
  const al = (id: string, task?: string) => JSON.stringify({ id, at: 5, title: "Look", body: "now", ...(task ? { task, about: true } : {}) });
  const terms = [
    { address: "t1", name: "worker", state: "live", labels: { "shepherdr.task": "shop#1", "shepherdr.alert": al("a") } },
    { address: "t2", name: "shop-1-review", state: "live", labels: { "shepherdr.task": "shop#1", "shepherdr.role": "reviewer", "shepherdr.alert": al("b") } },
    { address: "t5", name: "worker2", state: "live", labels: { "shepherdr.task": "shop#1", "shepherdr.alert": al("c", "SHOP-3") } },
  ];
  const out = agentAlerts(terms, snap, (a) => (a === "t1" || a === "t5" ? "SHOP-1/worker" : null), "/nonexistent");
  expect(out.map((a) => [a.title, a.task])).toEqual([["Fix login · Look", "SHOP-1"], ["Fix login · Look", "SHOP-1"], ["Docs · Look", "SHOP-3"]]);
});

// SHEP-243: each alert's buttons do the thing from the phone or the watch, in words that fit a watch
const watch = (snap: any) => [...alertsOf(snap, (c) => (c === "sp1" ? "Merged **SHEP-9**, all green.\n\nNext: the login page." : undefined)).values()];
test("a ready task's alert offers Accept, the Tasks panel's Accept", () => {
  const [a] = watch({ places: [], tasks: [{ id: "m3:HERD-4", name: "Fix login", status: "ready", place: "sp1" }], needs: [], settings: [] });
  // one button: Chrome on Android hands every site button over as the last one's action
  expect(a.actions).toEqual([{ action: "accept", title: "Mark as done" }]);
  // named by its title, never its id; a tap opens the task itself
  expect(a).toMatchObject({ title: "Fix login · Ready for review", body: "Tap to look at it.", url: "./?place=sp1&task=m3%3AHERD-4" });
  expect(a.accept).toEqual({ task: "m3:HERD-4" });
  // it goes once the task isn't ready any more (accepted from the app)
  expect(a.waits).toBe(true);
});

test("a question's first sendable choice is its button: never a grant for good", () => {
  const perm = { id: "r1", kind: "Question", title: "Run: npm test", choices: [{ label: "Yes" }, { label: "Yes, and don't ask again" }, { label: "No" }], always: 1 };
  const [a] = watch({ places: [], tasks: [], settings: [], needs: [{ id: "r1", chat: "HERD-5/worker", place: "sp1", task: "HERD-5", question: perm }] });
  expect(a.actions).toEqual([{ action: "0", title: "Yes" }]);
  expect(a.answer).toEqual({ chat: "HERD-5/worker", question: "r1" });
  expect(a.url).toBe("./?place=sp1&task=HERD-5&focus=r1");
  const three = { id: "q", kind: "Question", title: "Which?", choices: [{ label: "Red" }, { label: "Green" }, { label: "Blue" }] };
  const [b] = watch({ places: [], tasks: [], settings: [], needs: [{ id: "q", chat: "HERD-5/worker", place: "sp1", task: "HERD-5", question: three }] });
  expect(b.actions).toEqual([{ action: "0", title: "Red" }]);
  // a plan, a pick of several and a terminal menu stay in the app
  for (const q of [{ ...three, kind: "Plan" }, { ...three, multi: true }, { ...three, id: "menu:x" }]) {
    const [c] = watch({ places: [], tasks: [], settings: [], needs: [{ id: "q", chat: "HERD-5/worker", place: "sp1", task: "HERD-5", question: q }] });
    expect(c.actions).toBeUndefined();
  }
});

test("an agent waiting for words, and an Assistant's message, take a reply", () => {
  const snap = { places: [{ id: "sp1", name: "tt-repo", chat: "sp1" }], tasks: [], settings: [{ name: "Notify", level: "sp1", rows: [{ key: "notify", value: "All" }] }],
    needs: [{ id: "attention", chat: "HERD-5/worker", place: "sp1", task: "HERD-5", text: "Which branch should I use?", reply: "m9" }], last: { sp1: 9 }, read: { sp1: 1 } };
  const [need, msg] = watch(snap);
  expect(need.actions?.map((x) => x.action)).toEqual(["reply"]);
  expect(need.reply).toEqual({ chat: "HERD-5/worker", to: "m9" });
  // the Assistant's own words, short and plain
  expect(msg.title).toBe("#tt-repo · New message");
  expect(msg.body).toBe("Merged SHEP-9, all green. Next: the login page.");
  expect(msg.reply).toEqual({ chat: "sp1" });
});

test("every title and body fits a watch", () => {
  const long = "x".repeat(200);
  const all = watch({ places: [{ id: "sp1", name: "a-very-long-space-name-indeed", chat: "sp1" }], tasks: [{ id: "HERD-4", name: long, status: "ready", place: "sp1" }], settings: [],
    needs: [{ id: "q1", chat: "sp1", place: "sp1", question: { id: "q1", kind: "Question", title: long, choices: [{ label: long }] } }], alerts: [{ id: "a", title: long, body: long, notify: true }] });
  expect(all.length).toBe(3);
  for (const a of all) { expect(a.title.length).toBeLessThanOrEqual(30); expect(a.body.length).toBeLessThanOrEqual(80); }
  expect(all[0].title).toBe("#a-very-long-spac… · Needs you");
  expect(all[0].actions?.[0].title.length).toBeLessThanOrEqual(24);
});
