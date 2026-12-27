import type { Page } from "@playwright/test";
import { expect, PHONE, revealed, test, trackWrites } from "./support.ts";

test.use(PHONE);

const city = (page: Page, position: number) =>
  page.getByRole("group", { name: `City ${position}`, exact: true });
const zone = (page: Page, position: number) =>
  city(page, position).getByRole("combobox", { name: "Time zone" });

test.describe("create a multi-city trip", () => {
  test("sends one request with both zones and the worked-out dates, then opens the trip", async ({
    page,
    device,
  }) => {
    const writes = trackWrites(page);
    await page.getByRole("link", { name: "New trip" }).click();
    await page.getByLabel("Title").fill("Autumn test trip");
    await page.getByLabel("City", { exact: true }).fill("Tokyo");
    await page.getByLabel("First day").fill("2027-10-04");
    await page.getByLabel("Last day").fill("2027-10-08");
    await expect(page.getByText("Oct 4 to 8, 4 nights")).toBeVisible();

    await page.getByRole("button", { name: "Add city" }).click();
    await expect(city(page, 2).getByLabel("First day")).toHaveValue("2027-10-08");
    await city(page, 2).getByRole("textbox", { name: "City 2" }).fill("Bangkok");
    await city(page, 2).getByLabel("Last day").fill("2027-10-12");
    await expect(page.getByText("Oct 4 to 12, 8 nights")).toBeVisible();
    await page.getByRole("button", { name: "Create trip" }).click();

    await expect(page.getByRole("heading", { level: 1, name: "Autumn test trip" })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Days" }).getByRole("link")).toHaveCount(9);
    await expect(page.getByRole("status")).toHaveText("Trip created");

    expect(writes).toHaveLength(1);
    expect(writes[0]?.path).toBe("/v1/trips");
    const expected = {
      title: "Autumn test trip",
      startDate: "2027-10-04",
      endDate: "2027-10-12",
      cities: [
        { name: "Tokyo", tz: "Asia/Tokyo", startDate: "2027-10-04", endDate: "2027-10-08" },
        { name: "Bangkok", tz: "Asia/Bangkok", startDate: "2027-10-08", endDate: "2027-10-12" },
      ],
    };
    expect(writes[0]?.json).toMatchObject(expected);

    const id = new URL(page.url()).pathname.replace("/trips/", "");
    expect(id).toBe(writes[0]?.json.id);
    const { trip, cities, days } = await device.read(id);
    expect({ ...trip, cities }).toMatchObject(expected);
    expect(days).toHaveLength(9);

    // Back goes to the list, not to the filled-in form.
    await page.goBack();
    await expect(page.getByRole("heading", { level: 1, name: "Your trips" })).toBeVisible();
    await expect(page.getByRole("listitem")).toHaveCount(1);
  });

  test("zones fill themselves in, stay once picked, and never come from the browser", async ({
    page,
    device: _signedIn,
  }) => {
    await page.goto("/trips/new");
    const name = page.getByRole("textbox", { name: /^City/ });
    const zones = page.getByRole("combobox", { name: "Time zone" });
    await expect(zones).toHaveValue("");
    await name.fill("Kyoto");
    await expect(zones).toHaveValue("");
    await name.fill("Tokyo");
    await expect(zones).toHaveValue("Asia/Tokyo");

    await page.getByRole("button", { name: "Add city" }).click();
    await expect(zone(page, 2)).toHaveValue("Asia/Tokyo");
    await city(page, 2).getByRole("textbox", { name: "City 2" }).fill("Kyoto");
    await expect(zone(page, 2)).toHaveValue("Asia/Tokyo");

    // Searched by typing and picked from the list; the name no longer changes it.
    await zone(page, 2).fill("");
    await zone(page, 2).pressSequentially("new y");
    await revealed(page.getByRole("listbox"));
    await page.getByRole("option", { name: "America/New York" }).click();
    await expect(zone(page, 2)).toHaveValue("America/New_York");
    await city(page, 2).getByRole("textbox", { name: "City 2" }).fill("Bangkok");
    await expect(zone(page, 2)).toHaveValue("America/New_York");

    // Emptied and left alone, it fills itself in again.
    await zone(page, 2).fill("");
    await expect(zone(page, 2)).toHaveValue("");
    await page.keyboard.press("Tab");
    await expect(zone(page, 2)).toHaveValue("Asia/Bangkok");

    // Typed in full, it is picked without the list. Half a name goes back.
    await zone(page, 2).fill("asia/manila");
    await page.keyboard.press("Tab");
    await expect(zone(page, 2)).toHaveValue("Asia/Manila");
    await zone(page, 2).fill("Asia/Tok");
    await page.keyboard.press("Tab");
    await expect(zone(page, 2)).toHaveValue("Asia/Manila");
  });

  test("mistakes show on their field, a long trip by the dates, and nothing is sent", async ({
    page,
    device,
  }) => {
    const writes = trackWrites(page);
    await page.goto("/trips/new");
    const create = page.getByRole("button", { name: "Create trip" });
    await page.getByLabel("City", { exact: true }).fill("Kyoto");
    await page.getByLabel("First day").fill("2027-10-08");
    await page.getByLabel("Last day").fill("2027-10-04");
    await create.click();
    await expect(page.getByLabel("Title")).toHaveAccessibleDescription("Enter a title");
    await expect(page.getByRole("combobox")).toHaveAccessibleDescription("Choose a time zone");
    await expect(page.getByLabel("Last day")).toHaveAccessibleDescription(
      "The last day is before the first day",
    );

    await page.getByLabel("Title").fill("A long one");
    await page.getByLabel("City", { exact: true }).fill("Tokyo");
    await expect(page.getByText("Choose a time zone")).toHaveCount(0);
    await page.getByLabel("First day").fill("2027-01-01");
    await page.getByLabel("Last day").fill("2027-06-30");
    const tooLong = "A trip can have up to 180 days. This one has 181.";
    // As soon as the dates are too long, and still after a tap.
    await expect(page.getByTestId("trip-dates")).toContainText(tooLong);
    await create.click();
    await expect(page.getByTestId("trip-dates")).toContainText(tooLong);
    await expect(page.getByLabel("Last day")).toHaveAccessibleDescription(tooLong);

    expect(writes).toEqual([]);
    expect(await device.trips()).toEqual([]);
  });

  test("the last day chosen after Add city fills the next first day, and moving it moves it", async ({
    page,
    device: _signedIn,
  }) => {
    const writes = trackWrites(page);
    await page.goto("/trips/new");
    await page.getByLabel("Title").fill("Kansai test trip");
    await page.getByRole("button", { name: "Add city" }).click();
    await expect(city(page, 2).getByLabel("First day")).toHaveValue("");
    await page.getByLabel("City 1", { exact: true }).fill("Tokyo");
    // The first city's own first day is still empty when its last day is chosen.
    await city(page, 1).getByLabel("Last day").fill("2027-02-21");
    await expect(city(page, 2).getByLabel("First day")).toHaveValue("2027-02-21");
    await city(page, 1).getByLabel("First day").fill("2027-02-17");
    await page.getByLabel("City 2", { exact: true }).fill("Kyoto");
    await city(page, 2).getByLabel("Last day").fill("2027-02-24");

    await city(page, 1).getByLabel("Last day").fill("2027-02-22");
    await expect(city(page, 2).getByLabel("First day")).toHaveValue("2027-02-22");
    await expect(city(page, 2).getByLabel("Last day")).toHaveValue("2027-02-24");
    await page.getByRole("button", { name: "Create trip" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Kansai test trip" })).toBeVisible();

    expect(writes).toHaveLength(1);
    expect(writes[0]?.path).toBe("/v1/trips");
    const cities = writes[0]?.json.cities as Record<string, unknown>[];
    expect(cities.map(({ name, startDate, endDate }) => [name, startDate, endDate])).toEqual([
      ["Tokyo", "2027-02-17", "2027-02-22"],
      ["Kyoto", "2027-02-22", "2027-02-24"],
    ]);
  });

  test("a first day that differs stays, and only the next city moves", async ({ page, device }) => {
    const writes = trackWrites(page);
    const first = (position: number) => city(page, position).getByLabel("First day");
    const last = (position: number) => city(page, position).getByLabel("Last day");
    const create = page.getByRole("button", { name: "Create trip" });
    const osakaStays = async () => {
      await expect(first(3)).toHaveValue("2027-02-26");
      await expect(last(3)).toHaveValue("2027-02-28");
    };
    await page.goto("/trips/new");
    await page.getByLabel("Title").fill("Kansai test trip");
    await page.getByLabel("City", { exact: true }).fill("Tokyo");
    await page.getByLabel("First day").fill("2027-02-17");
    await page.getByLabel("Last day").fill("2027-02-21");
    await page.getByRole("button", { name: "Add city" }).click();
    await page.getByLabel("City 2", { exact: true }).fill("Kyoto");
    await first(2).fill("2027-02-23");
    await last(2).fill("2027-02-26");
    await page.getByRole("button", { name: "Add city" }).click();
    await page.getByLabel("City 3", { exact: true }).fill("Osaka");
    await last(3).fill("2027-02-28");
    await osakaStays();

    // A gap stays.
    await last(1).fill("2027-02-22");
    await expect(first(2)).toHaveValue("2027-02-23");
    await expect(last(2)).toHaveValue("2027-02-26");
    await osakaStays();

    // An overlap stays.
    await first(2).fill("2027-02-20");
    await last(1).fill("2027-02-23");
    await expect(first(2)).toHaveValue("2027-02-20");
    await osakaStays();

    // An empty first day is filled, and its message goes with it.
    await first(2).fill("");
    await create.click();
    await expect(first(2)).toHaveAccessibleDescription("Choose the first day");
    await last(1).fill("2027-02-24");
    await expect(first(2)).toHaveValue("2027-02-24");
    await expect(first(2)).toHaveAccessibleDescription("");
    await expect(page.getByText("Choose the first day")).toHaveCount(0);
    await osakaStays();

    // Moved past its own last day: the form's own message, and nothing is sent.
    await last(1).fill("2027-02-27");
    await expect(first(2)).toHaveValue("2027-02-27");
    await osakaStays();
    await create.click();
    await expect(last(2)).toHaveAccessibleDescription("The last day is before the first day");
    expect(writes).toEqual([]);
    expect(await device.trips()).toEqual([]);
  });
});
