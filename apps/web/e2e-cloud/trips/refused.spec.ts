import type { Page, Response } from "@playwright/test";
import {
  addStop,
  changeIn,
  changesPath,
  exampleTrip,
  expect,
  fillNewStop,
  isTripWrite,
  newStop,
  PHONE,
  saveButton,
  stopCard,
  stopCards,
  stopTitles,
  test,
  trackWrites,
} from "./support.ts";

test.use(PHONE);

/** Taps Save and returns the API's answer and its problem code. */
async function save(page: Page): Promise<{ status: number; code: unknown }> {
  const answer = page.waitForResponse((res: Response) => isTripWrite(res.request()));
  await saveButton(page).click();
  const response = await answer;
  const body = (await response.json()) as { code?: unknown };
  return { status: response.status(), code: body.code };
}

const notSaved = (page: Page) => page.getByRole("dialog").getByRole("alert");

test.describe("a refused change keeps what was typed", () => {
  test("the stop it was placed after is gone: typed values stay and the next Save succeeds", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const dinner = newStop("Dinner", { fixedStartLocal: "19:30" });
    await device.change(id, dinner);
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await fillNewStop(page, { title: "Bar", time: "21:00", minutes: "90", note: "Golden Gai" });
    await device.change(id, { type: "stop.remove", stopId: dinner.id });

    expect(await save(page)).toEqual({ status: 404, code: "not_found" });
    expect(changeIn(writes[0]).afterStopId).toBe(dinner.id);
    await expect(notSaved(page)).toContainText("Not saved. The plan changed");
    await expect(page.getByLabel("Title")).toHaveValue("Bar");
    await expect(page.getByLabel("Title")).toBeEnabled();
    await expect(page.getByLabel("Time (optional)")).toHaveValue("21:00");
    await expect(page.getByLabel("Minutes")).toHaveValue("90");
    await expect(page.getByLabel("Note (optional)")).toHaveValue("Golden Gai");
    // The plan behind the dialog was read again.
    await expect(stopCards(page)).toHaveCount(0);

    expect((await save(page)).status).toBe(200);
    await expect(stopCard(page, "Bar")).toBeVisible();
    expect(writes).toHaveLength(2);
    expect(writes[1]?.key).not.toBe(writes[0]?.key);
    expect(changeIn(writes[1]).id).not.toBe(changeIn(writes[0]).id);
    expect(changeIn(writes[1]).afterStopId).toBeNull();
    expect((await device.read(id)).stops.map(({ title }) => title)).toEqual(["Bar"]);
  });

  test("the plan can't be read after a refusal: Refresh comes before the next Save", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const dinner = newStop("Dinner", { fixedStartLocal: "19:30" });
    await device.change(id, dinner);
    const writes = trackWrites(page);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await fillNewStop(page, { title: "Bar", time: "21:00" });
    await device.change(id, { type: "stop.remove", stopId: dinner.id });
    await page.route(
      (url) => url.pathname === `/v1/trips/${id}`,
      (route) => route.abort(),
    );
    expect((await save(page)).status).toBe(404);
    await expect(notSaved(page)).toContainText("the latest plan could not be loaded");
    await expect(saveButton(page)).toHaveCount(0);
    await page.unrouteAll();
    await page.getByRole("dialog").getByRole("button", { name: "Refresh" }).click();
    await expect(notSaved(page)).toContainText("The plan changed");
    expect(writes).toHaveLength(1);
    await expect(page.getByLabel("Title")).toHaveValue("Bar");
    expect((await save(page)).status).toBe(200);
    await expect(stopCard(page, "Bar")).toBeVisible();
  });

  test("the stop being edited is gone: the dialog says so and offers only Close", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    const lunch = newStop("Lunch");
    await device.change(id, lunch);
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await page.getByRole("button", { name: "Edit Lunch" }).click();
    await page.getByLabel("Note (optional)").fill("Soba");
    await device.change(id, { type: "stop.remove", stopId: lunch.id });
    expect((await save(page)).status).toBe(404);
    await expect(notSaved(page)).toContainText("Lunch was removed from this trip");
    await expect(page.getByLabel("Note (optional)")).toHaveValue("Soba");
    const enabled = page.getByRole("dialog").locator("button:enabled");
    await expect(enabled).toHaveCount(1);
    await expect(enabled).toHaveText("Close");
    await enabled.click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByText("Nothing planned yet")).toBeVisible();
  });

  test("the trip is gone: Trip not found", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await fillNewStop(page, { title: "Lunch" });
    await device.change(id, { type: "trip.delete" });
    expect((await save(page)).status).toBe(404);
    await expect(page.getByRole("heading", { name: "Trip not found" })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  for (const [code, status, message] of [
    ["forbidden", 403, "Not saved. Your role on this trip doesn't allow changes."],
    ["too_full", 422, "Not saved. Something went wrong. Check what you typed, then save again."],
  ] as const) {
    test(`a ${status} with the code ${code} shows its message`, async ({ page, device }) => {
      const id = await device.create(exampleTrip());
      await page.goto(`/trips/${id}?day=2027-10-05`);
      await fillNewStop(page, { title: "Lunch" });
      await page.route(changesPath(id), (route) =>
        route.fulfill({
          status,
          contentType: "application/problem+json",
          body: JSON.stringify({ type: "about:blank", title: "Refused", status, code }),
        }),
      );
      expect(await save(page)).toEqual({ status, code });
      await expect(notSaved(page)).toHaveText(message);
      await expect(page.getByLabel("Title")).toHaveValue("Lunch");
      await page.unrouteAll();
      expect((await save(page)).status).toBe(200);
      await expect(stopCards(page)).toHaveCount(1);
    });
  }

  test("a title changed on another device survives a note saved here", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await addStop(page, { title: "Lunch" });
    const stopId = (await device.read(id)).stops[0]?.id;
    if (!stopId) throw new Error("no stop");
    await page.getByRole("button", { name: "Edit Lunch" }).click();
    await page.getByLabel("Note (optional)").fill("Soba");
    await device.change(id, { type: "stop.update", stopId, title: "Lunch at Kanda" });
    const writes = trackWrites(page);
    expect((await save(page)).status).toBe(200);
    expect(changeIn(writes[0])).toEqual({ type: "stop.update", stopId, note: "Soba" });
    await expect(stopCard(page, "Lunch at Kanda")).toContainText("Soba");
    expect(await stopTitles(page)).toEqual(["Lunch at Kanda"]);
    expect((await device.read(id)).stops[0]).toMatchObject({
      title: "Lunch at Kanda",
      note: "Soba",
    });
  });
});
