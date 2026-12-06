import { expect, test, type Page } from "@playwright/test";

/**
 * Phase 1 smokes — one per surface, keyboard-driven where the surface is.
 * Runs with reduced motion (instant entrances/typing) against the dev server;
 * provider state resets on each page load.
 */

declare global {
  interface Window {
    __xaviourData?: {
      getCorrections(): Promise<unknown[]>;
      getSignals(): Promise<unknown[]>;
      toggleTidyItem(id: string): Promise<unknown>;
    };
  }
}

const goSpace = async (page: Page, n: number) => {
  await page.keyboard.press(`Meta+${n}`);
};

// The classic app lives at /classic since the vNext canvas took / (td62); a dev session (mock data, no Google account) opens it.
test.beforeEach(async ({ page }) => {
  const session = await page.request.get("/api/auth/dev-session");
  expect(session.ok()).toBeTruthy();
  await page.goto("/classic");
  await expect(page.locator("h1").first()).toContainText("3 decisions", { timeout: 60_000 }); // the first test pays the dev compile
});

test("Today: keyboard-only clear (Enter) — each resolved card LEAVES the deck, then the calm completed state", async ({ page }) => {
  const deck = page.locator("[aria-roledescription=carousel] article");
  await expect(deck).toHaveCount(3);
  await page.keyboard.press("Enter"); // decide Priya → brief transition → leaves
  await expect(page.locator("h1").first()).toContainText("2 decisions");
  await expect(deck).toHaveCount(2); // no resolved shell stays in the carousel
  await expect(page.getByRole("status")).toContainText("Undo");
  await page.keyboard.press("Enter"); // next card is already in focus
  await expect(page.locator("h1").first()).toContainText("One decision");
  await expect(deck).toHaveCount(1);
  await page.keyboard.press("Enter"); // last one
  await expect(page.locator("h1").first()).toContainText("You’re clear for today.");
  await expect(page.getByText("Xaviour is watching the rest.")).toBeVisible();
  await expect(page.getByText("Your attention is free again.")).toBeVisible();
  // Undo the last one within the reversible interval → it comes back, count updates.
  await page.getByRole("status").getByRole("button", { name: "Undo" }).click();
  await expect(page.locator("h1").first()).toContainText("One decision");
  await expect(deck).toHaveCount(1);
});

test("Today deck shortcuts stay in Today: Enter/arrows in another space never decide a card", async ({ page }) => {
  await goSpace(page, 2); // Review
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await goSpace(page, 1); // back to Today
  await expect(page.locator("h1").first()).toContainText("3 decisions");
  await expect(page.locator("[aria-roledescription=carousel] article")).toHaveCount(3);
});

test("Review: both verdicts empty the space and record corrections", async ({ page }) => {
  await goSpace(page, 2);
  await page.getByRole("button", { name: /Customer-safe PDF/ }).click();
  await page.getByRole("button", { name: /Executive-first version/ }).click();
  // Answered cards stay until the learn prompt is settled either way (explicit learning architecture).
  await page.getByRole("button", { name: "Just this one" }).first().click();
  await page.getByRole("button", { name: "Just this one" }).first().click();
  await expect(page.getByText("Nothing needs your judgement.").first()).toBeVisible();
  await expect(page.getByText("2", { exact: true }).first()).toBeVisible();
  const corrections = await page.evaluate(() => window.__xaviourData!.getCorrections());
  expect(corrections).toHaveLength(2);
});

test("Waiting: nudge approval queues through the provider", async ({ page }) => {
  await goSpace(page, 3);
  await expect(page.getByText("Someone owes you")).toBeVisible();
  await page.getByRole("button", { name: "View drafted nudge" }).click();
  await page.getByRole("button", { name: "Approve this nudge" }).click();
  await expect(page.getByText("Queued for delivery", { exact: false }).first()).toBeVisible();
});

test("People: selecting a person opens their detail with the latest thread", async ({ page }) => {
  await goSpace(page, 4);
  await page.getByRole("button", { name: /MW/ }).click();
  await expect(page.getByRole("heading", { name: "Marcus Webb" })).toBeVisible();
  // Provenance moved into the detail's fact chips (People redesign); the latest thread is always present.
  await expect(page.getByText("Recent", { exact: true }).first()).toBeVisible();
});

test("Tidy: undo restores items and drops the handled count", async ({ page }) => {
  await goSpace(page, 5);
  // The header chip is quiet ("Up to date"); the handled count lives in its popover.
  const chip = page.getByRole("button", { name: /Status: Up to date/ });
  const status = page.getByRole("dialog", { name: "Xaviour status" });
  await chip.click();
  await expect(status).toContainText("58 routine messages understood");
  await page.keyboard.press("Escape");
  // Recent quiet actions render newest-first: [calendar, follow-up, newsletters].
  await page.getByRole("button", { name: "Undo" }).nth(2).click();
  await chip.click();
  await expect(status).toContainText("24 routine messages understood");
});

test("Signals: three-stage disclosure; OTP absent until reveal; empty = no left edge", async ({
  page,
}) => {
  // masked by default — the code value must not exist anywhere in the DOM
  await expect(page.locator("body")).not.toContainText("731");
  await page.getByRole("button", { name: /login code/ }).click();
  await expect(page.getByText("Meridian Bank login code")).toBeVisible();
  await expect(page.locator("body")).not.toContainText("731");
  await page.getByRole("button", { name: "Reveal" }).click();
  await expect(page.getByText("731 546")).toBeVisible();
  // collapse stage: hide the rail via the edge handle
  await page.keyboard.press("Escape"); // close flyout first
  await page.getByRole("button", { name: "Hide live signals" }).click();
  // collapsed rail fades and leaves the pointer flow (opacity-0 still counts as
  // "visible" to Playwright, so assert the collapsed classes)
  await expect(page.locator('aside[aria-label="Live useful items"]')).toHaveClass(/opacity-0/);
  // empty signals → zero left-edge UI at all
  await page.evaluate(async () => {
    const d = window.__xaviourData!;
    d.getSignals = async () => [];
    await d.toggleTidyItem("t-promises");
    await d.toggleTidyItem("t-promises");
  });
  await expect(page.getByRole("button", { name: /live signals/ })).toHaveCount(0);
  await expect(page.getByText("Live now")).toHaveCount(0);
});

test("Calendar: edge panel opens and closes cleanly", async ({ page }) => {
  await page.getByRole("button", { name: "Open narrative calendar" }).first().click();
  await expect(page.getByText("Your Thursday, told straight.")).toBeVisible();
  await expect(page.getByText("Deep work — protected")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator('aside[aria-label="Narrative calendar"]')).toHaveAttribute(
    "aria-hidden",
    "true",
  );
});

test("Ask: ⌘K → @mention → exchange → decision block → Esc", async ({ page }) => {
  await page.keyboard.press("Meta+k");
  const overlay = page.locator('section[aria-label="Ask Xaviour"]');
  await expect(overlay).toHaveAttribute("aria-hidden", "false");
  await expect(overlay.getByText("Alexander")).toBeVisible(); // getUser identity
  const editor = overlay.locator("textarea");
  await editor.fill("tell @So");
  await overlay.getByRole("button", { name: /Sofia Marques/ }).click();
  await editor.press("End");
  await editor.pressSequentially("the deck lands tonight");
  await editor.press("Enter");
  await expect(overlay.getByText("Message prepared for Sofia")).toBeVisible();
  await overlay.getByRole("button", { name: "Confirm message" }).click();
  await expect(overlay.getByRole("button", { name: "Confirmed ✓" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(overlay).toHaveAttribute("aria-hidden", "true");
});
