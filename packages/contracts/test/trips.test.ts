import { describe, expect, it } from "vitest";
import {
  BudgetSummary,
  CreateTripRequest,
  ItineraryResponse,
  MAX_AMOUNT_MINOR,
  PlaceSearchRequest,
  PlaceSearchResult,
  Problem,
  ProblemCode,
  TripChange,
  TripChangesRequest,
  TripListQuery,
  TripListResponse,
  TripProblem,
} from "../src/index.ts";

const v7 = "0192f3a4-7b1c-7d2e-9a3b-4c5d6e7f8a9b";
const v4 = "0192f3a4-7b1c-4d2e-9a3b-4c5d6e7f8a9b";

describe("trip contract", () => {
  it("adds the four problem codes", () => {
    for (const code of [
      "forbidden",
      "conflict",
      "idempotency_key_required",
      "idempotency_key_reused",
    ]) {
      expect(ProblemCode.safeParse(code).success, code).toBe(true);
    }
  });

  it("keeps Problem closed to its five codes and lets TripProblem carry any code", () => {
    const body = { type: "about:blank", title: "Conflict", status: 409 };
    expect(Problem.safeParse({ ...body, code: "not_found" }).success).toBe(true);
    expect(Problem.safeParse({ ...body, code: "conflict" }).success).toBe(false);
    for (const code of ProblemCode.options) {
      expect(TripProblem.safeParse({ ...body, code }).success, code).toBe(true);
    }
    expect(TripProblem.safeParse({ ...body, code: "a_later_code" }).success).toBe(true);
    expect(TripProblem.safeParse({ ...body, code: "" }).success).toBe(false);
  });

  it("refuses ids that are not UUID version 7", () => {
    expect(CreateTripRequest.safeParse({ id: v7, title: "Tokyo" }).success).toBe(true);
    expect(CreateTripRequest.safeParse({ id: v4, title: "Tokyo" }).success).toBe(false);
  });

  it("takes at most 20 cities at creation", () => {
    const city = (i: number) => ({
      id: v7,
      name: `City ${i}`,
      tz: "Asia/Tokyo",
      startDate: "2027-02-17",
      endDate: "2027-02-18",
    });
    const cities = (n: number) => Array.from({ length: n }, (_, i) => city(i));
    expect(CreateTripRequest.safeParse({ id: v7, title: "T", cities: cities(20) }).success).toBe(
      true,
    );
    expect(CreateTripRequest.safeParse({ id: v7, title: "T", cities: cities(21) }).success).toBe(
      false,
    );
  });

  it("validates time zones, local times, money and currencies", () => {
    const add = {
      type: "stop.add",
      id: v7,
      date: "2027-02-18",
      afterStopId: null,
      title: "Dinner",
      kind: "food",
      fixedStartLocal: "19:30",
      tz: "Asia/Tokyo",
      costInput: { amountMinor: 120000, currency: "PHP", basis: "per_group" },
    };
    expect(TripChange.safeParse(add).success).toBe(true);
    expect(TripChange.safeParse({ ...add, tz: "Mars/Olympus" }).success).toBe(false);
    expect(TripChange.safeParse({ ...add, fixedStartLocal: "7:30" }).success).toBe(false);
    expect(TripChange.safeParse({ ...add, fixedStartLocal: "24:00" }).success).toBe(false);
    expect(
      TripChange.safeParse({ ...add, costInput: { ...add.costInput, amountMinor: 12.5 } }).success,
    ).toBe(false);
    expect(
      TripChange.safeParse({ ...add, costInput: { ...add.costInput, currency: "php" } }).success,
    ).toBe(false);
    const cost = {
      type: "cost.add",
      id: v7,
      category: "food",
      phase: "in_trip",
      status: "paid",
      amountMinor: 1000,
      currency: "JPY",
      estimateKey: `stop:${v7}`,
    };
    expect(TripChange.safeParse(cost).success).toBe(true);
    expect(TripChange.safeParse({ ...cost, amountMinor: 10.5 }).success).toBe(false);
    expect(TripChange.safeParse({ ...cost, currency: "jpy" }).success).toBe(false);
    expect(TripChange.safeParse({ ...cost, estimateKey: "booking:1" }).success).toBe(false);
  });

  it("caps every request amount at MAX_AMOUNT_MINOR (10^12 minor units)", () => {
    expect(MAX_AMOUNT_MINOR).toBe(1_000_000_000_000);
    const stopCost = (amountMinor: number) => ({
      type: "stop.update",
      stopId: v7,
      costInput: { amountMinor, currency: "PHP", basis: "per_person" },
    });
    const costAdd = (amountMinor: number) => ({
      type: "cost.add",
      id: v7,
      category: "food",
      phase: "in_trip",
      status: "paid",
      amountMinor,
      currency: "PHP",
    });
    const costUpdate = (amountMinor: number) => ({ type: "cost.update", costId: v7, amountMinor });
    for (const build of [stopCost, costAdd, costUpdate]) {
      expect(TripChange.safeParse(build(MAX_AMOUNT_MINOR)).success).toBe(true);
      expect(TripChange.safeParse(build(MAX_AMOUNT_MINOR + 1)).success).toBe(false);
      expect(TripChange.safeParse(build(Number.MAX_SAFE_INTEGER)).success).toBe(false);
    }
  });

  it("parses saved and custom places", () => {
    const base = {
      type: "stop.add",
      id: v7,
      date: null,
      afterStopId: null,
      title: "T",
      kind: "sight",
    };
    const saved = {
      source: "saved",
      providerRef: "osm:way/173154847",
      name: "Senso-ji",
      lat: 35.7,
      lng: 139.8,
    };
    expect(TripChange.safeParse({ ...base, place: saved }).success).toBe(true);
    expect(
      TripChange.safeParse({ ...base, place: { ...saved, providerRef: "173154847" } }).success,
    ).toBe(false);
    expect(
      TripChange.safeParse({ ...base, place: { source: "custom", name: "Bench" } }).success,
    ).toBe(true);
    expect(
      TripChange.safeParse({ ...base, place: { source: "custom", name: "Bench", lat: 1 } }).success,
    ).toBe(false);
  });

  it("takes 1 to 100 changes and refuses an unknown change type", () => {
    const one = { type: "budget.lock" };
    expect(TripChangesRequest.safeParse({ changes: [] }).success).toBe(false);
    expect(TripChangesRequest.safeParse({ changes: Array(100).fill(one) }).success).toBe(true);
    expect(TripChangesRequest.safeParse({ changes: Array(101).fill(one) }).success).toBe(false);
    expect(TripChangesRequest.safeParse({ changes: [{ type: "trip.explode" }] }).success).toBe(
      false,
    );
  });

  it("bounds the trip list page size", () => {
    expect(TripListQuery.parse({ limit: "2" }).limit).toBe(2);
    expect(TripListQuery.safeParse({ limit: "101" }).success).toBe(false);
    expect(TripListQuery.safeParse({ limit: "0" }).success).toBe(false);
  });

  it("trims the place search query and refuses a blank one", () => {
    expect(PlaceSearchRequest.parse({ id: v7, query: "  senso  " }).query).toBe("senso");
    expect(PlaceSearchRequest.safeParse({ id: v7, query: "   " }).success).toBe(false);
    expect(PlaceSearchRequest.safeParse({ id: v7, query: "x".repeat(201) }).success).toBe(false);
  });

  it("parses each place search result state", () => {
    expect(PlaceSearchResult.safeParse({ id: v7, status: "queued" }).success).toBe(true);
    expect(
      PlaceSearchResult.safeParse({ id: v7, status: "failed", reason: "rate_limited" }).success,
    ).toBe(true);
    expect(PlaceSearchResult.safeParse({ id: v7, status: "done", candidates: [] }).success).toBe(
      true,
    );
    expect(PlaceSearchResult.safeParse({ id: v7, status: "done" }).success).toBe(false);
  });

  it("parses an itinerary and a budget summary", () => {
    const itinerary = {
      trip: {
        id: v7,
        title: "Tokyo",
        status: "planning",
        startDate: null,
        endDate: null,
        homeCurrency: "PHP",
        paceOverride: null,
        role: "admin",
        version: 1,
      },
      cities: [],
      days: [],
      stops: [],
      legs: [],
    };
    expect(ItineraryResponse.safeParse(itinerary).success).toBe(true);
    const total = { currency: "PHP", amountMinor: 0, unconverted: [], incomplete: false };
    expect(
      BudgetSummary.safeParse({
        homeCurrency: "PHP",
        categories: [],
        projected: total,
        baseline: null,
      }).success,
    ).toBe(true);
  });
  it("parses a value it does not know yet in every response list, and refuses one in requests", () => {
    const list = TripListResponse.safeParse({
      trips: [
        {
          id: v7,
          title: "Tokyo",
          status: "on_hold",
          startDate: null,
          endDate: null,
          homeCurrency: "PHP",
          role: "guest",
          version: 1,
        },
      ],
      nextCursor: null,
    });
    expect(list.success).toBe(true);
    const itinerary = ItineraryResponse.safeParse({
      trip: {
        id: v7,
        title: "Tokyo",
        status: "on_hold",
        startDate: "2027-02-17",
        endDate: "2027-02-18",
        homeCurrency: "PHP",
        paceOverride: "slow",
        role: "guest",
        version: 1,
      },
      cities: [],
      days: [
        {
          date: "2027-02-17",
          cityId: null,
          theme: null,
          notes: null,
          startLocal: null,
          paceOverride: "slow",
        },
      ],
      stops: [
        {
          id: v7,
          date: "2027-02-17",
          sortKey: "a0",
          title: "Somewhere new",
          kind: "karaoke",
          durationMin: 60,
          fixedStartLocal: null,
          tz: "Asia/Tokyo",
          note: null,
          bookingId: null,
          version: 1,
          place: {
            source: "imported",
            placeId: null,
            providerRef: null,
            name: "Booth",
            kind: "karaoke_box",
            lat: null,
            lng: null,
            attribution: null,
          },
          costInput: { amountMinor: 1000, currency: "PHP", basis: "per_booth" },
          details: null,
        },
      ],
      legs: [
        {
          fromStopId: v7,
          toStopId: v4,
          kind: "routed",
          mode: "scooter",
          minutes: 5,
          meters: 400,
        },
      ],
    });
    expect(itinerary.success).toBe(true);
    const budget = BudgetSummary.safeParse({
      homeCurrency: "PHP",
      categories: [{ category: "tips", estimate: [], actual: [], projected: [] }],
      projected: { currency: "PHP", amountMinor: 0, unconverted: [], incomplete: false },
      baseline: null,
    });
    expect(budget.success).toBe(true);
    expect(PlaceSearchResult.safeParse({ id: v7, status: "paused" }).success).toBe(true);
    expect(
      PlaceSearchResult.safeParse({ id: v7, status: "failed", reason: "blocked" }).success,
    ).toBe(true);
    for (const empty of [{ status: "" }, { status: "failed", reason: "" }]) {
      expect(PlaceSearchResult.safeParse({ id: v7, ...empty }).success).toBe(false);
    }

    expect(CreateTripRequest.safeParse({ id: v7, title: "T", status: "on_hold" }).success).toBe(
      false,
    );
    expect(CreateTripRequest.safeParse({ id: v7, title: "T", paceOverride: "slow" }).success).toBe(
      false,
    );
    expect(
      TripChange.safeParse({ type: "stop.add", id: v7, date: null, title: "T", kind: "karaoke" })
        .success,
    ).toBe(false);
    expect(
      TripChange.safeParse({
        type: "cost.add",
        id: v7,
        category: "tips",
        phase: "in_trip",
        status: "paid",
        amountMinor: 1,
        currency: "PHP",
      }).success,
    ).toBe(false);
  });
});
