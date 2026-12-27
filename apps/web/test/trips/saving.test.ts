import { UuidV7 } from "@whenture/contracts";
import { describe, expect, test } from "vitest";
import {
  createSaver,
  isLocked,
  outcomeOf,
  type PendingSave,
  RETRY_WINDOW_MS,
  type SaveState,
} from "../../src/routes/trips/saving.ts";

type Answer = { status: number | null; code: string | null };
const HOUR = 60 * 60 * 1000;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A saver with a scripted server: each send takes the next answer. */
function setup(
  answers: (Answer | "never" | "throws")[],
  reads: boolean[] = [],
  restored: PendingSave<string> | null = null,
) {
  /** What a form that keeps a draft would see, in order. */
  const log: string[] = [];
  const sent: { request: string; key: string; signal: AbortSignal }[] = [];
  const states: SaveState<string>[] = [];
  const saved: { request: string; fresh: boolean }[] = [];
  const rereads: boolean[] = [];
  /** `now` is the phone's clock, which can be changed; `uptime` only ever grows. */
  const world = { online: true, now: 1_800_000_000_000, uptime: 5_000, builds: 0 };
  const saver = createSaver<string>({
    send: async (request, key, signal) => {
      sent.push({ request, key, signal });
      log.push(`sent ${request}`);
      const answer = answers.shift();
      if (answer === undefined) throw new Error("sent more often than scripted");
      if (answer === "throws") throw new Error("connection lost");
      // Ignores the abort, as a worst case.
      if (answer === "never") return new Promise<Answer>(() => {});
      return answer;
    },
    reread: async (_request, applied) => {
      rereads.push(applied);
      log.push("read");
      return reads.shift() ?? true;
    },
    onSaved: (request, fresh) => saved.push({ request, fresh }),
    onChange: (state) => states.push(state),
    restored,
    remember: (pending) => {
      log.push(pending === null ? "nothing waits" : `stored ${pending.request}`);
    },
    forget: () => {
      log.push("forgotten");
    },
    online: () => world.online,
    now: () => world.now,
    uptime: () => world.uptime,
    timeoutMs: 20,
  });
  const save = (request = "body") =>
    saver.save(() => {
      world.builds++;
      return `${request} ${world.builds}`;
    });
  return { saver, save, sent, states, saved, rereads, log, world, last: () => states.at(-1) };
}

const ok: Answer = { status: 200, code: null };

describe("every answer is sorted into one of four outcomes", () => {
  test.each([
    ["saved", [200, 201, 202, 204]],
    ["refused", [400, 403, 404, 409, 410, 413, 422, 451]],
    ["unknown", [null, 0, 302, 304, 408, 429, 500, 502, 503, 504]],
    ["signed_out", [401]],
  ] as const)("%s", (outcome, statuses) => {
    for (const status of statuses) expect(outcomeOf(status), String(status)).toBe(outcome);
  });
});

describe("one tap sends one request", () => {
  test("a save sends once, reads the plan again, then finishes", async () => {
    const { save, sent, states, saved, rereads } = setup([ok]);
    await save();
    expect(sent.map(({ request }) => request)).toEqual(["body 1"]);
    expect(UuidV7.safeParse(sent[0]?.key).success).toBe(true);
    expect(states.map(({ phase }) => phase)).toEqual(["saving", "saved"]);
    expect(rereads).toEqual([true]);
    expect(saved).toEqual([{ request: "body 1", fresh: true }]);
  });

  test("a second tap while saving, or after, does nothing", async () => {
    const { save, sent, world } = setup([ok]);
    await Promise.all([save(), save()]);
    await save();
    expect(sent).toHaveLength(1);
    expect(world.builds).toBe(1);
  });

  test("saved, but the plan could not be read: still saved, and not sent again", async () => {
    const { save, sent, saved } = setup([ok], [false]);
    await save();
    expect(saved).toEqual([{ request: "body 1", fresh: false }]);
    expect(sent).toHaveLength(1);
  });

  test("offline sends nothing and makes no request; Save works once back online", async () => {
    const { save, sent, world, last } = setup([ok]);
    world.online = false;
    await save();
    expect(last()).toEqual({ phase: "offline" });
    expect(isLocked({ phase: "offline" })).toBe(false);
    expect([sent.length, world.builds]).toEqual([0, 0]);
    world.online = true;
    await save();
    expect(sent).toHaveLength(1);
    expect(last()).toEqual({ phase: "saved" });
  });
});

describe("an unknown result", () => {
  test.each([
    ["no connection", "throws"],
    ["no answer in time", "never"],
    ["a 408", { status: 408, code: null }],
    ["a 429", { status: 429, code: null }],
    ["a 503", { status: 503, code: null }],
  ] as const)("%s: locks the form and sends nothing by itself", async (_name, answer) => {
    const { save, sent, last, rereads } = setup([answer]);
    await save();
    expect(last()).toMatchObject({ phase: "unknown", offline: false });
    expect(isLocked(last() ?? { phase: "editing" })).toBe(true);
    await wait(60);
    await save();
    expect(sent).toHaveLength(1);
    expect(rereads).toEqual([]);
    expect(sent[0]?.signal.aborted).toBe(answer === "never");
  });

  test("Try again sends the same request with the same key", async () => {
    const { saver, save, sent, saved, world } = setup(["throws", "never", ok]);
    await save();
    world.now += 22 * HOUR;
    await saver.tryAgain();
    await saver.tryAgain();
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map(({ key }) => key)).size).toBe(1);
    expect(new Set(sent.map(({ request }) => request)).size).toBe(1);
    expect(saved).toEqual([{ request: "body 1", fresh: true }]);
  });

  test("Try again stops 23 hours after the first send, and later sends don't extend it", async () => {
    const { saver, save, sent, world, last } = setup(["throws", "throws"]);
    const first = world.now;
    await save();
    world.now = first + RETRY_WINDOW_MS - 1;
    await saver.tryAgain();
    expect(sent).toHaveLength(2);
    expect(last()).toMatchObject({ phase: "unknown", pending: { firstSentAt: first } });
    world.now = first + RETRY_WINDOW_MS;
    await saver.tryAgain();
    expect(sent).toHaveLength(2);
    expect(last()?.phase).toBe("unknown");
    expect(RETRY_WINDOW_MS).toBe(23 * HOUR);
  });

  test("setting the phone's clock back doesn't buy more time", async () => {
    const { saver, save, sent, world, last } = setup(["throws", ok]);
    await save();
    // 25 hours later, on a clock that was set back 3 hours.
    world.now += 22 * HOUR;
    world.uptime += 25 * HOUR;
    await saver.tryAgain();
    expect(sent).toHaveLength(1);
    expect(last()).toMatchObject({ phase: "unknown", retry: false });
  });

  test("the uptime can stop while the phone sleeps, so the clock counts too", async () => {
    const { saver, save, sent, world, last } = setup(["throws", ok]);
    await save();
    world.now += 23 * HOUR;
    world.uptime += HOUR;
    await saver.tryAgain();
    expect(sent).toHaveLength(1);
    expect(last()).toMatchObject({ phase: "unknown", retry: false });
  });

  test("an open form loses Try again when its time is up, and nothing is sent", async () => {
    const { saver, save, sent, states, world, last } = setup(["throws"]);
    await save();
    expect(last()).toMatchObject({ phase: "unknown", retry: true });
    world.uptime += RETRY_WINDOW_MS - 1;
    saver.checkTime();
    expect(last()).toMatchObject({ retry: true });
    world.uptime += 1;
    saver.checkTime();
    expect(last()).toMatchObject({ phase: "unknown", retry: false });
    const shown = states.length;
    saver.checkTime();
    expect(states).toHaveLength(shown);
    expect(sent).toHaveLength(1);
  });

  test("Try again while offline sends nothing and stays locked", async () => {
    const { saver, save, sent, world, last } = setup(["throws", ok]);
    await save();
    world.online = false;
    await saver.tryAgain();
    expect(last()).toMatchObject({ phase: "unknown", offline: true });
    expect(sent).toHaveLength(1);
  });

  test("the pending request is plain data, so it can be stored and sent later", async () => {
    const { save, last } = setup(["throws"]);
    await save();
    const state = last();
    if (state?.phase !== "unknown") throw new Error("not unknown");
    expect(JSON.parse(JSON.stringify(state.pending))).toEqual(state.pending);
  });
});

describe("a refusal", () => {
  const conflict: Answer = { status: 409, code: "conflict" };

  test("reads the plan again, unlocks, and the next Save is a new request with a new key", async () => {
    const { save, sent, states, rereads } = setup([conflict, ok]);
    await save();
    expect(states.at(-1)).toEqual({
      phase: "refused",
      code: "conflict",
      fresh: true,
      refreshing: false,
    });
    expect(isLocked(states.at(-1) ?? { phase: "saving" })).toBe(false);
    expect(rereads).toEqual([false]);
    await save();
    expect(sent.map(({ request }) => request)).toEqual(["body 1", "body 2"]);
    expect(sent[0]?.key).not.toBe(sent[1]?.key);
  });

  test("when the read fails, Save waits for a Refresh, which only reads", async () => {
    const { saver, save, sent, rereads, last } = setup([conflict, ok], [false, false, true]);
    await save();
    expect(last()).toMatchObject({ phase: "refused", fresh: false });
    await save();
    await saver.refresh();
    expect(last()).toMatchObject({ fresh: false, refreshing: false });
    await saver.refresh();
    expect(last()).toMatchObject({ code: "conflict", fresh: true });
    expect(rereads).toEqual([false, false, false]);
    expect(sent).toHaveLength(1);
    await save();
    expect(sent).toHaveLength(2);
  });
});

test("a 401 says signed out, reads nothing and sends nothing more", async () => {
  const { save, sent, rereads, last } = setup([{ status: 401, code: "unauthenticated" }]);
  await save();
  expect(last()).toEqual({ phase: "signed_out" });
  await save();
  expect([sent.length, rereads.length]).toEqual([1, 0]);
});

describe("a form that keeps a draft", () => {
  const key = "01a28a67-3ffc-7ba9-8d5d-8625d7a82fb8";
  const restoredAt = (firstSentAt: number) => ({ key, request: "body 0", firstSentAt });

  test("stores the request before it is sent, and forgets it once it is saved", async () => {
    const { save, log } = setup([ok], [false]);
    await save();
    expect(log).toEqual(["stored body 1", "sent body 1", "forgotten", "read"]);
  });

  test("a refusal and a 401 to the first send applied nothing, so no request is left", async () => {
    const refused = setup([{ status: 409, code: "conflict" }]);
    await refused.save();
    expect(refused.log).toEqual(["stored body 1", "sent body 1", "nothing waits", "read"]);
    const signedOut = setup([{ status: 401, code: "unauthenticated" }]);
    await signedOut.save();
    expect(signedOut.log).toEqual(["stored body 1", "sent body 1", "nothing waits"]);
  });

  test("an unknown result, or a 401 to Try again, leaves the request", async () => {
    const { saver, save, log, last } = setup(["throws", { status: 401, code: "unauthenticated" }]);
    await save();
    await saver.tryAgain();
    expect(log).toEqual(["stored body 1", "sent body 1", "stored body 1", "sent body 1"]);
    expect(last()).toEqual({ phase: "signed_out" });
  });

  test("opens locked with a restored request, and Try again sends it with its key", async () => {
    const first = 1_800_000_000_000 - 22 * HOUR;
    const { saver, save, sent, world } = setup([ok], [], restoredAt(first));
    expect(saver.initial).toEqual({
      phase: "unknown",
      pending: restoredAt(first),
      offline: false,
      retry: true,
    });
    await save();
    expect(world.builds).toBe(0);
    await saver.tryAgain();
    expect(sent.map(({ request, key: sentKey }) => [request, sentKey])).toEqual([["body 0", key]]);
  });

  test.each([
    ["older than 23 hours", 1_800_000_000_000 - RETRY_WINDOW_MS],
    ["from a clock that was ahead", 1_800_000_000_001],
  ])("a restored request %s is never sent", async (_name, firstSentAt) => {
    const { saver, sent, last } = setup([ok], [], restoredAt(firstSentAt));
    expect(saver.initial).toMatchObject({ phase: "unknown", retry: false });
    await saver.tryAgain();
    expect(last()).toMatchObject({ phase: "unknown", retry: false });
    expect(sent).toHaveLength(0);
  });

  test("the hours before the reload count, whatever the clock says after it", async () => {
    const { saver, sent, world, last } = setup([ok], [], restoredAt(1_800_000_000_000 - 22 * HOUR));
    world.now -= 5 * HOUR;
    world.uptime += HOUR;
    saver.checkTime();
    expect(last()).toMatchObject({ phase: "unknown", retry: false });
    await saver.tryAgain();
    expect(sent).toHaveLength(0);
  });
});
