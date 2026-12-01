import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ViewOrigins, originPort } from "./view-origins.ts";
import { cspOf, frameOrigin, wantsOrigin } from "./mcp/records.ts";
import { sandboxPage } from "./mcp-apps.ts";

test("sites a view may embed: https public hosts and the person's own tailnet; never IPs, private names or shared suffixes", () => {
  expect(frameOrigin("https://editor.example.com")).toBe("https://editor.example.com");
  expect(frameOrigin("https://editor.example.com:8443")).toBe("https://editor.example.com:8443");
  expect(frameOrigin("https://*.example.com")).toBe("https://*.example.com");
  expect(frameOrigin("https://mini.tail1234.ts.net")).toBe("https://mini.tail1234.ts.net");
  for (const bad of ["http://editor.example.com", "https://editor.example.com/", "https://editor.example.com/app", "https://10.0.0.4", "https://127.0.0.1:4100", "https://localhost", "https://app.internal", "https://nas.local", "https://intranet", "https://*.co.uk", "https://*.ts.net", "https://*.github.io", "https://*.com", "wss://x.example.com"])
    expect([bad, frameOrigin(bad)]).toEqual([bad, null]);
  expect(cspOf({ frameDomains: ["https://editor.example.com", "https://10.0.0.4", "https://*.co.uk"] })).toContain("frame-src https://editor.example.com;");
  expect(wantsOrigin({ domain: "abc.claudemcpcontent.com" })).toBe(true);
  expect(wantsOrigin({ domain: "a b'; script-src *" })).toBe(false);
  expect(wantsOrigin({ csp: { frameDomains: ["https://editor.example.com"] } })).toBe(true);
  expect(wantsOrigin({ csp: { frameDomains: ["https://10.0.0.4"] } })).toBe(false);
  expect(wantsOrigin({ csp: { connectDomains: ["https://api.example.com"] } })).toBe(false);
});

test("a view's frame keeps its origin only at its server's own origin", () => {
  expect(sandboxPage("default-src 'none'", "", true)).toContain("OWN = true");
  expect(sandboxPage("default-src 'none'", "")).toContain("OWN = false");
});

test("one port per server, the same each time, never one tailscale serve already uses", () => {
  const list = [{ machine: null, server: "a", https: 21000 }];
  expect(originPort(list, null, "a", {})).toBe(21000);
  expect(originPort(list, null, "b", { TCP: { "21001": {} } })).toBe(21002);
  expect(originPort(list, "vm", "a", {})).toBe(21001);
});

function origins(sandbox = async () => ({ server: "singular", page: "<p>proxy</p>", csp: "default-src 'none'" })) {
  const ts: string[][] = [];
  const o = new ViewOrigins({
    data: mkdtempSync(join(tmpdir(), "shep-vo-")),
    me: () => ({ dns: "mini.tail1.ts.net", login: "me@x" }) as any,
    trusted: () => true,
    sandbox: sandbox as any,
    tailscale: async (args) => (ts.push(args), { ok: true, out: "{}", err: "" }),
    listen: () => ({ port: 5555 }),
  });
  return { o, ts };
}
const ask = (path: string, h: Record<string, string> = {}) => new Request(`http://127.0.0.1:5555${path}`, { headers: { host: "mini.tail1.ts.net:21000", "tailscale-user-login": "me@x", "sec-fetch-dest": "iframe", ...h } });

test("a server's origin is shared once on the tailnet, and serves only that server's sandboxes, only framed by the app", async () => {
  const { o, ts } = origins();
  expect(await o.open(null, "singular")).toEqual({ origin: "https://mini.tail1.ts.net:21000" });
  expect(ts.filter((a) => a[0] === "serve" && a[1] === "--bg")).toEqual([["serve", "--bg", "--https=21000", "5555"]]);
  const r = await o.serve(ask("/sandbox?id=0123456789abcdef0123"), null);
  expect(r.status).toBe(200);
  expect(r.headers.get("content-security-policy")).toBe("sandbox allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox; default-src 'none'; frame-ancestors https://mini.tail1.ts.net");
  expect((await o.serve(ask("/sandbox?id=0123456789abcdef0123", { "tailscale-user-login": "someone@else" }), null)).status).toBe(403);
  expect((await o.serve(ask("/sandbox?id=0123456789abcdef0123", { "sec-fetch-dest": "document" }), null)).status).toBe(403);
  expect((await o.serve(ask("/other"), null)).status).toBe(404);
  const other = origins(async () => ({ server: "flowbound", page: "", csp: "" }));
  await other.o.open(null, "singular");
  expect((await other.o.serve(ask("/sandbox?id=0123456789abcdef0123"), null)).status).toBe(404);
});
