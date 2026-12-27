import { QueryClient } from "@tanstack/react-query";
import { describe, expect, test, vi } from "vitest";
import { createTokenStore } from "../src/auth/token-store.ts";
import { wireSession } from "../src/session.ts";

describe("query cache is cleared on any credential change", () => {
  function setup() {
    const store = createTokenStore();
    const queryClient = new QueryClient();
    const invalidate = vi.fn(async () => {});
    wireSession(store, queryClient, { invalidate });
    queryClient.setQueryData(["month", "x"], { days: [] });
    return { store, queryClient, invalidate };
  }

  test("signing out empties the cache and does not reload the route", () => {
    const { store, queryClient, invalidate } = setup();
    store.set("a");
    queryClient.setQueryData(["month", "x"], { days: [] });
    store.clear();
    expect(queryClient.getQueryData(["month", "x"])).toBeUndefined();
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  test("a different bearer empties the cache and reloads the route", () => {
    const { store, queryClient, invalidate } = setup();
    store.set("a");
    queryClient.setQueryData(["month", "x"], { days: [] });
    store.set("b");
    expect(queryClient.getQueryData(["month", "x"])).toBeUndefined();
    expect(invalidate).toHaveBeenCalledTimes(2);
  });

  test("setting the same bearer again changes nothing", () => {
    const { store, queryClient, invalidate } = setup();
    store.set("a");
    queryClient.setQueryData(["month", "x"], { days: [] });
    const session = store.generation();
    store.set("a");
    expect(queryClient.getQueryData(["month", "x"])).toEqual({ days: [] });
    expect(invalidate).toHaveBeenCalledTimes(1);
    // The generation tags the rendered result; unchanged, the current result stays visible.
    expect(store.generation()).toBe(session);
  });
});
