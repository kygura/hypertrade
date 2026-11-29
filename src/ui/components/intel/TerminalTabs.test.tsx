import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { TerminalTabs, TERMINAL_TABS, isTerminalPath, terminalTabOf } from "./TerminalTabs";

// Render-check (react-dom/server, no jsdom), same approach as
// Segmented.test.tsx: path mapping plus markup and ARIA only.

describe("terminalTabOf / isTerminalPath", () => {
  test("every family route maps to its tab", () => {
    expect(terminalTabOf("/journal")).toBe("journal");
    expect(terminalTabOf("/order")).toBe("order");
    expect(terminalTabOf("/desk")).toBe("desk");
    expect(terminalTabOf("/journal/")).toBe("journal");
  });

  test("routes outside the family are not terminal paths", () => {
    for (const p of ["/", "/lab/search", "/overview", "/markets", "/markets/HYPE", "/deskx", "/journalx", "/orders", "/strategies", "/login", "/feed", "/terminal", "/asset/HYPE", "/watch", "/theses", "/query"]) {
      expect(terminalTabOf(p)).toBeNull();
      expect(isTerminalPath(p)).toBe(false);
    }
    for (const t of TERMINAL_TABS) expect(isTerminalPath(t.path)).toBe(true);
  });

  test("short labels stay within 4 chars (DESIGN-terminal §1.3 mobile fit)", () => {
    expect(TERMINAL_TABS.map((t) => t.short)).toEqual(["DESK", "ORDR", "JRNL"]);
    for (const t of TERMINAL_TABS) expect(String(t.short).length).toBeLessThanOrEqual(4);
  });
});

describe("TerminalTabs", () => {
  const render = (path: string) =>
    renderToStaticMarkup(
      <MemoryRouter initialEntries={[path]}>
        <TerminalTabs />
      </MemoryRouter>,
    );

  const btnsOf = (path: string) => render(path).match(/<button[^>]*>/g) ?? [];
  const checkedIdx = (path: string) => btnsOf(path).findIndex((b) => b.includes('aria-checked="true"'));

  test("sticky radiogroup with three segments, the current route checked", () => {
    const html = render("/journal");
    expect(html).toContain('aria-label="trade sections"');
    expect(html).toContain("sticky top-[var(--topbar-h)]");
    const btns = html.match(/<button[^>]*>/g) ?? [];
    expect(btns).toHaveLength(3);
    const checked = btns.filter((b) => b.includes('aria-checked="true"'));
    expect(checked).toHaveLength(1);
    expect(checked[0]).toContain('title="what my trades say"');
  });

  test("DESK, ORDER, JOURNAL on the row, each checking its own tab", () => {
    expect(TERMINAL_TABS.map((t) => t.label)).toEqual(["DESK", "ORDER", "JOURNAL"]);
    expect(checkedIdx("/desk")).toBe(0);
    expect(checkedIdx("/order")).toBe(1);
    expect(checkedIdx("/journal")).toBe(2);
  });
});
