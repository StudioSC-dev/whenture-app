import { expect, test } from "@playwright/test";

test.describe("the service worker registers in a real browser", () => {
  test("with service workers allowed, a reload is controlled by the worker", async ({
    browser,
    baseURL,
  }) => {
    const context = await browser.newContext({ serviceWorkers: "allow" });
    try {
      const page = await context.newPage();
      await page.goto(`${baseURL}/`);
      await page.evaluate(() => navigator.serviceWorker.ready);
      await page.reload();
      await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
      expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toContain(
        "/sw.js",
      );
    } finally {
      await context.close();
    }
  });
});
