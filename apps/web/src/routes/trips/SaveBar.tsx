import { useEffect, useRef } from "react";
import { Button } from "react-aria-components";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "./ui.tsx";
import type { TripSaver } from "./use-saver.ts";

/** What a refusal means, by the API's `code`. Nothing was applied in any of these cases. */
function refusal(code: string | null): string {
  switch (code) {
    case "not_found":
      return "Not saved. The plan changed while you were typing. Check it, then save again.";
    case "conflict":
      return "Not saved. This doesn't fit the plan as it is now. Check it, then save again.";
    case "forbidden":
      return "Not saved. Your role on this trip doesn't allow changes.";
    case "unknown_user":
      return "Not saved. This account has no access.";
    case "invalid_request":
      return "Not saved. Something you typed wasn't accepted. Check it, then save again.";
    default:
      return "Not saved. Something went wrong. Check what you typed, then save again.";
  }
}

interface SaveBarProps {
  saver: TripSaver;
  /** What the main button does: `Save`, `Create trip`, `Remove`. */
  label: string;
  cancelLabel?: string;
  primaryStyle?: string;
  /**
   * Why saving again can't work, for example because the stop is gone. Only Close is offered.
   */
  over?: string | null;
  /** Leaves the form. Nothing is being saved. */
  onCancel: () => void;
  /** Leaves after an unknown result: read the plan again, and don't say that the save failed. */
  onClose: () => void;
}

/**
 * The bottom of every form that saves: what happened to the last save, and what can be done now. The
 * right-hand button stays the same element through every state, so focus stays on it. It submits the
 * form around it, which runs `submitSave`.
 */
export function SaveBar({
  saver,
  label,
  cancelLabel = "Cancel",
  primaryStyle = BUTTON_PRIMARY,
  over = null,
  onCancel,
  onClose,
}: SaveBarProps) {
  const { state } = saver;
  const saving = state.phase === "saving" || state.phase === "saved";
  const unknown = state.phase === "unknown";
  const retry = state.phase === "unknown" && state.retry;
  const stale = state.phase === "refused" && !state.fresh;
  const closeOnly = over !== null || (unknown && !retry);

  const leave = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (closeOnly) leave.current?.focus();
  }, [closeOnly]);

  let message: string | null = null;
  if (over !== null) message = over;
  else if (state.phase === "offline")
    message = "You're offline, so nothing was sent. Save again when you're back online.";
  else if (state.phase === "refused") {
    message = stale
      ? "Not saved, and the latest plan could not be loaded. Refresh before you save again."
      : refusal(state.code);
  }

  const primary = unknown
    ? { label: "Try again", pending: false }
    : stale
      ? { label: state.refreshing ? "Refreshing" : "Refresh", pending: state.refreshing }
      : { label: saving ? "Saving" : label, pending: saving };

  return (
    <div className="flex flex-col gap-3">
      <div role="alert" className="empty:-mb-3">
        {message !== null ? (
          <p className="rounded-xl bg-bad-tint p-3 text-bad">{message}</p>
        ) : unknown ? (
          <div className="rounded-xl bg-warn-tint p-3 text-warn">
            <p className="font-semibold">We can't tell if this was saved</p>
            <p>
              {!retry
                ? "It was too long ago to send again safely. Close this and check the plan."
                : state.offline
                  ? "You're offline. Try again when you're back online."
                  : "Trying again is safe. It won't be saved twice."}
            </p>
          </div>
        ) : null}
      </div>
      <div className="flex gap-3">
        <Button
          ref={leave}
          className={`${BUTTON_SECONDARY} flex-1 disabled:text-ink-muted`}
          isDisabled={saving}
          onPress={unknown || over !== null ? onClose : onCancel}
        >
          {unknown || over !== null ? "Close" : cancelLabel}
        </Button>
        {closeOnly ? null : (
          <Button type="submit" className={`${primaryStyle} flex-1`} isPending={primary.pending}>
            {primary.label}
          </Button>
        )}
      </div>
    </div>
  );
}
