import {
  addStop,
  exampleTrip,
  expect,
  newStop,
  type OtherDevice,
  PHONE,
  stopCard,
  test,
} from "./support.ts";

test.use(PHONE);

const stopOf = async (device: OtherDevice, id: string, title: string) =>
  (await device.read(id)).stops.find((stop) => stop.title === title);

test.describe("fixed times stay put", () => {
  test("a 7:30 PM dinner is still at 7:30 PM whatever else changes", async ({ page, device }) => {
    const id = await device.create(exampleTrip());
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await addStop(page, { title: "Dinner", kind: "food", time: "19:30" });
    const dinner = stopCard(page, "Dinner");
    const move = async (title: string, day: string | null, position: string) => {
      await page.getByRole("button", { name: `Move ${title}` }).click();
      const dialog = page.getByRole("dialog");
      if (day !== null) await dialog.getByLabel("Day").selectOption({ label: day });
      await dialog.getByLabel("Position").selectOption({ label: position });
      await dialog.getByRole("button", { name: "Move", exact: true }).click();
      await expect(dialog).toHaveCount(0);
    };
    const still = async (zone: string) => {
      await expect(dinner).toContainText("7:30 PM");
      expect(await stopOf(device, id, "Dinner")).toMatchObject({
        fixedStartLocal: "19:30",
        tz: zone,
      });
    };

    await addStop(page, { title: "Lunch", time: "12:00" });
    await addStop(page, { title: "Walk" });
    await still("Asia/Tokyo");
    await move("Walk", null, "First");
    await still("Asia/Tokyo");
    await page.getByRole("button", { name: "Edit Lunch" }).click();
    await page.getByRole("button", { name: "Remove stop" }).click();
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await still("Asia/Tokyo");

    await move("Dinner", "Day 6, Sat, Oct 9", "First");
    await page.getByRole("link", { name: /^Sat 9/ }).click();
    await still("Asia/Bangkok");
    // It has its day's zone, so no zone is named next to the time.
    await expect(dinner).not.toContainText("time");

    await page.getByRole("link", { name: "Edit trip" }).click();
    const bangkok = page.getByRole("group", { name: "City 2" });
    await bangkok.getByLabel("Last day").fill("2027-10-14");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("status")).toHaveText("Trip saved");
    await expect(page.getByText("Oct 4 to 14, 2027")).toBeVisible();
    await still("Asia/Bangkok");
    expect((await stopOf(device, id, "Dinner"))?.date).toBe("2027-10-09");
  });

  test("a stop with a zone of its own names it, and keeps it when moved", async ({
    page,
    device,
  }) => {
    const id = await device.create(exampleTrip());
    await device.change(id, newStop("Call home", { tz: "Asia/Manila", fixedStartLocal: "20:00" }));
    await page.goto(`/trips/${id}?day=2027-10-05`);
    await expect(stopCard(page, "Call home")).toContainText("8:00 PM, Manila time");
    await page.getByRole("button", { name: "Move Call home" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Day").selectOption({ label: "Day 6, Sat, Oct 9" });
    await dialog.getByRole("button", { name: "Move", exact: true }).click();
    await page.getByRole("link", { name: /^Sat 9/ }).click();
    await expect(stopCard(page, "Call home")).toContainText("8:00 PM, Manila time");
    expect(await stopOf(device, id, "Call home")).toMatchObject({
      date: "2027-10-09",
      tz: "Asia/Manila",
      fixedStartLocal: "20:00",
    });
  });
});
