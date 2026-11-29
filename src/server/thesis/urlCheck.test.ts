import { describe, expect, test } from "bun:test";
import type { LookupFn, PinnedFetchFn } from "../intel/docwatch.js";
import { addressRefusal, checkUrl, checkUrls, countsAsSeen, urlRefusal, type UrlCheckDeps } from "./urlCheck.js";

const NOW = new Date("2026-11-29T12:00:00.000Z");
const PUBLIC = [{ address: "93.184.216.34", family: 4 }];
const dns: Record<string, { address: string; family: number }[]> = {
  "news.example.com": PUBLIC,
  "inside.example.com": [{ address: "10.0.0.5", family: 4 }],
  "meta.example.com": [{ address: "169.254.169.254", family: 4 }],
  "v6.example.com": [{ address: "fd00::1", family: 6 }],
  "mixed.example.com": [...PUBLIC, { address: "127.0.0.1", family: 4 }],
};
const lookup: LookupFn = async (host) => dns[host] ?? [];
const page = (status: number, headers: Record<string, string> = { "content-type": "text/html; charset=utf-8" }, body = "<html>hi</html>") => new Response(status === 204 ? null : body, { status, headers });

/** Routes by URL; records every URL actually fetched. */
function fakeFetch(routes: Record<string, () => Response | Promise<Response>>) {
  const hits: string[] = [];
  const f: PinnedFetchFn = async (url, init) => {
    hits.push(url);
    const r = routes[url];
    if (!r) throw new Error(`unexpected fetch ${url}`);
    return await Promise.race([r(), new Promise<never>((_, rej) => init.signal.addEventListener("abort", () => rej(init.signal.reason)))]);
  };
  return { f, hits };
}
const deps = (f: PinnedFetchFn, over: Partial<UrlCheckDeps> = {}): UrlCheckDeps => ({ now: () => NOW, fetch: f, lookup, ...over });

describe("pure rules", () => {
  test("urlRefusal: https on the default port with a public hostname only", () => {
    expect(urlRefusal("https://news.example.com/a")).toBeNull();
    expect(urlRefusal("https://news.example.com:443/a")).toBeNull(); // the default port normalizes away
    expect(urlRefusal("http://news.example.com/a")).not.toBeNull();
    expect(urlRefusal("https://news.example.com:8443/a")).toBe("non-default port");
    expect(urlRefusal("https://127.0.0.1/a")).not.toBeNull();
    expect(urlRefusal("https://[::1]/a")).not.toBeNull();
    expect(urlRefusal("https://localhost/a")).not.toBeNull();
    expect(urlRefusal("https://user:pw@news.example.com/")).not.toBeNull();
  });
  test("addressRefusal: private, loopback, link-local, CGNAT, metadata and v6 equivalents", () => {
    expect(addressRefusal(PUBLIC)).toBeNull();
    expect(addressRefusal([])).toBe("host does not resolve");
    for (const a of ["10.1.2.3", "127.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:10.0.0.1"])
      expect(addressRefusal([{ address: a }])).toContain(a);
    expect(addressRefusal([...PUBLIC, { address: "127.0.0.1" }])).not.toBeNull(); // any bad address refuses the host
  });
  test("countsAsSeen: 2xx with an HTML, PDF or text type", () => {
    expect(countsAsSeen(200, "text/html; charset=utf-8")).toBe(true);
    expect(countsAsSeen(200, "application/pdf")).toBe(true);
    expect(countsAsSeen(203, "text/plain")).toBe(true);
    expect(countsAsSeen(200, "image/png")).toBe(false);
    expect(countsAsSeen(200, null)).toBe(false);
    expect(countsAsSeen(404, "text/html")).toBe(false);
    expect(countsAsSeen(503, "text/html")).toBe(false);
  });
});

describe("checkUrl", () => {
  test("2xx HTML counts, with status and check time", async () => {
    const { f } = fakeFetch({ "https://news.example.com/a": () => page(200) });
    expect(await checkUrl("https://news.example.com/a", deps(f))).toEqual({ status: 200, observed: true, at: NOW.toISOString() });
  });
  test("4xx, 5xx and a non-page type do not count but keep the status", async () => {
    const { f } = fakeFetch({ "https://news.example.com/404": () => page(404), "https://news.example.com/500": () => page(500), "https://news.example.com/img": () => page(200, { "content-type": "image/png" }) });
    expect(await checkUrl("https://news.example.com/404", deps(f))).toMatchObject({ status: 404, observed: false });
    expect(await checkUrl("https://news.example.com/500", deps(f))).toMatchObject({ status: 500, observed: false });
    expect(await checkUrl("https://news.example.com/img", deps(f))).toMatchObject({ status: 200, observed: false });
  });
  test("a host resolving to a private or metadata address is refused before any fetch", async () => {
    const { f, hits } = fakeFetch({});
    for (const h of ["inside", "meta", "v6", "mixed"]) expect(await checkUrl(`https://${h}.example.com/x`, deps(f))).toMatchObject({ status: null, observed: false });
    expect(await checkUrl("https://nowhere.example.com/x", deps(f))).toMatchObject({ status: null, observed: false, reason: "host does not resolve" });
    expect(hits).toEqual([]);
  });
  test("a redirect to a private host, to http or to a non-default port is refused and never fetched", async () => {
    const to = (loc: string) => () => page(302, { location: loc });
    const { f, hits } = fakeFetch({ "https://news.example.com/r1": to("https://inside.example.com/admin"), "https://news.example.com/r2": to("http://news.example.com/b"), "https://news.example.com/r3": to("https://news.example.com:8080/b") });
    expect(await checkUrl("https://news.example.com/r1", deps(f))).toMatchObject({ status: null, observed: false, reason: expect.stringContaining("redirect: resolves to a non-public address") });
    expect(await checkUrl("https://news.example.com/r2", deps(f))).toMatchObject({ status: null, observed: false });
    expect(await checkUrl("https://news.example.com/r3", deps(f))).toMatchObject({ status: null, observed: false, reason: "redirect: non-default port" });
    expect(hits).toEqual(["https://news.example.com/r1", "https://news.example.com/r2", "https://news.example.com/r3"]);
  });
  test("public redirects are followed (relative too) up to 3 hops, not 4", async () => {
    const { f } = fakeFetch({
      "https://news.example.com/0": () => page(301, { location: "/1" }),
      "https://news.example.com/1": () => page(302, { location: "https://news.example.com/2" }),
      "https://news.example.com/2": () => page(307, { location: "/3" }),
      "https://news.example.com/3": () => page(200),
      "https://news.example.com/x0": () => page(301, { location: "/0" }),
    });
    expect(await checkUrl("https://news.example.com/0", deps(f))).toMatchObject({ status: 200, observed: true });
    expect(await checkUrl("https://news.example.com/x0", deps(f))).toMatchObject({ status: 307, observed: false, reason: "too many redirects" });
  });
  test("a fetch that hangs times out to {status: null}", async () => {
    const { f } = fakeFetch({ "https://news.example.com/slow": () => new Promise<Response>(() => {}) });
    const t0 = Date.now();
    expect(await checkUrl("https://news.example.com/slow", deps(f, { perUrlMs: 50 }))).toMatchObject({ status: null, observed: false, reason: "timed out" });
    expect(Date.now() - t0).toBeLessThan(1000);
  });
  test("a hanging DNS lookup times out too", async () => {
    const { f } = fakeFetch({});
    const r = await checkUrl("https://news.example.com/a", deps(f, { perUrlMs: 50, lookup: () => new Promise(() => {}) }));
    expect(r).toMatchObject({ status: null, observed: false, reason: "timed out" });
  });
  test("a network error is {status: null}, never a throw", async () => {
    const f: PinnedFetchFn = async () => {
      throw new Error("ECONNRESET");
    };
    expect(await checkUrl("https://news.example.com/a", deps(f))).toMatchObject({ status: null, observed: false, reason: "ECONNRESET" });
  });
  test("reads only a few KB of a large body", async () => {
    let pulled = 0;
    const big = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(1024));
        if (pulled > 1000) c.close();
      },
    });
    const { f } = fakeFetch({ "https://news.example.com/big": () => new Response(big, { status: 200, headers: { "content-type": "text/html" } }) });
    expect(await checkUrl("https://news.example.com/big", deps(f))).toMatchObject({ status: 200, observed: true });
    expect(pulled).toBeLessThan(10);
  });
});

describe("checkUrls", () => {
  test("dedupes, caps concurrency, and leaves URLs past the batch budget unchecked", async () => {
    let inFlight = 0;
    let peak = 0;
    const f: PinnedFetchFn = async () => {
      peak = Math.max(peak, ++inFlight);
      await Bun.sleep(5);
      inFlight--;
      return page(200);
    };
    const urls = Array.from({ length: 9 }, (_, i) => `https://news.example.com/${i}`);
    const out = await checkUrls([...urls, urls[0]!], deps(f, { concurrency: 3 }));
    expect(out.size).toBe(9);
    expect(peak).toBe(3);

    const slow: PinnedFetchFn = (_u, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(init.signal.reason)));
    const cut = await checkUrls(urls, deps(slow, { concurrency: 2, budgetMs: 40, perUrlMs: 5_000 }));
    expect(cut.size).toBe(2); // the two in flight were cut off; the rest never started
    for (const s of cut.values()) expect(s).toMatchObject({ status: null, observed: false });
  });
});
