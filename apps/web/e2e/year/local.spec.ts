import { expect, type Page, test } from "@playwright/test";
import { signIn, trackApiRequests } from "../helpers.ts";
import { localYear } from "./fixtures.ts";
import { expectSettled, json, rowNames, SCHEMES, snap } from "./support.ts";

const NON_LOCAL = ["Hong Kong", "Tokyo"];
const WITH_LOCAL = ["Coron", "Hong Kong", "Siargao", "Tokyo"];

function showLocal(page: Page) {
  return page.getByRole("switch", { name: "Show local" });
}

for (const scheme of SCHEMES) {
  test.describe(scheme, () => {
    test.use({ colorScheme: scheme });
    test("show local adds local destinations with one request per change", async ({
      page,
    }, testInfo) => {
      test.setTimeout(90_000);
      const requests = trackApiRequests(page);
      await page.route("**/v1/**", (route) => {
        const local = new URL(route.request().url()).searchParams.get("local") === "true";
        return route.fulfill(json(localYear(local)));
      });

      /** A fresh load of `url` (which drops the in-memory bearer), then sign-in. */
      const open = async (url: string) => {
        requests.length = 0;
        await page.goto(url);
        await signIn(page, "any-bearer");
      };

      // Off by default, one request with no query string.
      await open("/");
      await expect(page.getByTestId("year-grid")).toBeVisible();
      await expect(showLocal(page)).not.toBeChecked();
      expect(await rowNames(page)).toEqual(NON_LOCAL);
      await expectSettled(requests, 1, page);
      expect(requests[0]?.search).toBe("");
      await snap(page, testInfo, "local-off", scheme);

      // On: /?local=true and exactly one new request whose query is exactly local=true.
      await page.getByText("Show local", { exact: true }).click();
      await expect(page).toHaveURL(/\/\?local=true$/);
      await expect(showLocal(page)).toBeChecked();
      await expect.poll(() => rowNames(page)).toEqual(WITH_LOCAL);
      await expectSettled(requests, 2, page);
      expect(requests[1]?.pathname).toBe("/v1/year");
      expect(requests[1]?.search).toBe("?local=true");
      await snap(page, testInfo, "local-on", scheme);

      // Off again: / and one new request with no query string; the local rows are gone.
      await page.getByText("Show local", { exact: true }).click();
      await expect(page).toHaveURL(/\/$/);
      await expect(showLocal(page)).not.toBeChecked();
      await expect.poll(() => rowNames(page)).toEqual(NON_LOCAL);
      await expectSettled(requests, 3, page);
      expect(requests[2]?.pathname).toBe("/v1/year");
      expect(requests[2]?.search).toBe("");

      // Opened directly.
      await open("/?local=true");
      await expect(page.getByTestId("year-grid")).toBeVisible();
      await expect(showLocal(page)).toBeChecked();
      await expectSettled(requests, 1, page);
      expect(requests[0]?.search).toBe("?local=true");
      expect(await rowNames(page)).toEqual(WITH_LOCAL);
      await snap(page, testInfo, "local-direct", scheme);

      await open("/?local=false");
      await expect(page.getByTestId("year-grid")).toBeVisible();
      await expect(showLocal(page)).not.toBeChecked();
      await expectSettled(requests, 1, page);
      expect(requests[0]?.search).toBe("");
      await snap(page, testInfo, "local-false-direct", scheme);

      // An invalid value: the typed invalid_input state and no request.
      await open("/?local=yes");
      await expect(page.getByTestId("route-error")).toHaveAttribute(
        "data-error-kind",
        "invalid_input",
      );
      await expectSettled(requests, 0, page);
      await snap(page, testInfo, "local-invalid", scheme);

      // Other keys are ignored: the only API query is local=true.
      await open("/?local=true&from=1999-01");
      await expect(page.getByTestId("year-grid")).toBeVisible();
      await expect(showLocal(page)).toBeChecked();
      await expectSettled(requests, 1, page);
      expect([...(requests[0]?.searchParams ?? [])]).toEqual([["local", "true"]]);
      await snap(page, testInfo, "local-ignored-key", scheme);

      // A repeated key is invalid too.
      await open("/?local=true&local=false");
      await expect(page.getByTestId("route-error")).toHaveAttribute(
        "data-error-kind",
        "invalid_input",
      );
      await expectSettled(requests, 0, page);
      await snap(page, testInfo, "local-repeated", scheme);
    });
  });
}
