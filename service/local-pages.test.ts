// "Open as page" on a phone: a view's link to a server on its agent's machine opens through Shepherdr, privately.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalPages, answerBack, curlArgv, headersOut, loopbackLink, parseCurl, portFor, FIRST_PAGE_PORT } from "./local-pages.ts";
import { LINKS, sandboxPage } from "./mcp-apps.ts";

const me = { login: "owner@example.com", name: "Owner", dns: "box.tail0.ts.net", host: "box" };

test("only http on 127.0.0.1, localhost or [::1] counts as the agent's own machine", () => {
  expect(loopbackLink("http://127.0.0.1:4100/approvals/waiting?x=1#top")).toEqual({ port: 4100, rest: "/approvals/waiting?x=1#top" });
  expect(loopbackLink("http://localhost:5173/")).toEqual({ port: 5173, rest: "/" });
  expect(loopbackLink("http://[::1]:8080/a")).toEqual({ port: 8080, rest: "/a" });
  expect(loopbackLink("http://127.0.0.1/")).toEqual({ port: 80, rest: "/" });
  for (const no of ["https://127.0.0.1:4100/", "http://10.0.0.5:4100/", "http://example.com/", "http://127.0.0.2:4100/", "http://user:pw@127.0.0.1:4100/", "http://0.0.0.0:4100/", "http://127.0.0.1.evil.com/", "file:///etc/passwd", "javascript:alert(1)", "not a url"])
    expect(loopbackLink(no)).toBeNull();
});

test("each server gets its own tailnet port, kept, never one tailscale serve already uses", () => {
  const status = { TCP: { [String(FIRST_PAGE_PORT)]: { HTTPS: true }, "443": {} } };
  expect(portFor([], { machine: null, port: 4100 }, status)).toBe(FIRST_PAGE_PORT + 1);
  const pages = [{ machine: null, port: 4100, https: FIRST_PAGE_PORT + 1 }];
  expect(portFor(pages, { machine: null, port: 4100 }, status)).toBe(FIRST_PAGE_PORT + 1);
  expect(portFor(pages, { machine: "vm", port: 4100 }, status)).toBe(FIRST_PAGE_PORT + 2);
});

test("what goes on: no tailnet headers, the page's origin put back as the server's own", () => {
  const h = new Headers({ "tailscale-user-login": me.login, "tailscale-user-name": "Owner", "x-forwarded-for": "100.1.2.3", origin: "https://box.tail0.ts.net:20480", referer: "https://box.tail0.ts.net:20480/a", cookie: "s=1", host: "box.tail0.ts.net:20480" });
  const out = headersOut(h, "https://box.tail0.ts.net:20480", "http://127.0.0.1:4100");
  expect(out.get("tailscale-user-login")).toBeNull();
  expect(out.get("x-forwarded-for")).toBeNull();
  expect(out.get("origin")).toBe("http://127.0.0.1:4100");
  expect(out.get("referer")).toBe("http://127.0.0.1:4100/a");
  expect(out.get("host")).toBe("127.0.0.1:4100");
  expect(out.get("cookie")).toBe("s=1");
});

test("the server's own address in its answer becomes the page's", async () => {
  const r = answerBack(302, new Headers({ location: "http://127.0.0.1:4100/next", "content-type": "text/html" }), new TextEncoder().encode('<a href="http://localhost:4100/x">x</a>'), "https://box:20480", 4100);
  expect(r.headers.get("location")).toBe("https://box:20480/next");
  expect(await r.text()).toBe('<a href="https://box:20480/x">x</a>');
  const png = new Uint8Array([1, 2, 3]);
  expect(new Uint8Array(await answerBack(200, new Headers({ "content-type": "image/png" }), png, "https://box:20480", 4100).arrayBuffer())).toEqual(png);
});

test("another machine's answer comes back through curl there: argv only, the body on stdin", () => {
  const a = curlArgv("POST", "http://127.0.0.1:4100/views/call", new Headers({ "content-type": "application/json", host: "127.0.0.1:4100" }), true);
  expect(a).toEqual(["curl", "-sS", "-i", "--max-time", "25", "--globoff", "-X", "POST", "-H", "content-type: application/json", "--data-binary", "@-", "http://127.0.0.1:4100/views/call"]);
  const got = parseCurl(Buffer.from("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 201 Created\r\nContent-Type: text/plain\r\nSet-Cookie: a=1\r\n\r\nhi\r\n\r\nthere"));
  expect(got?.status).toBe(201);
  expect(got?.headers.get("content-type")).toBe("text/plain");
  expect(Buffer.from(got!.body).toString()).toBe("hi\r\n\r\nthere");
});

// a real server on 127.0.0.1, a stand-in for tailscale, the real listener
let target: ReturnType<typeof Bun.serve>;
let pages: LocalPages;
const said: string[][] = [];
let trusted = true;
beforeAll(() => {
  target = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (r) => {
    const u = new URL(r.url);
    if (u.pathname === "/echo") return Response.json({ method: r.method, host: r.headers.get("host"), origin: r.headers.get("origin")?.replace("http://", "[http]"), login: r.headers.get("tailscale-user-login"), body: await r.text() });
    return new Response(`<a href="http://127.0.0.1:${u.port}/approvals">Waiting</a>`, { headers: { "content-type": "text/html" } });
  } });
  pages = new LocalPages({
    data: mkdtempSync(join(tmpdir(), "local-pages-")),
    me: () => me,
    exec: async () => ({ code: 7, out: Buffer.from(""), err: "" }),
    trusted: () => trusted,
    machines: () => ["vm"],
    tailscale: async (args) => { said.push(args); return { ok: true, out: "{}", err: "" }; },
  });
});
afterAll(() => target.stop(true));

/** a request as tailscale serve passes it on, to the listener pages.open made */
const via = (https: number, path: string, init: RequestInit & { login?: string | null; host?: string } = {}) => {
  const h = new Headers(init.headers);
  if (init.login !== null) h.set("tailscale-user-login", init.login ?? me.login);
  h.set("host", init.host ?? `${me.dns}:${https}`);
  return pages.serve(new Request(`http://127.0.0.1${path}`, { ...init, headers: h }), null);
};

test("open shares a page privately and passes the owner's requests on", async () => {
  const port = target.port;
  const r = await pages.open(null, `http://127.0.0.1:${port}/approvals/waiting`);
  expect(r).toEqual({ url: `https://${me.dns}:${FIRST_PAGE_PORT}/approvals/waiting` });
  // tailnet only: serve, never funnel, on the page's own port, to the listener on 127.0.0.1
  const serve = said.find((a) => a[1] === "--bg")!;
  expect(serve.slice(0, 3)).toEqual(["serve", "--bg", `--https=${FIRST_PAGE_PORT}`]);
  expect(said.flat()).not.toContain("funnel");
  const page = await via(FIRST_PAGE_PORT, "/");
  expect(await page.text()).toBe(`<a href="https://${me.dns}:${FIRST_PAGE_PORT}/approvals">Waiting</a>`);
  const post = await via(FIRST_PAGE_PORT, "/echo", { method: "POST", body: "hi", headers: { origin: `https://${me.dns}:${FIRST_PAGE_PORT}` } });
  expect(await post.json()).toEqual({ method: "POST", host: `127.0.0.1:${port}`, origin: `[http]127.0.0.1:${port}`, login: null, body: "hi" });
});

test("the same sign-in as the app: the owner, through tailscaled, on the page's own host; no other site's sends", async () => {
  const P = FIRST_PAGE_PORT;
  expect((await via(P, "/", { login: null })).status).toBe(403);
  expect((await via(P, "/", { login: "someone@example.com" })).status).toBe(403);
  expect((await via(P, "/", { host: `${me.dns}:${P + 7}` })).status).toBe(404);
  trusted = false;
  expect((await via(P, "/")).status).toBe(403);
  trusted = true;
  expect((await via(P, "/echo", { method: "POST", body: "x", headers: { origin: "https://evil.example" } })).status).toBe(403);
  expect((await via(P, "/echo", { method: "POST", body: "x" })).status).toBe(403);
  expect((await via(P, "/x.js", { headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "script" } })).status).toBe(403);
  expect((await via(P, "/", { headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } })).status).toBe(200);
});

test("plain words instead of a dead link: nothing running, another host, a machine not linked", async () => {
  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const gone = free.port;
  free.stop(true);
  expect(await pages.open(null, `http://127.0.0.1:${gone}/`)).toEqual({ error: `Nothing answers at 127.0.0.1:${gone} right now. Ask the agent to start it again, then try once more.` });
  expect(await pages.open("vm", "http://127.0.0.1:4100/")).toEqual({ error: "Nothing answers at 127.0.0.1:4100 on vm right now. Ask the agent to start it again, then try once more." });
  expect("error" in (await pages.open(null, "http://192.168.1.4:4100/"))).toBe(true);
  expect(await pages.open("elsewhere", "http://127.0.0.1:4100/")).toEqual({ error: "elsewhere isn't linked to this machine right now." });
});

test("a view's plain links to its own server go to the host; the CSP goes in <head>, never a <header> in a script", () => {
  const page = sandboxPage("default-src 'none'", "");
  expect(page).toContain("\\u003cscript>");
  expect(page).not.toMatch(/META = "[^"]*<\/script>/);
  const withCsp = new Function("html", `${/function withCsp[\s\S]*?\n  }/.exec(page)![0].replace(/META/g, JSON.stringify("[CSP]"))}; return withCsp(html)`);
  const view = '<!doctype html><html lang="en"><script>const t = `<header>x</header>`</script>';
  expect(withCsp(view)).toBe('<!doctype html><html lang="en"><head>[CSP]</head><script>const t = `<header>x</header>`</script>');
  expect(withCsp("<html><head><title>t</title></head></html>")).toBe("<html><head>[CSP]<title>t</title></head></html>");
  expect(LINKS).toContain("ui/open-link");
});
