import { lookup as dnsLookup } from "node:dns/promises";
import { HttpsUrlSchema } from "../../shared/intel.js";
import { isNonPublicIp, pinnedHttpsFetch, type LookupFn, type PinnedFetchFn } from "../intel/docwatch.js";

// "URL actually seen" (docs/THESIS.md): at revise time the server GETs each submitted web evidence URL itself and a
// source is `observed` only when that fetch got a 2xx page. The SSRF guard is docwatch's (isNonPublicIp, the pinned
// node:https transport): every hop must be a public https URL on the default port whose host resolves only to public
// addresses, redirects are followed by hand (at most 3, each re-checked), and the socket connects only to the vetted
// addresses. Bounded per URL, per batch and in bytes read. A failure only leaves observed false: it never refuses a revision.

export const URL_CHECK = { perUrlMs: 5_000, budgetMs: 12_000, concurrency: 4, maxBytes: 4 * 1024, maxRedirects: 3 } as const;
/** A page a person could have read: HTML, PDF or plain text. */
const SEEN_TYPES = ["text/html", "application/xhtml+xml", "application/pdf", "text/plain"];

export interface UrlSeen {
  /** The final hop's HTTP status; null when refused, timed out or unreachable. */
  status: number | null;
  observed: boolean;
  /** ISO time the check finished. */
  at: string;
  /** Why it does not count, for logs and tests. */
  reason?: string;
}

export interface UrlCheckDeps {
  now(): Date;
  fetch?: PinnedFetchFn;
  lookup?: LookupFn;
  perUrlMs?: number;
  budgetMs?: number;
  concurrency?: number;
}

const defaultLookup: LookupFn = (host) => dnsLookup(host, { all: true, verbatim: true });

/** Pure: why `url` may not be fetched (null when it may). https, a public hostname (HttpsUrlSchema) and the default port only. */
export function urlRefusal(url: string): string | null {
  if (!HttpsUrlSchema.safeParse(url).success) return "not a public https url";
  return new URL(url).port ? "non-default port" : null;
}

/** Pure: why a host's resolved addresses may not be connected to (null when all are public). */
export function addressRefusal(addrs: readonly { address: string }[]): string | null {
  if (!addrs.length) return "host does not resolve";
  const bad = addrs.find((a) => isNonPublicIp(a.address));
  return bad ? `resolves to a non-public address (${bad.address})` : null;
}

/** Pure: does a final response count as seen? 2xx with an HTML, PDF or text content type. */
export function countsAsSeen(status: number, contentType: string | null): boolean {
  const type = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  return status >= 200 && status < 300 && SEEN_TYPES.includes(type);
}

/** Rejects when `signal` aborts first (DNS lookups take no signal). */
function untilAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** Reads at most `max` bytes of the body, then drops the rest. */
async function drain(res: Response, max: number): Promise<void> {
  if (!res.body) return;
  const reader = res.body.getReader();
  try {
    for (let n = 0; n < max; ) {
      const { done, value } = await reader.read();
      if (done) return;
      n += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** GETs one URL under the SSRF guard. Never throws: every failure is `{status: null | code, observed: false}`. */
export async function checkUrl(url: string, deps: UrlCheckDeps, outer?: AbortSignal): Promise<UrlSeen> {
  const timeout = AbortSignal.timeout(deps.perUrlMs ?? URL_CHECK.perUrlMs);
  const signal = outer ? AbortSignal.any([outer, timeout]) : timeout;
  const f = deps.fetch ?? pinnedHttpsFetch;
  const lookup = deps.lookup ?? defaultLookup;
  const done = (status: number | null, observed: boolean, reason?: string): UrlSeen => ({ status, observed, at: deps.now().toISOString(), ...(reason ? { reason } : {}) });
  let current = url;
  try {
    for (let hop = 0; ; hop++) {
      const pre = hop ? "redirect: " : "";
      const bad = urlRefusal(current);
      if (bad) return done(null, false, pre + bad);
      const addrs = await untilAbort(lookup(new URL(current).hostname.replace(/\.+$/, "")), signal);
      const badAddr = addressRefusal(addrs);
      if (badAddr) return done(null, false, pre + badAddr);
      const res = await f(current, { redirect: "manual", signal, headers: { accept: SEEN_TYPES.join(", "), "user-agent": "hypertrade-urlcheck/1" } }, addrs);
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!loc) return done(res.status, false, "redirect without location");
        if (hop >= URL_CHECK.maxRedirects) return done(res.status, false, "too many redirects");
        current = new URL(loc, current).toString();
        continue;
      }
      const seen = countsAsSeen(res.status, res.headers.get("content-type"));
      if (seen) await untilAbort(drain(res, URL_CHECK.maxBytes), signal);
      else await res.body?.cancel().catch(() => {});
      return done(res.status, seen, seen ? undefined : `HTTP ${res.status} ${res.headers.get("content-type") ?? ""}`.trim());
    }
  } catch (e) {
    return done(null, false, signal.aborted ? "timed out" : e instanceof Error ? e.message : String(e));
  }
}

/**
 * Checks each distinct URL, `concurrency` at a time, within one `budgetMs` for the batch. A URL not started before the
 * budget ran out is left out of the map (unchecked); one cut off mid-fetch is `{status: null, observed: false}`.
 */
export async function checkUrls(urls: readonly string[], deps: UrlCheckDeps): Promise<Map<string, UrlSeen>> {
  const queue = [...new Set(urls)];
  const out = new Map<string, UrlSeen>();
  const budget = AbortSignal.timeout(deps.budgetMs ?? URL_CHECK.budgetMs);
  const worker = async () => {
    for (let u = queue.shift(); u !== undefined && !budget.aborted; u = queue.shift()) out.set(u, await checkUrl(u, deps, budget));
  };
  await Promise.all(Array.from({ length: Math.min(deps.concurrency ?? URL_CHECK.concurrency, queue.length) }, worker));
  return out;
}
