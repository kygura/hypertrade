import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { OpportunityDetail } from "../../../shared/platform";
import { RejectDialog, TicketDialog } from "./Detail";

// Render-checks (react-dom/server, no jsdom): the copy and disabled states of the dialogs the coin page's SETUP block opens.

const detail = (over: Partial<OpportunityDetail["ticket"]> = {}): OpportunityDetail => ({
  opportunity: {
    id: "00000000-0000-4000-8000-000000000001", coin: "HYPE", direction: "long", setupKind: "oi-accel", tradeType: "directional", status: "ready",
    score: 0.82, scoreVersion: "v1", netEdgeBps: 38, grossEdgeBps: 62, edgeBasis: "unvalidated", costs: { feeBps: 4.5, slippageBps: 11, fundingBps: 4, absorbableUsd: 84000 },
    tags: [], liquidityTier: 1, regime: "trend", invalidation: "close below 39.9", entryPx: 42.18, stopPx: 39.9, targetPx: 45, invalidationPx: 39.9,
    createdAt: "2026-10-16T00:00:00Z", updatedAt: "2026-10-16T00:00:00Z", statusChangedAt: "2026-10-16T00:00:00Z", snoozedUntil: null, dedupeKey: "HYPE|long|oi-accel",
  },
  signals: [], bearCase: null, stats: null, evidence: "ledger 24h: n 0 · 0 clusters · edge unvalidated", risk: null,
  ticket: { side: "long", entryPx: 42.18, stopPx: 39.9, targetPx: 45, sizeUsd: 1500, sizeSource: "governor", ...over },
  canApprove: true, approveBlockedReason: null,
});
const noop = () => {};
const confirmBtn = (html: string) => (html.match(/<button[^>]*>(?:(?!<\/button>).)*CONFIRM(?:(?!<\/button>).)*<\/button>/g) ?? []).at(-1) ?? "";

describe("TicketDialog", () => {
  test("venue title, governor size, confirm enabled", () => {
    const html = renderToStaticMarkup(<TicketDialog detail={detail()} venue="paper" busy={false} error={null} stale={null} onConfirm={noop} onCancel={noop} />);
    expect(html).toContain("APPROVE — PAPER");
    expect(html).toContain("$1,500.00");
    expect(confirmBtn(html)).not.toContain('disabled=""');
  });
  test("no governor size → `size unavailable`, confirm disabled", () => {
    const html = renderToStaticMarkup(<TicketDialog detail={detail({ sizeUsd: null })} venue="testnet" busy={false} error={null} stale={null} onConfirm={noop} onCancel={noop} />);
    expect(html).toContain("APPROVE — TESTNET");
    expect(html).toContain("size unavailable");
    expect(confirmBtn(html)).toContain('disabled=""');
  });
  test("409 stale_feed: server string verbatim, confirm disabled, RETRY offered", () => {
    const html = renderToStaticMarkup(<TicketDialog detail={detail()} venue="paper" busy={false} error={null} stale="stale_feed: HYPE mid 41s old" onConfirm={noop} onCancel={noop} />);
    expect(html).toContain("stale_feed: HYPE mid 41s old");
    expect(html).toContain("RETRY");
    expect(confirmBtn(html)).toContain('disabled=""');
  });
});

test("RejectDialog: confirm disabled while the reason is blank", () => {
  const html = renderToStaticMarkup(<RejectDialog busy={false} error={null} onConfirm={noop} onCancel={noop} />);
  expect(html).toContain("REASON");
  expect(confirmBtn(html)).toContain('disabled=""');
});
