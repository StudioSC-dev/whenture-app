import { type FormEvent, type ReactNode, type Ref, useEffect, useRef } from "react";
import { Heading } from "react-aria-components";
import { SaveBar } from "./SaveBar.tsx";
import { Sheet } from "./Sheet.tsx";
import { isLocked } from "./saving.ts";
import { submitSave, type TripSaver } from "./use-saver.ts";

/** A dialog's title. Give it focus when the dialog opens, so its words are read first. */
export function SheetTitle({
  children,
  ref,
}: {
  children: ReactNode;
  ref: Ref<HTMLHeadingElement>;
}) {
  return (
    <Heading
      slot="title"
      ref={ref}
      tabIndex={-1}
      className="text-xl font-bold text-ink outline-none wrap-anywhere"
    >
      {children}
    </Heading>
  );
}

interface SaveSheetProps {
  title: string;
  children: ReactNode;
  saver: TripSaver;
  /** The main button's words. */
  label: string;
  cancelLabel?: string;
  primaryStyle?: string;
  /** Why this can't be done any more, see `SaveBar`. */
  over: string | null;
  /** Sends the change. The main button does this, unless the last try has to be settled first. */
  save: () => void;
  onCancel: () => void;
  onClose: () => void;
}

/** Asks once before one change that has no fields to fill in. */
export function SaveSheet({
  title,
  children,
  saver,
  over,
  save,
  onCancel,
  onClose,
  ...bar
}: SaveSheetProps) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitSave(event.currentTarget, saver, save);
  };
  const onEscape = () => {
    if (saver.state.phase === "unknown" || over !== null) onClose();
    else if (!isLocked(saver.state)) onCancel();
  };

  return (
    <Sheet onEscape={onEscape}>
      <form noValidate onSubmit={submit} className="flex flex-col gap-5 p-6">
        <div className="flex flex-col gap-2">
          <SheetTitle ref={heading}>{title}</SheetTitle>
          {children}
        </div>
        <SaveBar saver={saver} over={over} onCancel={onCancel} onClose={onClose} {...bar} />
      </form>
    </Sheet>
  );
}
