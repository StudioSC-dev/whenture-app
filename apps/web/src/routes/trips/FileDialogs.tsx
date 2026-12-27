import { useEffect, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { api } from "../../api/index.ts";
import {
  type BookingFile,
  readBookingFile,
  TripReadError,
  UPLOAD_TIMEOUT_MS,
} from "../../api/trips.ts";
import { FILES_FULL, sizeText } from "./booking-files.ts";
import { uuidv7 } from "./ids.ts";
import { SaveSheet, SheetTitle } from "./SaveSheet.tsx";
import { Sheet } from "./Sheet.tsx";
import { isLocked } from "./saving.ts";
import { BUTTON_DANGER, BUTTON_PRIMARY, BUTTON_SECONDARY } from "./ui.tsx";
import { type TripSaver, useSaver } from "./use-saver.ts";

interface ChangeProps {
  tripId: string;
  reread: () => Promise<boolean>;
  onSaved: (fresh: boolean) => void;
  onCancel: () => void;
  onClose: () => void;
}

/**
 * Why the same file can't be added now, or null while it can, or may have been already. The stricter
 * answer comes first: an upload that may have been applied keeps its own "Try again", and a booking
 * known to be cancelled or full takes no file whatever else is true.
 */
function cannotAdd({ state }: TripSaver, full: boolean, cancelled: boolean): string | null {
  const refused = state.phase === "refused";
  if (isLocked(state)) return null;
  if (cancelled) return "This booking was cancelled, so files can't be added to it.";
  if (full) return FILES_FULL;
  if (refused && !state.fresh) return null;
  if (!refused) return null;
  // The booking was just read and is still there, so the API has nowhere to keep files.
  if (state.code === "not_found") return "Files can't be added right now.";
  if (state.code === "invalid_request") return "This file wasn't accepted. Choose another one.";
  return null;
}

/** Asks once before a chosen file is added. The file is already checked and in memory. */
export function AddFile({
  bookingId,
  file: chosen,
  full,
  cancelled,
  ...props
}: ChangeProps & { bookingId: string; file: File; full: boolean; cancelled: boolean }) {
  const { tripId, reread, onSaved } = props;
  // The file and its id stay those of the first try, whatever is chosen later.
  const [file] = useState(chosen);
  const [id] = useState(() => uuidv7());
  const saver = useSaver({
    reread,
    onSaved: (_write, fresh) => onSaved(fresh),
    timeoutMs: UPLOAD_TIMEOUT_MS,
  });
  return (
    <SaveSheet
      title="Add this file?"
      saver={saver}
      label="Add file"
      over={cannotAdd(saver, full, cancelled)}
      save={() => void saver.save(() => ({ kind: "file", tripId, bookingId, id, file }))}
      onCancel={props.onCancel}
      onClose={props.onClose}
    >
      <p className="font-semibold text-ink wrap-anywhere">{file.name}</p>
      <p className="text-ink-dim">{sizeText(file.size)}</p>
    </SaveSheet>
  );
}

/** Asks once before a file is removed. `gone` says that it isn't on the booking any more. */
export function RemoveFile({
  file,
  gone,
  ...props
}: ChangeProps & { file: BookingFile; gone: boolean }) {
  const { tripId, reread, onSaved } = props;
  const saver = useSaver({ reread, onSaved: (_write, fresh) => onSaved(fresh) });
  // Once a read shows it gone, only Close is left, even if the rest of the plan could not be read; a
  // removal that may have been sent can still be tried again with its own key.
  const { phase } = saver.state;
  const settled = phase === "editing" || phase === "offline" || phase === "refused";
  const over =
    gone && settled
      ? `${file.name} was already removed, so there is nothing left to change.`
      : null;
  const changes = [{ type: "file.remove" as const, fileId: file.id }];
  return (
    <SaveSheet
      title={`Remove ${file.name}?`}
      saver={saver}
      label="Remove"
      cancelLabel="Keep it"
      primaryStyle={BUTTON_DANGER}
      over={over}
      save={() => void saver.save(() => ({ kind: "changes", tripId, body: { changes } }))}
      onCancel={props.onCancel}
      onClose={props.onClose}
    >
      <p className="text-ink-dim">It is deleted from this trip. You can't undo this.</p>
    </SaveSheet>
  );
}

type Opened =
  | { phase: "opening" }
  | { phase: "open"; blob: Blob; url: string }
  /** `missing` says that the API has no such file, though the booking is still there. */
  | { phase: "failed"; missing: boolean };

/** Opens the phone's share sheet. Where a browser has none for files, it downloads the file. */
async function shareOrSave({ name }: BookingFile, blob: Blob, url: string): Promise<void> {
  const files = [new File([blob], name, { type: blob.type })];
  if (navigator.canShare?.({ files })) {
    try {
      await navigator.share({ files });
      return;
    } catch (error) {
      // The traveler closed the sheet.
      if (error instanceof DOMException && error.name === "AbortError") return;
    }
  }
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
}

/**
 * One file, fetched when the dialog opens: the sign-in goes with the request, and a share sheet needs
 * a tap of its own after it. The bytes are let go when the dialog closes.
 */
export function OpenFile({
  tripId,
  file,
  gone,
  reread,
  onClose,
}: {
  tripId: string;
  file: BookingFile;
  gone: boolean;
  reread: () => Promise<boolean>;
  onClose: () => void;
}) {
  const [opened, setOpened] = useState<Opened>({ phase: "opening" });
  const [tries, setTries] = useState(1);
  const [broken, setBroken] = useState(false);
  const [sharing, setSharing] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);

  const latest = useRef(reread);
  latest.current = reread;
  // biome-ignore lint/correctness/useExhaustiveDependencies: each try fetches the file again
  useEffect(() => {
    const abort = new AbortController();
    let url: string | undefined;
    const show = (next: Opened) => {
      if (!abort.signal.aborted) setOpened(next);
    };
    const open = async () => {
      // Removed meanwhile: what was fetched is let go, and nothing is fetched again.
      if (gone) return show({ phase: "failed", missing: true });
      show({ phase: "opening" });
      try {
        const blob = await readBookingFile(api, tripId, file, abort.signal);
        if (abort.signal.aborted) return;
        url = URL.createObjectURL(blob);
        show({ phase: "open", blob, url });
      } catch (error) {
        if (abort.signal.aborted) return;
        const missing = error instanceof TripReadError && error.status === 404;
        show({ phase: "failed", missing: missing && (await latest.current()) });
      }
    };
    void open();
    return () => {
      abort.abort();
      if (url !== undefined) URL.revokeObjectURL(url);
    };
  }, [tripId, file, tries, gone]);

  const image = file.contentType.startsWith("image/");
  const removed = opened.phase === "failed" && opened.missing && gone;
  return (
    <Sheet onEscape={onClose}>
      <div className="flex min-h-0 flex-col gap-4 p-6">
        <div>
          <SheetTitle ref={title}>{file.name}</SheetTitle>
          <p className="text-ink-dim">{sizeText(file.sizeBytes)}</p>
        </div>
        {opened.phase === "opening" ? (
          <p role="status" className="text-ink-dim">
            Opening
          </p>
        ) : null}
        {opened.phase === "failed" ? (
          <p role="alert" className="rounded-xl bg-bad-tint p-3 text-bad">
            {removed
              ? "This file was removed."
              : opened.missing
                ? "This file can't be opened right now."
                : navigator.onLine
                  ? "This file could not be opened."
                  : "You're offline, so this file could not be opened."}
          </p>
        ) : null}
        {opened.phase === "open" && image && !broken ? (
          <div className="min-h-0 overflow-y-auto overscroll-contain rounded-xl">
            <img
              src={opened.url}
              alt={file.name}
              onError={() => setBroken(true)}
              className="mx-auto h-auto max-w-full"
            />
          </div>
        ) : null}
        {opened.phase === "open" && image && broken ? (
          <p className="text-ink">This image can't be shown here.</p>
        ) : null}
        <div className="flex gap-3">
          <Button className={`${BUTTON_SECONDARY} flex-1`} onPress={onClose}>
            Close
          </Button>
          {opened.phase === "failed" && !removed ? (
            <Button className={`${BUTTON_PRIMARY} flex-1`} onPress={() => setTries(tries + 1)}>
              Try again
            </Button>
          ) : null}
          {opened.phase === "open" && (!image || broken) ? (
            <Button
              className={`${BUTTON_PRIMARY} flex-1`}
              isPending={sharing}
              onPress={() => {
                setSharing(true);
                void shareOrSave(file, opened.blob, opened.url).finally(() => setSharing(false));
              }}
            >
              Share or save
            </Button>
          ) : null}
        </div>
      </div>
    </Sheet>
  );
}
