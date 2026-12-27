import type { BlobStore } from "@whenture/ports";
import type { Page } from "playwright";
import { launchBrowser, newJobContext } from "../browser/browser.ts";
import { type RecordedResponse, recordResponses } from "../browser/capture.ts";
import type {
  CaptureContext,
  CaptureQuery,
  CaptureStepResult,
  CaptureTarget,
} from "../sources/types.ts";
import { type CaptureIndex, captureTimestamp, writeCapture } from "../store/raw.ts";

export type OpenedPage = { page: Page; close(): Promise<void> };

/** One browser, one context, one page; `close` shuts all three. */
export async function openCapturePage(headed: boolean): Promise<OpenedPage> {
  const browser = await launchBrowser({ headed });
  try {
    const context = await newJobContext(browser);
    const page = await context.newPage();
    return {
      page,
      async close() {
        await context.close().catch(() => undefined);
        await browser.close().catch(() => undefined);
      },
    };
  } catch (error) {
    await browser.close().catch(() => undefined);
    throw error;
  }
}

export type CaptureDeps = {
  store: BlobStore;
  target: CaptureTarget;
  openPage?: (headed: boolean) => Promise<OpenedPage>;
  now?: () => Date;
  log?: (line: string) => void;
};

export type CaptureOutcome = {
  indexKey: string;
  index: CaptureIndex;
  blocked: string | null;
};

const RPC_PREFIX = [0x29, 0x5d, 0x7d, 0x27]; // )]}'

/** Whether a body starts with `)]}'`, the guard Google puts in front of its internal RPC JSON. */
export function startsWithRpcGuard(body: Uint8Array): boolean {
  return RPC_PREFIX.every((byte, i) => body[i] === byte);
}

/** Capture mode: one search, every data and document response saved with an index. */
export async function runCapture(
  cmd: { query: CaptureQuery; headed: boolean },
  deps: CaptureDeps,
): Promise<CaptureOutcome> {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((line: string) => console.log(line));
  const { target, store } = deps;
  const startedAt = now();
  const timestamp = captureTimestamp(startedAt);
  const startUrl = target.startUrl(cmd.query);

  const steps: CaptureStepResult[] = [];
  const state: { blocked: string | null } = { blocked: null };
  let responses: RecordedResponse[] = [];

  log(`capture ${target.source}: ${startUrl}`);
  const opened = await (deps.openPage ?? openCapturePage)(cmd.headed);
  try {
    const recorder = recordResponses(opened.page, now);
    const ctx: CaptureContext = {
      log,
      markBlocked(reason) {
        if (state.blocked === null) {
          state.blocked = reason;
          log(`BLOCKED: ${reason}. Stopping here; nothing is worked around.`);
        }
      },
      async step(name, fn) {
        if (state.blocked !== null) {
          steps.push({ name, ok: false, newResponses: 0, note: "skipped: blocked" });
          return false;
        }
        const before = recorder.count();
        let result: CaptureStepResult;
        try {
          const note = await fn();
          result = { name, ok: true, newResponses: recorder.count() - before };
          if (note !== undefined) result.note = note;
        } catch (error) {
          const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
          result = {
            name,
            ok: false,
            newResponses: recorder.count() - before,
            note: message ?? "failed",
          };
        }
        steps.push(result);
        log(
          `step ${result.ok ? "ok" : "FAILED"}: ${name} (+${result.newResponses} responses)${
            result.note ? `: ${result.note}` : ""
          }`,
        );
        return result.ok;
      },
    };
    try {
      await target.run(opened.page, cmd.query, ctx);
    } finally {
      responses = await recorder.stop();
    }
  } finally {
    await opened.close();
  }

  const { indexKey, index } = await writeCapture(store, target.source, timestamp, responses, {
    startUrl,
    query: { ...cmd.query },
    startedAt: startedAt.toISOString(),
    finishedAt: now().toISOString(),
    blocked: state.blocked === null ? null : { reason: state.blocked },
    steps,
  });
  const rpc = responses.filter((r) => startsWithRpcGuard(r.body)).length;
  const unreadable = responses.filter((r) => r.bodyError !== undefined).length;
  log(
    `saved ${index.responseCount} responses, ${index.totalBytes} bytes, ${rpc} starting with )]}', ${unreadable} without a body`,
  );
  log(`index: ${indexKey}`);
  return { indexKey, index, blocked: state.blocked };
}
