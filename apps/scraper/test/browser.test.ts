import { describe, expect, it } from "vitest";
import { shouldBlockRequest, shouldRestartBrowser } from "../src/browser/browser.ts";

describe("shouldBlockRequest", () => {
  it("blocks images, fonts and media", () => {
    for (const resourceType of ["image", "font", "media"]) {
      expect(shouldBlockRequest({ resourceType, url: "https://www.google.com/x" })).toBe(true);
    }
  });

  it("blocks ad and analytics hosts and their subdomains", () => {
    expect(
      shouldBlockRequest({
        resourceType: "script",
        url: "https://www.googletagmanager.com/gtag/js",
      }),
    ).toBe(true);
    expect(
      shouldBlockRequest({ resourceType: "xhr", url: "https://stats.g.doubleclick.net/j/collect" }),
    ).toBe(true);
    expect(
      shouldBlockRequest({
        resourceType: "fetch",
        url: "https://www.google-analytics.com/g/collect",
      }),
    ).toBe(true);
  });

  it("lets pages, scripts, styles and data calls through", () => {
    for (const [resourceType, url] of [
      ["document", "https://www.google.com/travel/flights?q=x"],
      ["script", "https://www.gstatic.com/_/x.js"],
      ["stylesheet", "https://www.gstatic.com/_/x.css"],
      ["xhr", "https://www.google.com/_/FlightsFrontendUi/data/batchexecute"],
      ["fetch", "https://notdoubleclick.net/x"],
      ["xhr", "not a url"],
    ] as const) {
      expect(shouldBlockRequest({ resourceType, url })).toBe(false);
    }
  });
});

describe("shouldRestartBrowser", () => {
  const limits = { maxJobsPerBrowser: 20, browserLimitMb: 1200 };

  it("restarts after the job limit or past the memory limit", () => {
    expect(shouldRestartBrowser({ jobsSinceLaunch: 19, memoryMb: 900 }, limits)).toBe(false);
    expect(shouldRestartBrowser({ jobsSinceLaunch: 20, memoryMb: 900 }, limits)).toBe(true);
    expect(shouldRestartBrowser({ jobsSinceLaunch: 3, memoryMb: 1201 }, limits)).toBe(true);
    expect(shouldRestartBrowser({ jobsSinceLaunch: 3, memoryMb: 1200 }, limits)).toBe(false);
    expect(shouldRestartBrowser({ jobsSinceLaunch: 3, memoryMb: null }, limits)).toBe(false);
  });
});
