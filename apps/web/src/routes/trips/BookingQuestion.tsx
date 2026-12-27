import { type FormEvent, useEffect, useRef } from "react";
import { Heading } from "react-aria-components";
import type { TripChange } from "../../api/trips.ts";
import type { Booking } from "./booking-labels.ts";
import { SaveBar } from "./SaveBar.tsx";
import { Sheet } from "./Sheet.tsx";
import { isLocked } from "./saving.ts";
import { BUTTON_DANGER } from "./ui.tsx";
import { submitSave, useSaver } from "./use-saver.ts";

export type BookingTask = "cancel" | "remove";

const QUESTION: Record<BookingTask, { verb: string; button: string; effect: string }> = {
  cancel: {
    verb: "Cancel",
    button: "Cancel booking",
    effect:
      "It comes off your days, and its planned stops are no longer booked. You can restore it later.",
  },
  remove: {
    verb: "Remove",
    button: "Remove",
    effect: "It is deleted from this trip. You can't undo this.",
  },
};

interface BookingQuestionProps {
  tripId: string;
  booking: Booking;
  task: BookingTask;
  /** The booking was removed on another device. */
  gone: boolean;
  reread: () => Promise<boolean>;
  onSaved: (fresh: boolean) => void;
  onCancel: () => void;
  onClose: () => void;
}

/** Files are never restored, so the question that removes them says so. A cancelled booking keeps them. */
function filesToo(task: BookingTask, { files }: Booking): string {
  if (task === "cancel" || files.length === 0) return "";
  return files.length === 1 ? " Its file goes with it." : " Its files go with it.";
}

/** Asks once before a booking is cancelled or removed. */
export function BookingQuestion({
  tripId,
  booking,
  task,
  gone,
  reread,
  onSaved,
  onCancel,
  onClose,
}: BookingQuestionProps) {
  const { verb, button, effect } = QUESTION[task];
  const saver = useSaver({ reread, onSaved: (_write, fresh) => onSaved(fresh) });
  const question = useRef<HTMLHeadingElement>(null);
  useEffect(() => question.current?.focus(), []);
  const over =
    gone && saver.state.phase === "refused" && saver.state.fresh
      ? `${booking.title} was removed from this trip, so there is nothing left to change.`
      : null;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const bookingId = booking.id;
    const change: TripChange =
      task === "remove"
        ? { type: "booking.remove", bookingId }
        : { type: "booking.update", bookingId, status: "cancelled" };
    submitSave(event.currentTarget, saver, () => {
      void saver.save(() => ({ kind: "changes", tripId, body: { changes: [change] } }));
    });
  };
  const onEscape = () => {
    if (saver.state.phase === "unknown" || over !== null) onClose();
    else if (!isLocked(saver.state)) onCancel();
  };

  return (
    <Sheet onEscape={onEscape}>
      <form noValidate onSubmit={submit} className="flex flex-col gap-5 p-6">
        <div className="flex flex-col gap-2">
          <Heading
            slot="title"
            ref={question}
            tabIndex={-1}
            className="text-xl font-bold text-ink outline-none wrap-anywhere"
          >
            {verb} {booking.title}?
          </Heading>
          <p className="text-ink-dim">
            {effect}
            {filesToo(task, booking)}
          </p>
          <p className="text-ink">
            Nothing is cancelled with the provider. To get out of the reservation itself, contact
            them.
          </p>
        </div>
        <SaveBar
          saver={saver}
          label={button}
          cancelLabel="Keep it"
          primaryStyle={BUTTON_DANGER}
          over={over}
          onCancel={onCancel}
          onClose={onClose}
        />
      </form>
    </Sheet>
  );
}
