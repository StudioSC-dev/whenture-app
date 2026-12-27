import { expect, test } from "@playwright/test";
import { MONTH_URL, monthBody, signIn, signOut as signOutFromMenu } from "./helpers.ts";

test.describe("a new session never sees the previous session's data", () => {
  test("the earlier result is hidden while the new bearer's request is pending", async ({
    page,
  }) => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    await page.route("**/v1/**", async (route) => {
      calls += 1;
      if (calls === 1) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(monthBody),
        });
        return;
      }
      await gate;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...monthBody, days: [] }),
      });
    });
    await page.goto(MONTH_URL);
    await signIn(page, "bearer-a");
    await expect(page.getByTestId("month-days")).toHaveAttribute("data-day-count", "1");

    await signOutFromMenu(page);
    await signIn(page, "bearer-b");
    await expect.poll(() => calls).toBe(2);
    await expect(page.getByTestId("month-days")).toHaveCount(0);
    await expect(page.getByTestId("month-heading")).toHaveCount(0);

    release();
    await expect(page.getByTestId("month-days")).toHaveAttribute("data-day-count", "0");
  });

  test("an offline navigation makes its one request and shows the request error", async ({
    page,
    context,
  }) => {
    await page.route("**/v1/**", (route) => route.abort("internetdisconnected"));
    await page.goto(MONTH_URL);
    await context.setOffline(true);
    await signIn(page, "bearer-a");
    await expect(page.getByTestId("route-error")).toHaveAttribute(
      "data-error-kind",
      "request_error",
    );
  });
});
