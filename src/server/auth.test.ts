import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { app } from "../../api/index.js";
import { guestPath, login, requireAuth, signSession, verifySession } from "./auth.js";

// Read at call time by auth.ts, so setting them after import is safe.
process.env.SESSION_SECRET = "test-session-secret";
process.env.APP_PASSWORD = "correct-horse";
process.env.CRON_TOKEN = "cron-token-abc";

/** Mirrors api/index.ts wiring, plus routes that do not exist there yet. */
const testApp = new Hono({ strict: false }).basePath("/api");
testApp.use("*", requireAuth);
testApp.get("/health", (c) => c.json({ ok: true }));
testApp.get("/branches", (c) => c.json({ protected: true }));
testApp.post("/branches", (c) => c.json({ wrote: true }));
testApp.post("/cron/collect", (c) => c.json({ collected: true }));
testApp.all("/engine/status", (c) => c.json({ proxied: true }));
for (const p of ["/lab", "/lab/tools", "/mcp", "/mcp/x", "/labx", "/mcpfoo", "/labx/tools"]) {
  testApp.all(p, (c) => c.json({ reached: p }));
}
for (const p of ["/metrics/summary", "/sectors", "/marketstate", "/metricsx", "/sectorsfoo", "/marketstatex", "/intel", "/intel/positions", "/intelx/positions", "/research/board", "/research/study", "/research/studyx", "/radar"]) {
  testApp.all(p, (c) => c.json({ reached: p }));
}
const MOVES_READS = ["/queue", "/moves", "/moves/triage", "/moves/SOL", "/moves/records", "/moves/records/stats"];
const MOVES_WRITES = [
  "/moves/SOL/investigate", "/moves/triage/2026-11-11:SOL/dismiss", "/queue/x/dismiss", "/moves/SOL/proposalx", "/moves/SOL/proposal/x",
  "/platform/opportunities/o1/approve", "/platform/opportunities/o1/reject", "/desk/proposals/p1/approve", "/desk/exit", "/desk/kill", "/desk/approval", "/desk/settings",
];
for (const p of [...MOVES_READS, ...MOVES_WRITES, "/moves/SOL/proposal", "/movesx", "/queuex"]) testApp.all(p, (c) => c.json({ reached: p }));
for (const p of ["/extremes", "/extremes/calibration", "/extremes/verdict", "/extremes/verdictx", "/extremes/x", "/extremesx"]) testApp.all(p, (c) => c.json({ reached: p }));
for (const p of ["/thesis", "/thesis/asset/ETH", "/thesis/asset/ETH/revise", "/thesis/theme/eth-etf/revise", "/thesis/asset/ETH/revisex", "/thesis/other/ETH/revise", "/thesis/t1/close", "/thesisx"]) testApp.all(p, (c) => c.json({ reached: p }));
/** An extremes take's opportunity (extremes/opportunity.ts): approved only with the operator's cookie. */
const TAKE_APPROVE = "/platform/opportunities/00000000-0000-4000-8000-000000000001/approve";
testApp.all(TAKE_APPROVE, (c) => c.json({ reached: TAKE_APPROVE }));

describe("session token", () => {
  test("signs and verifies a roundtrip", () => {
    const token = signSession();
    expect(token).toBeString();
    expect(token).toMatch(/^\d+\.[A-Za-z0-9_-]+$/);
    expect(verifySession(token)).toBe(true);
  });

  test("rejects a tampered signature", () => {
    const token = signSession()!;
    const [exp, sig] = token.split(".");
    expect(verifySession(`${exp}.${sig.slice(0, -1)}X`)).toBe(false);
  });

  test("rejects a tampered expiry (signature no longer matches)", () => {
    const token = signSession()!;
    const sig = token.split(".")[1];
    expect(verifySession(`${Date.now() + 9_000_000}.${sig}`)).toBe(false);
  });

  test("rejects an expired token even with a valid signature", () => {
    const expired = signSession(Date.now() - 1000)!;
    expect(verifySession(expired)).toBe(false);
  });

  test("rejects malformed and empty tokens", () => {
    for (const bad of ["", "nodot", ".sig", "abc.sig", undefined]) {
      expect(verifySession(bad)).toBe(false);
    }
  });

  test("fails closed when SESSION_SECRET is unset", () => {
    const token = signSession()!;
    const secret = process.env.SESSION_SECRET;
    delete process.env.SESSION_SECRET;
    try {
      expect(signSession()).toBeNull();
      expect(verifySession(token)).toBe(false);
    } finally {
      process.env.SESSION_SECRET = secret;
    }
  });
});

describe("login()", () => {
  test("accepts the configured password and rejects others", () => {
    expect(login("correct-horse")).toBe(true);
    expect(login("wrong")).toBe(false);
    expect(login("")).toBe(false);
  });

  test("fails closed when APP_PASSWORD is unset", () => {
    const password = process.env.APP_PASSWORD;
    delete process.env.APP_PASSWORD;
    try {
      expect(login("correct-horse")).toBe(false);
    } finally {
      process.env.APP_PASSWORD = password;
    }
  });
});

async function postLogin(password: unknown, headers: Record<string, string> = {}) {
  return app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ password }),
  });
}

describe("POST /api/auth/login", () => {
  test("sets a hardened session cookie on success", async () => {
    const res = await postLogin("correct-horse");
    expect(res.status).toBe(200);

    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toStartWith("ht_session=");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/");
    expect(verifySession(decodeURIComponent(cookie.split(";")[0].split("=")[1]))).toBe(true);
  });

  test("marks the cookie Secure behind TLS termination", async () => {
    const res = await postLogin("correct-horse", { "x-forwarded-proto": "https" });
    expect(res.headers.get("set-cookie")).toContain("Secure");
  });

  test("401s on a wrong password with no cookie", async () => {
    const res = await postLogin("nope");
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  test("400s on an invalid body", async () => {
    expect((await postLogin(123)).status).toBe(400);
    const noJson = await app.request("/api/auth/login", { method: "POST" });
    expect(noJson.status).toBe(400);
  });

  test("logout clears the cookie without a session", async () => {
    const res = await app.request("/api/auth/logout", { method: "POST" });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
  });
});

describe("requireAuth gate", () => {
  test("leaves /api/health open", async () => {
    expect((await testApp.request("/api/health")).status).toBe(200);
  });

  test("401s a protected route without a cookie", async () => {
    const res = await testApp.request("/api/branches");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  test("401s a protected route with a tampered cookie", async () => {
    const res = await testApp.request("/api/branches", {
      headers: { cookie: `ht_session=${Date.now() + 1000}.deadbeef` },
    });
    expect(res.status).toBe(401);
  });

  test("200s a protected route with a valid cookie from the login flow", async () => {
    const cookie = (await postLogin("correct-horse")).headers.get("set-cookie")!.split(";")[0];
    const res = await testApp.request("/api/branches", { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ protected: true });
  });
});

describe("requireCronToken gate", () => {
  const collect = (headers: Record<string, string> = {}) =>
    testApp.request("/api/cron/collect", { method: "POST", headers });

  test("accepts the matching token", async () => {
    expect((await collect({ "x-cron-token": "cron-token-abc" })).status).toBe(200);
  });

  test("401s on a missing or wrong token", async () => {
    expect((await collect()).status).toBe(401);
    expect((await collect({ "x-cron-token": "wrong" })).status).toBe(401);
    expect((await collect({ "x-cron-token": "cron-token-abcd" })).status).toBe(401);
  });

  test("a valid session cookie does not open the cron route", async () => {
    const cookie = (await postLogin("correct-horse")).headers.get("set-cookie")!.split(";")[0];
    expect((await collect({ cookie })).status).toBe(401);
  });

  test("accepts Vercel Cron's bearer CRON_SECRET, not CRON_TOKEN as a bearer", async () => {
    process.env.CRON_SECRET = "vercel-secret";
    try {
      expect((await collect({ authorization: "Bearer vercel-secret" })).status).toBe(200);
      expect((await collect({ authorization: "Bearer cron-token-abc" })).status).toBe(401);
      expect((await collect({ authorization: "vercel-secret" })).status).toBe(401);
    } finally {
      delete process.env.CRON_SECRET;
    }
    expect((await collect({ authorization: "Bearer vercel-secret" })).status).toBe(401);
  });

  test("fails closed when CRON_TOKEN is unset", async () => {
    const token = process.env.CRON_TOKEN;
    delete process.env.CRON_TOKEN;
    try {
      expect((await collect({ "x-cron-token": "cron-token-abc" })).status).toBe(401);
    } finally {
      process.env.CRON_TOKEN = token;
    }
  });
});

describe("lab bearer (LAB_API_TOKEN)", () => {
  const req = (path: string, headers: Record<string, string> = {}, method = "GET") =>
    testApp.request(`/api${path}`, { method, headers });
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
  const withTokens = async (value: string | undefined, fn: () => Promise<void>) => {
    const prev = process.env.LAB_API_TOKEN;
    if (value === undefined) delete process.env.LAB_API_TOKEN;
    else process.env.LAB_API_TOKEN = value;
    try {
      await fn();
    } finally {
      if (prev === undefined) delete process.env.LAB_API_TOKEN;
      else process.env.LAB_API_TOKEN = prev;
    }
  };

  test("any listed token opens /lab, /lab/*, /mcp and /mcp/*", () =>
    withTokens(" tok-one , tok-two ", async () => {
      for (const path of ["/lab", "/lab/tools", "/mcp", "/mcp/x"]) {
        expect((await req(path, bearer("tok-one"))).status).toBe(200);
        expect((await req(path, bearer("tok-two"), "POST")).status).toBe(200);
      }
      expect((await req("/lab/tools", { authorization: "bearer tok-two" })).status).toBe(200);
    }));

  test("wrong, partial, padded-list or malformed tokens are rejected", () =>
    withTokens("tok-one,tok-two", async () => {
      for (const auth of ["Bearer wrong", "Bearer tok-on", "Bearer tok-one,tok-two", "Bearer ", "tok-one", "Basic tok-one", "Bearer tok-one extra"]) {
        expect((await req("/lab/tools", { authorization: auth })).status).toBe(401);
      }
    }));

  test("a valid token grants nothing outside the lab and read paths", () =>
    withTokens("tok-one", async () => {
      expect((await req("/branches", bearer("tok-one"))).status).toBe(401);
      expect((await req("/cron/collect", bearer("tok-one"), "POST")).status).toBe(401);
    }));

  test("prefix look-alikes are not lab or read paths", () =>
    withTokens("tok-one", async () => {
      for (const path of ["/labx", "/mcpfoo", "/labx/tools", "/metricsx", "/sectorsfoo", "/marketstatex", "/intelx/positions"]) {
        expect((await req(path, bearer("tok-one"))).status).toBe(401);
      }
    }));

  test("the bearer also opens GET /metrics, /sectors, /marketstate and /intel", () =>
    withTokens("tok-one", async () => {
      for (const path of ["/metrics/summary", "/sectors", "/marketstate", "/intel", "/intel/positions"]) {
        expect((await req(path, bearer("tok-one"))).status).toBe(200);
        expect((await req(path, bearer("tok-two"))).status).toBe(401); // not a configured token
      }
    }));

  test("the bearer does not open those paths on a non-GET method", () =>
    withTokens("tok-one", async () => {
      for (const path of ["/metrics/summary", "/sectors", "/marketstate"]) {
        expect((await req(path, bearer("tok-one"), "POST")).status).toBe(401);
      }
      // Intel writes (positions, orders, briefs, watches) stay cookie-only.
      for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
        expect((await req("/intel/positions", bearer("tok-one"), method)).status).toBe(401);
      }
      // the cookie still works on any method there
      const cookie = (await postLogin("correct-horse")).headers.get("set-cookie")!.split(";")[0];
      expect((await req("/metrics/summary", { cookie }, "POST")).status).toBe(200);
    }));

  test("research: the bearer reads GET /research/* and /radar, and runs POST /research/study like a Lab tool", () =>
    withTokens("tok-one", async () => {
      for (const path of ["/research/board", "/radar"]) {
        expect((await req(path, bearer("tok-one"))).status).toBe(200);
        expect((await req(path, bearer("tok-one"), "POST")).status).toBe(401);
      }
      expect((await req("/research/study", bearer("tok-one"), "POST")).status).toBe(200);
      expect((await req("/research/study", bearer("wrong"), "POST")).status).toBe(401);
      expect((await req("/research/studyx", bearer("tok-one"), "POST")).status).toBe(401);
    }));

  test("moves: the bearer reads the queue, triage, detail and records, and posts a proposal, nothing else", () =>
    withTokens("tok-one", async () => {
      for (const path of MOVES_READS) {
        expect((await req(path, bearer("tok-one"))).status).toBe(200);
        expect((await req(path, bearer("wrong"))).status).toBe(401);
      }
      expect((await req("/moves/SOL/proposal", bearer("tok-one"), "POST")).status).toBe(200);
      expect((await req("/moves/SOL/proposal", bearer("wrong"), "POST")).status).toBe(401);
      for (const method of ["PUT", "DELETE", "PATCH"]) expect((await req("/moves/SOL/proposal", bearer("tok-one"), method)).status).toBe(401);
      // No other write opens: dismiss, investigate, approve, orders and the desk stay cookie-only.
      for (const path of MOVES_WRITES) {
        for (const method of ["POST", "PUT"]) expect({ path, method, status: (await req(path, bearer("tok-one"), method)).status }).toEqual({ path, method, status: 401 });
      }
      for (const path of ["/movesx", "/queuex"]) expect((await req(path, bearer("tok-one"))).status).toBe(401);
      const cookie = (await postLogin("correct-horse")).headers.get("set-cookie")!.split(";")[0];
      expect((await req("/moves/SOL/proposal", { cookie }, "POST")).status).toBe(200);
      expect((await req("/moves/SOL/investigate", { cookie }, "POST")).status).toBe(200);
    }));

  test("extremes: the bearer reads the list and posts a verdict, nothing else", () =>
    withTokens("tok-one", async () => {
      expect((await req("/extremes", bearer("tok-one"))).status).toBe(200);
      expect((await req("/extremes", bearer("wrong"))).status).toBe(401);
      expect((await req("/extremes/calibration", bearer("tok-one"))).status).toBe(200);
      expect((await req("/extremes/calibration", bearer("wrong"))).status).toBe(401);
      expect((await req("/extremes/calibration", bearer("tok-one"), "POST")).status).toBe(401);
      expect((await req("/extremes/verdict", bearer("tok-one"), "POST")).status).toBe(200);
      expect((await req("/extremes/verdict", bearer("wrong"), "POST")).status).toBe(401);
      expect((await req("/extremes/verdict", {}, "POST")).status).toBe(401);
      for (const method of ["PUT", "DELETE", "PATCH"]) expect((await req("/extremes/verdict", bearer("tok-one"), method)).status).toBe(401);
      for (const path of ["/extremes", "/extremes/verdictx", "/extremes/x"]) expect((await req(path, bearer("tok-one"), "POST")).status).toBe(401);
      expect((await req("/extremesx", bearer("tok-one"))).status).toBe(401);
    }));

  test("thesis: the bearer reads and posts a revision, nothing else (close is the operator's)", () =>
    withTokens("tok-one", async () => {
      expect((await req("/thesis", bearer("tok-one"))).status).toBe(200);
      expect((await req("/thesis/asset/ETH", bearer("tok-one"))).status).toBe(200);
      expect((await req("/thesis", bearer("wrong"))).status).toBe(401);
      expect((await req("/thesis/asset/ETH/revise", bearer("tok-one"), "POST")).status).toBe(200);
      expect((await req("/thesis/theme/eth-etf/revise", bearer("tok-one"), "POST")).status).toBe(200);
      expect((await req("/thesis/asset/ETH/revise", bearer("wrong"), "POST")).status).toBe(401);
      expect((await req("/thesis/asset/ETH/revise", {}, "POST")).status).toBe(401);
      for (const method of ["PUT", "DELETE", "PATCH"]) expect((await req("/thesis/asset/ETH/revise", bearer("tok-one"), method)).status).toBe(401);
      for (const path of ["/thesis/t1/close", "/thesis/asset/ETH/revisex", "/thesis/other/ETH/revise", "/thesis"]) expect((await req(path, bearer("tok-one"), "POST")).status).toBe(401);
      expect((await req("/thesisx", bearer("tok-one"))).status).toBe(401);
      const cookie = (await postLogin("correct-horse")).headers.get("set-cookie")!.split(";")[0];
      expect((await req("/thesis/t1/close", { cookie }, "POST")).status).toBe(200);
    }));

  test("extremes: the research bearer cannot approve the opportunity a take becomes; the cookie can", () =>
    withTokens("tok-one", async () => {
      for (const method of ["POST", "PUT", "PATCH"]) expect({ method, status: (await req(TAKE_APPROVE, bearer("tok-one"), method)).status }).toEqual({ method, status: 401 });
      const cookie = (await postLogin("correct-horse")).headers.get("set-cookie")!.split(";")[0];
      expect((await req(TAKE_APPROVE, { cookie }, "POST")).status).toBe(200);
    }));

  test("empty entries never match an empty or blank bearer", () =>
    withTokens(" , ,,", async () => {
      expect((await req("/lab/tools", { authorization: "Bearer " })).status).toBe(401);
      expect((await req("/lab/tools", { authorization: "Bearer  " })).status).toBe(401);
      expect((await req("/lab/tools", bearer(","))).status).toBe(401);
    }));

  test("unset LAB_API_TOKEN disables bearer; the cookie still works", () =>
    withTokens(undefined, async () => {
      expect((await req("/lab/tools", bearer("undefined"))).status).toBe(401);
      expect((await req("/lab/tools", bearer(""))).status).toBe(401);
      const cookie = (await postLogin("correct-horse")).headers.get("set-cookie")!.split(";")[0];
      expect((await req("/lab/tools", { cookie })).status).toBe(200);
      expect((await req("/mcp", { cookie }, "POST")).status).toBe(200);
    }));

  test("cookie works alongside configured tokens, even with a wrong bearer", () =>
    withTokens("tok-one", async () => {
      const cookie = (await postLogin("correct-horse")).headers.get("set-cookie")!.split(";")[0];
      expect((await req("/lab/tools", { cookie, ...bearer("wrong") })).status).toBe(200);
    }));

  test("/mcp 401s carry WWW-Authenticate: Bearer", () =>
    withTokens("tok-one", async () => {
      const res = await req("/mcp", bearer("wrong"), "POST");
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe("Bearer");
      expect(await res.json()).toEqual({ error: "unauthorized" });
      expect((await req("/lab/tools")).status).toBe(401);
    }));
});

describe("PUBLIC_MODE guest access", () => {
  const withPublic = async (value: string | undefined, fn: () => Promise<void>) => {
    const prev = process.env.PUBLIC_MODE;
    if (value === undefined) delete process.env.PUBLIC_MODE;
    else process.env.PUBLIC_MODE = value;
    try {
      await fn();
    } finally {
      if (prev === undefined) delete process.env.PUBLIC_MODE;
      else process.env.PUBLIC_MODE = prev;
    }
  };
  const req = (path: string, method = "GET", headers: Record<string, string> = {}) =>
    testApp.request(`/api${path}`, { method, headers });

  test("off by default and for any value but 1/true", async () => {
    for (const v of [undefined, "", "0", "false", "yes"]) {
      await withPublic(v, async () => {
        expect((await req("/branches")).status).toBe(401);
      });
    }
  });

  test("guests can GET and HEAD any read path", () =>
    withPublic("true", async () => {
      for (const path of ["/branches", "/metrics/summary", "/intel/positions", "/lab/tools"]) {
        expect((await req(path)).status).toBe(200);
      }
      expect((await req("/branches", "HEAD")).status).toBe(200);
    }));

  test("guests read the research board but not the radar (LLM-written theses)", () =>
    withPublic("true", async () => {
      expect((await req("/research/board")).status).toBe(200);
      expect((await req("/radar")).status).toBe(401);
      expect((await req("/research/study", "POST")).status).toBe(401);
    }));

  test("percent-encoding, case or a malformed escape does not get a guest past the deny-list", () =>
    withPublic("1", async () => {
      // The router decodes these to /radar, /engine/status, /mcp and /mcp/x and would serve them.
      for (const path of ["/%72adar", "/%65ngine/status", "/%6dcp", "/%6Dcp/x", "/r%61dar", "/%72%61%64%61%72"]) {
        expect((await req(path)).status).toBe(401);
      }
      // Not routes at all once decoded as the router does, and never a 200 for a guest: double encoding, an encoded
      // slash, upper case, a broken escape.
      for (const path of ["/%2572adar", "/%252572adar", "/engine%2Fstatus", "/RADAR", "/Mcp/x", "/%zzradar", "/radar%", "/%E0%A4%A/radar"]) {
        expect((await req(path)).status).not.toBe(200);
      }
      expect(guestPath("/%2572adar")).toBe("/radar");
      expect(guestPath("/engine%2Fstatus")).toBe("/engine/status");
      expect(guestPath("/%zzradar")).toBeNull();
      expect(guestPath("/%25252525radar")).toBeNull();
      // An encoded path that is not denied still reads, as its decoded form does.
      expect((await req("/%62ranches")).status).toBe(200);
      // The owner's cookie still reaches the radar, encoded or not.
      const cookie = { cookie: `ht_session=${signSession()}` };
      expect((await req("/radar", "GET", cookie)).status).toBe(200);
      expect((await req("/%72adar", "GET", cookie)).status).toBe(200);
    }));

  test("the gate matches the decoded path for every rule, not only the guest one", async () => {
    // Without PUBLIC_MODE: an encoded cron path needs the cron token, and an encoded health path stays public.
    expect((await req("/cron/%63ollect", "POST", { cookie: `ht_session=${signSession()}` })).status).toBe(401);
    expect((await req("/cron/%63ollect", "POST", { "x-cron-token": "cron-token-abc" })).status).toBe(200);
    expect((await req("/%68ealth")).status).toBe(200);
  });

  test("guests cannot write anywhere", () =>
    withPublic("1", async () => {
      for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
        expect((await req("/intel/positions", method)).status).toBe(401);
        expect((await req("/lab/tools", method)).status).toBe(401);
      }
      expect((await req("/branches", "POST")).status).toBe(401);
      expect((await req("/cron/collect", "POST")).status).toBe(401);
    }));

  test("guests never reach the engine or MCP proxies", () =>
    withPublic("1", async () => {
      expect((await req("/engine/status")).status).toBe(401);
      expect((await req("/mcp")).status).toBe(401);
    }));

  test("a session still writes in public mode", () =>
    withPublic("1", async () => {
      const cookie = (await postLogin("correct-horse")).headers.get("set-cookie")!.split(";")[0];
      expect((await req("/branches", "POST", { cookie })).status).toBe(200);
    }));

  test("/auth/me reports guest vs session", () =>
    withPublic("1", async () => {
      expect(await (await app.request("/api/auth/me")).json()).toEqual({ ok: true, guest: true });
      const cookie = (await postLogin("correct-horse")).headers.get("set-cookie")!.split(";")[0];
      expect(await (await app.request("/api/auth/me", { headers: { cookie } })).json()).toEqual({ ok: true, guest: false });
    }));
});
