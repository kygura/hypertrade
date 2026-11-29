import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { CoinIntel } from "./CoinIntel";

// The blocks carried over from the retired /asset/:coin page: events and exposure, as two panels.
describe("CoinIntel", () => {
  test("renders the EVENTS and EXPOSURE panels (loading state, no fetch under SSR)", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <CoinIntel coin="HYPE" now={Date.parse("2026-11-29T00:00:00Z")} />
      </MemoryRouter>,
    );
    expect(html).toContain("EVENTS · 7D");
    expect(html).toContain("EXPOSURE");
  });
});
