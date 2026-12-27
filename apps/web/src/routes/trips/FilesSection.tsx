import { MAX_BOOKING_FILES } from "@whenture/contracts";
import { useEffect, useRef, useState } from "react";
import { Button } from "react-aria-components";
import type { BookingFile } from "../../api/trips.ts";
import { checkFile, FILES_FULL, PICKER_TYPES, sizeText } from "./booking-files.ts";
import type { Booking } from "./booking-labels.ts";
import { AddFile, OpenFile, RemoveFile } from "./FileDialogs.tsx";
import { BUTTON_ADD, BUTTON_QUIET_DANGER, BUTTON_SECONDARY, CARD, PlusIcon } from "./ui.tsx";

const TITLE_ID = "booking-files";
const ADD_ID = "add-file";
const PROBLEM_ID = "add-file-problem";
/** These buttons are looked up, because a tap on an iPhone doesn't focus the one it lands on. */
const openId = (fileId: string) => `open-${fileId}`;
const removeId = (fileId: string) => `remove-${fileId}`;

type Asking =
  /** `choice` tells one chosen file from the next, so a dialog never changes the file it sends. */
  | { task: "add"; file: File; choice: number }
  | { task: "open"; file: BookingFile }
  | { task: "remove"; file: BookingFile };

/** Files are listed oldest first, then by id. */
const listedBefore = (a: BookingFile, b: BookingFile) =>
  a.addedAt < b.addedAt || (a.addedAt === b.addedAt && a.id < b.id);

/** The files after where `removed` was listed, nearest first, then those before it, nearest first. */
function nearby(files: readonly BookingFile[], removed: BookingFile): string[] {
  const after = files.filter((file) => listedBefore(removed, file));
  const before = files.filter((file) => listedBefore(file, removed)).reverse();
  return [...after, ...before].map(({ id }) => openId(id));
}

interface FilesSectionProps {
  tripId: string;
  booking: Booking;
  canEdit: boolean;
  /** What is shown may be from before the last change, so nothing more can be changed yet. */
  waiting: boolean;
  /** Another change to this booking may or may not have been saved: only its own answers are offered. */
  settling: boolean;
  /** Goes up as soon as another change to the booking starts, before `settling` can say so. */
  elsewhere: { readonly current: number };
  reread: () => Promise<boolean>;
  announce: (text: string) => void;
  setSavedUnread: () => void;
  /** Reads everything again after an unknown result, and says so. */
  showLatest: () => void;
}

/** The files on a booking. Everyone on the trip can open them. */
export function FilesSection({
  tripId,
  booking,
  canEdit,
  waiting,
  settling,
  elsewhere,
  reread,
  announce,
  setSavedUnread,
  showLatest,
}: FilesSectionProps) {
  const { files } = booking;
  const full = files.length >= MAX_BOOKING_FILES;
  const picker = useRef<HTMLInputElement>(null);
  const [lastProblem, setProblem] = useState<string | null>(null);
  // Once a file is removed there is room again.
  const problem = lastProblem === FILES_FULL && !full ? null : lastProblem;
  const [asking, setAsking] = useState<Asking | null>(null);
  /** The latest choice being checked. An earlier one that finishes late is dropped. */
  const choice = useRef(0);
  /** What a check that finishes late compares with. */
  const now = useRef({ canChoose: false, asking });
  const isGone = ({ id }: BookingFile) => !files.some((file) => file.id === id);

  /** The ids focus goes to next: the first one that is there. After a removal, `removed` adds the
   * files nearest to it on the list as read again. */
  const [focusOn, setFocusOn] = useState<{ ids: readonly string[]; removed?: BookingFile } | null>(
    null,
  );
  const listed = useRef(files);
  listed.current = files;
  // After the change is on screen: until then the page behind a dialog can't take focus.
  useEffect(() => {
    if (focusOn === null) return;
    const { ids, removed } = focusOn;
    // The files as read again, even if the rest of the plan could not be. Still listed, the removed
    // file says that they could not be read either.
    const stale = removed !== undefined && listed.current.some(({ id }) => id === removed.id);
    const near = removed === undefined ? [] : stale ? [TITLE_ID] : nearby(listed.current, removed);
    const found = [...near, ...ids, ADD_ID, TITLE_ID].map((id) => document.getElementById(id));
    found.find((element) => element !== null && !element.matches(":disabled"))?.focus();
    setFocusOn(null);
  }, [focusOn]);

  // Another traveler can change this one's role meanwhile. The booking's page says so.
  const allowed = canEdit || asking?.task === "open";
  const canAdd = canEdit && booking.status !== "cancelled";
  // As for the Add file button: not while another change is unresolved or not read again.
  const canChoose = canAdd && !waiting;
  now.current = { canChoose, asking };
  // A file still being checked when adding stops being allowed is dropped, even if it is allowed again.
  useEffect(() => {
    if (!canChoose) choice.current += 1;
  }, [canChoose]);
  useEffect(() => {
    if (!allowed) setAsking(null);
  }, [allowed]);

  const choose = async (chosen: File | undefined) => {
    if (chosen === undefined) return;
    choice.current += 1;
    const mine = choice.current;
    const started = elsewhere.current;
    const checked = await checkFile(chosen);
    // A newer choice, a dialog that is open now, a role or status that no longer allows adding, or
    // another change to the booking that started meanwhile or is unresolved.
    const late = mine !== choice.current || started !== elsewhere.current;
    if (late || now.current.asking !== null || !now.current.canChoose) return;
    if ("problem" in checked) setProblem(checked.problem);
    else setAsking({ task: "add", file: checked.file, choice: mine });
  };
  const leave = (...focus: string[]) => {
    setAsking(null);
    setFocusOn({ ids: focus });
  };
  const saved = (text: string, fresh: boolean, removed?: BookingFile) => {
    if (!fresh) setSavedUnread();
    announce(text);
    setAsking(null);
    // After a removal, the files as read again decide.
    if (removed !== undefined) setFocusOn({ ids: [], removed });
    else setFocusOn({ ids: fresh ? [] : [TITLE_ID] });
  };
  const leaveAndRead = (...focus: string[]) => {
    leave(...focus);
    showLatest();
  };

  return (
    <section aria-labelledby={TITLE_ID} className={`${CARD} flex flex-col gap-3 p-4`}>
      <div>
        <h2 id={TITLE_ID} tabIndex={-1} className="text-lg font-semibold text-ink outline-none">
          Files
        </h2>
        <p className="text-sm text-ink-dim">
          Everyone on this trip can open these files. Keep your original too.
        </p>
      </div>
      {files.length === 0 ? (
        <p className="text-ink-dim">No files yet</p>
      ) : (
        <ol className="flex flex-col divide-y divide-border">
          {files.map((file) => (
            <li key={file.id} className="flex flex-col gap-1 py-3 first:pt-0 last:pb-0">
              <p className="font-semibold text-ink wrap-anywhere">{file.name}</p>
              <p className="text-sm text-ink-dim">{sizeText(file.sizeBytes)}</p>
              <div className="flex items-center justify-between gap-3">
                <Button
                  id={openId(file.id)}
                  aria-label={`Open ${file.name}`}
                  className={`${BUTTON_SECONDARY} disabled:text-ink-muted`}
                  isDisabled={settling}
                  onPress={() => setAsking({ task: "open", file })}
                >
                  Open
                </Button>
                {canEdit ? (
                  <Button
                    id={removeId(file.id)}
                    aria-label={`Remove ${file.name}`}
                    className={BUTTON_QUIET_DANGER}
                    isDisabled={waiting}
                    onPress={() => setAsking({ task: "remove", file })}
                  >
                    Remove
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ol>
      )}
      {canAdd ? (
        <>
          <input
            ref={picker}
            type="file"
            accept={PICKER_TYPES}
            hidden
            onChange={(event) => void choose(event.target.files?.[0])}
          />
          <div role="alert" id={PROBLEM_ID} className="empty:-mb-3">
            {problem === null ? null : (
              <p className="rounded-xl bg-bad-tint p-3 text-bad wrap-anywhere">{problem}</p>
            )}
          </div>
          <Button
            id={ADD_ID}
            {...(problem === null ? {} : { "aria-describedby": PROBLEM_ID })}
            className={`${BUTTON_ADD} disabled:text-ink-muted`}
            isDisabled={waiting}
            onPress={() => {
              setProblem(full ? FILES_FULL : null);
              if (full || picker.current === null) return;
              // Without this, choosing the same file again would change nothing.
              picker.current.value = "";
              picker.current.click();
            }}
          >
            <PlusIcon />
            Add file
          </Button>
        </>
      ) : null}
      {asking?.task === "add" && canEdit ? (
        <AddFile
          key={asking.choice}
          tripId={tripId}
          bookingId={booking.id}
          file={asking.file}
          full={full}
          cancelled={booking.status === "cancelled"}
          reread={reread}
          onSaved={(fresh) => saved(`Added ${asking.file.name}`, fresh)}
          onCancel={() => leave()}
          onClose={() => leaveAndRead()}
        />
      ) : null}
      {asking?.task === "remove" && canEdit ? (
        <RemoveFile
          tripId={tripId}
          file={asking.file}
          gone={isGone(asking.file)}
          reread={reread}
          onSaved={(fresh) => saved(`Removed ${asking.file.name}`, fresh, asking.file)}
          onCancel={() => leave(removeId(asking.file.id))}
          onClose={() => leaveAndRead(removeId(asking.file.id))}
        />
      ) : null}
      {asking?.task === "open" ? (
        <OpenFile
          tripId={tripId}
          file={asking.file}
          gone={isGone(asking.file)}
          reread={reread}
          onClose={() => leave(openId(asking.file.id))}
        />
      ) : null}
    </section>
  );
}
