import type { Page, Request } from "@playwright/test";
import {
  bookingsPath,
  changeIn,
  changesPath,
  endFields,
  exampleTrip,
  expect,
  isTripWrite,
  loseNextAnswer,
  newBooking,
  newStop,
  type OtherDevice,
  PHONE,
  test,
  trackWrites,
  tripPath,
  tryAgain,
} from "./support.ts";

test.use(PHONE);

const FLIGHT = "Manila to Tokyo";
const save = (page: Page) => page.getByRole("button", { name: "Save", exact: true });
const title = (page: Page) => page.getByRole("heading", { level: 1 });

/** What happened to the last save. The list of stops has an alert of its own, so the words pick it. */
const notice = (page: Page, text: string) => page.getByRole("alert").filter({ hasText: text });

/** A trip with one flight on it, opened on that flight. */
async function openFlight(page: Page, device: OtherDevice, status = "pending_confirm") {
  const id = await device.create(exampleTrip());
  const flight = newBooking(FLIGHT);
  await device.change(id, flight);
  if (status !== "pending_confirm") {
    await device.change(id, {
      type: "booking.update",
      bookingId: flight.id,
      status: status as "confirmed" | "cancelled",
    });
  }
  await page.goto(`/trips/${id}/bookings/${flight.id}`);
  await expect(title(page)).toHaveText(FLIGHT);
  return { id, bookingId: flight.id };
}

/** The smallest booking form, filled in. */
async function fillPass(page: Page, id: string): Promise<void> {
  await page.goto(`/trips/${id}/bookings/new?type=other&day=2027-10-05`);
  await page.getByLabel("Title").fill("Rail pass");
  await endFields(page, "Start").getByLabel("Time (optional)").fill("09:00");
  await page.getByLabel("Total price").fill("1,234.50");
}

/** What each lost answer is tried with: how to send it, and what it leaves. */
const SAVES = [
  { name: "Confirm", from: "pending_confirm", asks: false, leaves: "confirmed" },
  { name: "Restore", from: "cancelled", asks: false, leaves: "pending_confirm" },
  { name: "Cancel booking", from: "confirmed", asks: true, leaves: "cancelled" },
  { name: "Remove", from: "confirmed", asks: true, leaves: null },
] as const;

test.describe("the list, saving and roles", () => {
  test("a double tap on Save sends one request", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await fillPass(page, id);
    const release = Promise.withResolvers<void>();
    await page.route(changesPath(id), async (route) => {
      await release.promise;
      await route.continue();
    });
    const button = await save(page).elementHandle();
    await button?.dblclick();
    await expect(page.getByRole("button", { name: "Saving" })).toBeVisible();
    await button?.click({ force: true });
    await button?.press("Enter");
    release.resolve();
    await expect(title(page)).toHaveText("Rail pass");
    expect(writes).toHaveLength(1);
    expect(await device.bookings(id)).toHaveLength(1);
  });

  test("a double tap on Confirm sends one request", async ({ page, device }) => {
    const { id } = await openFlight(page, device);
    const writes = trackWrites(page);
    const release = Promise.withResolvers<void>();
    await page.route(changesPath(id), async (route) => {
      await release.promise;
      await route.continue();
    });
    const button = await page.getByRole("button", { name: "Confirm" }).elementHandle();
    await button?.dblclick();
    await expect(page.getByRole("button", { name: "Saving" })).toBeVisible();
    await button?.click({ force: true });
    await button?.press("Enter");
    release.resolve();
    await expect(page.getByRole("status")).toHaveText(`Confirmed ${FLIGHT}`);
    expect(writes).toHaveLength(1);
  });

  test("a form whose answer is lost is applied once", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await fillPass(page, id);
    const { applied } = await loseNextAnswer(page);
    await save(page).click();
    expect(await applied).toEqual({ status: 200, replayed: false });

    await expect(notice(page, "We can't tell if this was saved")).toBeVisible();
    await expect(
      page.getByRole("main").locator("input:enabled, select:enabled, textarea:enabled"),
    ).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Add an end" })).toBeDisabled();
    await expect(page.getByLabel("Title")).toHaveValue("Rail pass");
    await expect(page.getByLabel("Total price")).toHaveValue("1,234.50");
    await expect(endFields(page, "Start").getByLabel("Time (optional)")).toHaveValue("09:00");
    const bookingId = changeIn(writes[0]).id;
    expect((await device.bookings(id)).map((booking) => booking.id)).toEqual([bookingId]);

    expect(await tryAgain(page)).toEqual({ status: 200, replayed: "true" });
    await expect(title(page)).toHaveText("Rail pass");
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual(writes[0]);
    expect((await device.bookings(id)).map((booking) => booking.id)).toEqual([bookingId]);
  });

  for (const { name, from, asks, leaves } of SAVES) {
    test(`${name}, with its answer lost, is applied once`, async ({ page, device }) => {
      const { id, bookingId } = await openFlight(page, device, from);
      const writes = trackWrites(page);
      const { applied } = await loseNextAnswer(page);
      await page.getByRole("button", { name, exact: true }).click();
      if (asks) await page.getByRole("dialog").getByRole("button", { name, exact: true }).click();
      expect(await applied).toEqual({ status: 200, replayed: false });

      await expect(notice(page, "We can't tell if this was saved")).toBeVisible();
      // Only the two answers to that are left to tap.
      const scope = asks ? page.getByRole("dialog") : page.getByRole("main");
      await expect(scope.locator("button:enabled")).toHaveText(["Close", "Try again"]);
      const statuses = async () => (await device.bookings(id)).map(({ status }) => status);
      expect(await statuses()).toEqual(leaves === null ? [] : [leaves]);

      expect(await tryAgain(page)).toEqual({ status: 200, replayed: "true" });
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(title(page)).toHaveText(leaves === null ? "All bookings" : FLIGHT);
      await expect(page.getByRole("status")).toHaveText(
        `${{ Confirm: "Confirmed", Restore: "Restored", Remove: "Removed", "Cancel booking": "Cancelled" }[name]} ${FLIGHT}`,
      );
      expect(writes).toHaveLength(2);
      expect(writes[1]).toEqual(writes[0]);
      expect([changeIn(writes[0]).bookingId, changeIn(writes[0]).type]).toEqual([
        bookingId,
        leaves === null ? "booking.remove" : "booking.update",
      ]);
      expect(await statuses()).toEqual(leaves === null ? [] : [leaves]);
    });
  }

  test("a refused save keeps what was typed, and the next one has a new key", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const stop = newStop("Station visit");
    await device.change(id, stop);
    const writes = trackWrites(page);
    await fillPass(page, id);
    await page.getByLabel("Station visit").check();
    await device.change(id, { type: "stop.remove", stopId: stop.id });
    await save(page).click();

    await expect(notice(page, "Not saved. The plan changed")).toBeVisible();
    await expect(page.getByLabel("Title")).toHaveValue("Rail pass");
    await expect(page.getByLabel("Title")).toBeEnabled();
    await expect(page.getByLabel("Total price")).toHaveValue("1,234.50");
    await expect(endFields(page, "Start").getByLabel("Time (optional)")).toHaveValue("09:00");
    await expect(page.getByLabel("Station visit")).toHaveCount(0);
    expect(await device.bookings(id)).toEqual([]);

    await save(page).click();
    await expect(title(page)).toHaveText("Rail pass");
    expect(writes).toHaveLength(2);
    expect(writes[1]?.key).not.toBe(writes[0]?.key);
    expect(changeIn(writes[1]).stopIds).toEqual([]);
    expect(await device.bookings(id)).toHaveLength(1);
  });

  test("a booking cancelled elsewhere closes its form, and its page says why", async ({
    page,
    device,
  }) => {
    const { id, bookingId } = await openFlight(page, device);
    const stop = newStop("Station visit");
    await device.change(id, stop);
    const writes = trackWrites(page);
    const set = (status: "cancelled" | "pending_confirm") =>
      device.change(id, { type: "booking.update", bookingId, status });
    const edit = async () => {
      await page.goto(`/trips/${id}/bookings/${bookingId}/edit`);
      await page.getByLabel("Confirmation code").fill("TEST42");
      await set("cancelled");
    };
    const told = async () => {
      await expect(page.getByRole("status")).toHaveText(
        "This booking was cancelled, so it can't be edited. Restore it first.",
      );
      await expect(page.getByRole("button", { name: "Restore" })).toBeVisible();
      expect(new URL(page.url()).pathname).toBe(`/trips/${id}/bookings/${bookingId}`);
      await expect(page.getByText(/^Saved/)).toHaveCount(0);
    };
    // Found when the app comes back to the front.
    await edit();
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await told();
    expect(writes).toEqual([]);

    // Found by the read after a refused save: a cancelled booking covers no stops.
    await set("pending_confirm");
    // The form closed by itself, and what was typed in it is still kept. Deleted, it opens afresh.
    const slot = `trip/${id}/booking/${bookingId}/edit`;
    const typed = await page.evaluate((name) => {
      const kept = JSON.parse(window.sessionStorage.getItem("whenture.drafts") ?? "{}");
      return kept.forms?.[name]?.values?.code;
    }, slot);
    expect(typed).toBe("TEST42");
    await page.evaluate(() => window.sessionStorage.clear());
    await edit();
    await page.getByLabel("Station visit").check();
    await save(page).click();
    await told();
    expect(writes).toHaveLength(1);
    expect((await device.bookings(id))[0]).toMatchObject({
      status: "cancelled",
      confirmationCode: null,
    });
  });

  test("when the plan can't be read after a refusal, Refresh comes before the next save", async ({
    page,
    device,
  }) => {
    const { id } = await openFlight(page, device);
    const writes = trackWrites(page);
    const refuse = { status: 409, contentType: "application/problem+json" };
    const body = JSON.stringify({
      type: "about:blank",
      title: "No",
      status: 409,
      code: "conflict",
    });

    // Either read failing is enough: the trip's for Confirm, the bookings' for the form.
    for (const { button, unread } of [
      { button: "Confirm", unread: tripPath(id) },
      { button: "Save", unread: bookingsPath(id) },
    ]) {
      if (button === "Save") {
        await page.reload();
        await page.getByRole("button", { name: "Edit" }).click();
        await page.getByLabel("Confirmation code").fill("TEST42");
      }
      await expect(page.getByRole("button", { name: button })).toBeVisible();
      writes.length = 0;
      await page.route(changesPath(id), (route) => route.fulfill({ ...refuse, body }));
      await page.route(unread, (route) => route.abort());
      await page.getByRole("button", { name: button }).click();
      // The failing read is a load: it is tried twice more, after 1 and 3 seconds.
      await expect(page.getByText(/the latest plan could not be loaded/)).toBeVisible({
        timeout: 10_000,
      });
      await expect(page.getByRole("button", { name: button })).toHaveCount(0);
      const methods: string[] = [];
      const count = (request: Request) => methods.push(request.method());
      page.on("request", count);
      const refresh = page.locator("form").getByRole("button", { name: "Refresh" });
      await refresh.click();
      // One read that works, and three tries of the one that fails.
      await expect.poll(() => methods.length, { timeout: 10_000 }).toBe(4);
      await expect(refresh).toBeVisible();
      await page.unrouteAll({ behavior: "wait" });
      await refresh.click();
      await expect(page.getByRole("button", { name: button })).toBeVisible();
      expect(methods).toEqual(["GET", "GET", "GET", "GET", "GET", "GET"]);
      expect(writes).toHaveLength(1);
      page.off("request", count);
    }
    await expect(page.getByLabel("Confirmation code")).toHaveValue("TEST42");
    await save(page).click();
    await expect(page.getByRole("status")).toHaveText(`Saved ${FLIGHT}`);
    expect((await device.bookings(id))[0]?.confirmationCode).toBe("TEST42");
  });

  for (const read of ["trip", "bookings"] as const) {
    test(`saved, but the ${read} can't be read again: Refresh only reads`, async ({
      page,
      device,
    }) => {
      const { id } = await openFlight(page, device);
      const unread = read === "trip" ? tripPath(id) : bookingsPath(id);
      const refreshed = async () => {
        await expect(page.getByRole("alert").filter({ hasText: "Saved." })).toContainText(
          "Saved. The latest plan could not be loaded.",
        );
        await expect(page.getByText("Booking not found")).toHaveCount(0);
        await expect(page.getByText("Loading your booking")).toHaveCount(0);
        await page.unrouteAll({ behavior: "wait" });
        const methods: string[] = [];
        page.on("request", (request) => methods.push(request.method()));
        await page.getByRole("button", { name: "Refresh" }).click();
        await expect(page.getByText("could not be loaded")).toHaveCount(0);
        expect(methods).toEqual(["GET", "GET"]);
      };
      await page.route(unread, (route) => route.abort());
      await page.getByRole("button", { name: "Confirm" }).click();
      await refreshed();
      await expect(page.getByRole("main")).not.toContainText("Not confirmed yet");
      expect((await device.bookings(id))[0]?.status).toBe("confirmed");

      await fillPass(page, id);
      await page.route(unread, (route) => route.abort());
      await save(page).click();
      await refreshed();
      await expect(title(page)).toHaveText("Rail pass");
      expect(await device.bookings(id)).toHaveLength(2);
    });
  }

  for (const { name, from, asks, leaves } of SAVES.filter(({ leaves }) => leaves !== null)) {
    test(`after ${name} and a failed read, the next change waits for a read that works`, async ({
      page,
      device,
    }) => {
      const { id, bookingId } = await openFlight(page, device, from);
      const writes = trackWrites(page);
      const main = page.getByRole("main");
      const changing = main.getByRole("button", {
        name: /^(Confirm|Restore|Cancel booking|Remove)$/,
        disabled: false,
      });
      await page.route(bookingsPath(id), (route) => route.abort());
      await page.getByRole("button", { name, exact: true }).click();
      if (asks) await page.getByRole("dialog").getByRole("button", { name, exact: true }).click();
      await expect(notice(page, "Saved. The latest plan could not be loaded.")).toBeVisible();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(changing).toHaveCount(0);
      await expect(main.getByRole("button", { disabled: false })).toHaveText(["Refresh"]);

      // A Refresh that fails changes nothing, and neither does another screen that can't read.
      await page.getByRole("button", { name: "Refresh" }).click();
      await expect(page.getByRole("button", { name: "Refresh" })).toBeVisible();
      await expect(changing).toHaveCount(0);
      await page.getByRole("link", { name: "All bookings" }).click();
      await expect(title(page)).toHaveText("All bookings");
      await page.getByTestId("booking").getByRole("link").click();
      await expect(title(page)).toHaveText(FLIGHT);
      await expect(page.getByRole("button", { name: "Refresh" })).toBeVisible();
      await expect(changing).toHaveCount(0);
      expect(writes).toHaveLength(1);

      await page.unrouteAll({ behavior: "wait" });
      await page.getByRole("button", { name: "Refresh" }).click();
      await expect(page.getByText("could not be loaded")).toHaveCount(0);
      await expect(changing).toHaveText(
        {
          confirmed: ["Cancel booking", "Remove"],
          pending_confirm: ["Confirm", "Cancel booking", "Remove"],
          cancelled: ["Remove", "Restore"],
        }[leaves as "confirmed" | "pending_confirm" | "cancelled"],
      );
      expect(changeIn(writes[0])).toMatchObject({ bookingId, status: leaves });
    });
  }

  test("a booking that was removed, with a failed read after it, can't be changed again", async ({
    page,
    device,
  }) => {
    const { id } = await openFlight(page, device);
    const writes = trackWrites(page);
    await page.route(bookingsPath(id), (route) => route.abort());
    await page.getByRole("button", { name: "Remove" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
    await expect(title(page)).toHaveText("All bookings");
    // The list is from before, so it still has the booking.
    await page.getByTestId("booking").getByRole("link").click();
    await expect(title(page)).toHaveText(FLIGHT);
    await expect(page.getByRole("button", { name: "Refresh" })).toBeVisible();
    for (const name of ["Confirm", "Cancel booking", "Remove"]) {
      await expect(page.getByRole("button", { name, disabled: false }), name).toHaveCount(0);
    }
    expect(writes).toHaveLength(1);
  });

  test("a failed read with nothing saved before it locks nothing", async ({ page, device }) => {
    const { id } = await openFlight(page, device);
    await page.route(bookingsPath(id), (route) => route.abort());
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await expect(page.getByRole("button", { name: "Refresh" })).toBeVisible();
    await page.getByRole("button", { name: "Confirm" }).click();
    await expect(page.getByRole("status")).toHaveText(`Confirmed ${FLIGHT}`);
  });

  test("offline, nothing is sent until Save is tapped again", async ({ page, device, context }) => {
    const id = await device.create(exampleTrip());
    const writes = trackWrites(page);
    await fillPass(page, id);
    await context.setOffline(true);
    await save(page).click();
    await expect(notice(page, "You're offline, so nothing was sent.")).toBeVisible();
    await context.setOffline(false);
    const sent = page.waitForRequest(isTripWrite);
    expect(writes).toEqual([]);
    await save(page).click();
    await sent;
    await expect(title(page)).toHaveText("Rail pass");
    expect(writes).toHaveLength(1);
  });
});
