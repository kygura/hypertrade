import { describe, expect, test } from "bun:test";
import type { UrlChecker } from "../thesis/service.js";
import { MemoryThesisStore } from "../thesis/store-memory.js";
import { labRegistry } from "./lab.js";
import { handleJsonRpc } from "./server.js";
import { thesisTools } from "./thesis.js";
import { ToolInputError, type ToolContext } from "./types.js";

const ctx: ToolContext = { source: "mcp" };
const NOW = new Date("2026-11-20T12:00:00.000Z");
/** No network in tests: the default checker would fetch the URL. */
const noCheck: UrlChecker = async () => new Map();
const tools = (check: UrlChecker = noCheck) => {
  const store = new MemoryThesisStore();
  const t = Object.fromEntries(thesisTools(() => store, () => NOW, check).map((d) => [d.name, d]));
  return { store, run: (name: string, args: unknown) => t[name]!.run(args, ctx) as Promise<any> };
};
const inv = { kind: "invalidation", text: "ETH under 2000", check: { kind: "price_vs_level", asset: "ETH", op: "<", level: 2000 } };
const rev = (over: Record<string, unknown> = {}) => ({ kind: "asset", key: "ETH", stance: "long", summary: "s", reason: "r", addClaims: [inv], evidence: [{ claimRef: 0, polarity: "confirms", source: { url: "https://example.com/a", title: "A", observed: true } }], ...over });

describe("thesis MCP tools", () => {
  test("registered on the lab registry with object schemas", () => {
    const names = labRegistry().tools.map((t) => t.name);
    for (const n of ["thesis_read", "thesis_list", "thesis_revise"]) expect(names).toContain(n);
  });

  test("revise → read → list round trip; author is agent and observed is forced false", async () => {
    const { run } = tools();
    const r = await run("thesis_revise", rev());
    expect(r).toMatchObject({ created: true, revision: { rev: 1, author: "agent" } });
    const mem = await run("thesis_read", { kind: "asset", key: "ETH" });
    expect(mem.claims).toHaveLength(1);
    expect(mem.evidence[0].source.observed).toBe(false);
    const { items } = await run("thesis_list", { status: "open" });
    expect(items).toHaveLength(1);
    expect(items[0].head.rev).toBe(1);
  });

  test("bad input and ledger refusals are ToolInputErrors, nothing written", async () => {
    const { run, store } = tools();
    await expect(run("thesis_read", { kind: "asset", key: "ETH" })).rejects.toBeInstanceOf(ToolInputError);
    await expect(run("thesis_read", { kind: "pair", key: "ETH" })).rejects.toBeInstanceOf(ToolInputError);
    await expect(run("thesis_revise", rev({ stance: "up" }))).rejects.toThrow(/stance/);
    await expect(run("thesis_revise", rev({ addClaims: [] }))).rejects.toThrow(/no_invalidation/);
    await expect(run("thesis_revise", rev({ nope: 1 }))).rejects.toThrow(/unknown argument/);
    await expect(run("thesis_list", { status: "x" })).rejects.toBeInstanceOf(ToolInputError);
    expect(await store.list()).toEqual([]);
  });

  test("a refused revision fetches no URL", async () => {
    const fetched: string[] = [];
    const { run, store } = tools(async (u) => (fetched.push(...u), new Map()));
    await expect(run("thesis_revise", rev({ addClaims: [{ ...inv, kind: "claim" }] }))).rejects.toThrow(/no_invalidation/);
    await expect(run("thesis_revise", rev({ evidence: [{ claimRef: 3, polarity: "confirms", source: { url: "https://example.com/a", title: "A" } }] }))).rejects.toThrow(/bad_claim_ref/);
    await expect(run("thesis_revise", rev({ retireClaimIds: ["ghost"] }))).rejects.toThrow(/retire_not_live/);
    expect(fetched).toEqual([]);
    expect(await store.list()).toEqual([]);
  });

  test("a revise that lost a race is a ToolInputError naming the conflict, so the agent re-reads and retries", async () => {
    const { run, store } = tools();
    const both = await Promise.allSettled([run("thesis_revise", rev()), run("thesis_revise", rev({ key: "eth" }))]);
    const lost = both.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toBeInstanceOf(ToolInputError);
    expect(lost[0]!.reason.message).toMatch(/^conflict: .*re-read it and retry/);
    expect(await store.listOpen()).toHaveLength(1);
  });

  test("revise stamps observed from the server's own fetch, with status and time; a dead link still lands", async () => {
    const urls: string[][] = [];
    const check: UrlChecker = async (u) => {
      urls.push(u);
      return new Map([
        ["https://example.com/a", { status: 200, observed: true, at: NOW.toISOString() }],
        ["https://example.com/dead", { status: 404, observed: false, at: NOW.toISOString() }],
      ]);
    };
    const { run } = tools(check);
    const src = (url: string) => ({ claimRef: 0, polarity: "confirms", source: { url, title: url } });
    await run("thesis_revise", rev({ evidence: [src("https://example.com/a"), src("https://example.com/dead"), src("https://example.com/late")] }));
    expect(urls).toEqual([["https://example.com/a", "https://example.com/dead", "https://example.com/late"]]);
    const mem = await run("thesis_read", { kind: "asset", key: "ETH" });
    const by = Object.fromEntries(mem.evidence.map((e: any) => [e.source.url, e.source]));
    expect(by["https://example.com/a"]).toMatchObject({ observed: true, httpStatus: 200, checkedAt: NOW.toISOString() });
    expect(by["https://example.com/dead"]).toMatchObject({ observed: false, httpStatus: 404 });
    expect(by["https://example.com/late"].observed).toBe(false);
    expect(by["https://example.com/late"].httpStatus).toBeUndefined();
  });

  test("a submitted httpStatus or checkedAt is dropped, not trusted", async () => {
    const { run } = tools();
    await run("thesis_revise", rev({ evidence: [{ claimRef: 0, polarity: "confirms", source: { url: "https://example.com/a", title: "A", observed: true, httpStatus: 200, checkedAt: NOW.toISOString() } }] }));
    const src = (await run("thesis_read", { kind: "asset", key: "ETH" })).evidence[0].source;
    expect(src.observed).toBe(false);
    expect(src.httpStatus).toBeUndefined();
  });

  test("tools/call over JSON-RPC returns the structured result", async () => {
    const store = new MemoryThesisStore();
    const registry = { tools: thesisTools(() => store, () => NOW, noCheck), serverInfo: { name: "t", version: "1" } };
    const res = (await handleJsonRpc(registry, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "thesis_revise", arguments: rev() } }, ctx)) as any;
    expect(res.result.structuredContent.created).toBe(true);
  });
});
