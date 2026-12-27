import { type ReactNode, type Ref, useCallback, useEffect, useId, useRef, useState } from "react";

/*
 * The trip screens' shared look: one set of button, card and field styles. Every control is at least
 * 44 px high and every input uses 16 px text, so a phone doesn't zoom in when it is tapped. Colours
 * are token colours only.
 */

/** Shown only when focus should be visible (a keyboard, not a tap). */
export const FOCUS_RING = "outline-ink outline-offset-2 focus-visible:outline-3";

const BUTTON = `inline-flex min-h-11 min-w-11 touch-manipulation items-center justify-center gap-2 rounded-xl py-2 text-base font-semibold ${FOCUS_RING}`;

export const BUTTON_PRIMARY = `${BUTTON} px-5 bg-ink text-surface hover:bg-ink-hover`;
export const BUTTON_SECONDARY = `${BUTTON} px-5 border border-border-strong bg-surface text-ink hover:bg-surface-hover`;
export const BUTTON_DANGER = `${BUTTON} px-5 bg-bad text-surface`;
/** A quiet text button for something done rarely. Its text lines up with the fields above it. */
const QUIET = `${BUTTON} -ml-2 px-2 self-start underline underline-offset-4 disabled:text-ink-muted disabled:no-underline`;
export const BUTTON_QUIET = `${QUIET} text-ink-soft hover:text-ink`;
export const BUTTON_QUIET_DANGER = `${QUIET} text-bad`;
/** A wide dashed button that adds one more of what is above it. */
export const BUTTON_ADD = `${BUTTON} w-full px-5 rounded-2xl border border-dashed border-border-dashed text-ink hover:bg-surface-hover`;

export const CARD = "rounded-2xl border border-border bg-surface";

/** Text and the native parts of an input stay readable while a form is locked. */
export const INPUT = `block min-h-11 w-full min-w-0 appearance-none rounded-xl border border-border-strong bg-surface px-3 py-2 text-base text-ink placeholder:text-ink-dim ${FOCUS_RING} disabled:bg-surface-muted disabled:text-ink-soft disabled:opacity-100 aria-invalid:border-bad`;

export function FieldError({ id, children }: { id: string; children: ReactNode }) {
  return (
    <p id={id} className="text-sm text-bad">
      {children}
    </p>
  );
}

interface FieldProps {
  label: string;
  error?: string | undefined;
  /** A short line under the field, for example the zone a time is in. */
  hint?: string | undefined;
  children: (field: {
    id: string;
    "aria-invalid": true | undefined;
    "aria-describedby": string | undefined;
  }) => ReactNode;
}

/** A label, a field, and the hint and error linked to it. */
export function Field({ label, error, hint, children }: FieldProps) {
  const id = useId();
  const described = [hint ? `${id}-hint` : "", error ? `${id}-error` : ""]
    .filter(Boolean)
    .join(" ");
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-sm font-semibold text-ink-soft">
        {label}
      </label>
      {children({
        id,
        "aria-invalid": error ? true : undefined,
        "aria-describedby": described === "" ? undefined : described,
      })}
      {hint ? (
        <p id={`${id}-hint`} className="text-sm text-ink-dim">
          {hint}
        </p>
      ) : null}
      {error ? <FieldError id={`${id}-error`}>{error}</FieldError> : null}
    </div>
  );
}

interface InputFieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** Dates and times use the phone's own pickers; their values are already local text. */
  type?: "text" | "date" | "time";
  inputMode?: "numeric" | "decimal";
  /** Capital letters on the phone's keyboard, for a code. */
  capitals?: boolean;
  /** Tells a form which of its fields this is. */
  name?: string;
  error?: string | undefined;
  hint?: string | undefined;
  /** The id of a message elsewhere that also explains this field. */
  describedBy?: string | undefined;
  autoFocus?: boolean;
}

export function InputField({
  label,
  value,
  onChange,
  type = "text",
  inputMode,
  capitals = false,
  name,
  error,
  hint,
  describedBy,
  autoFocus = false,
}: InputFieldProps) {
  return (
    <Field label={label} error={error} hint={hint}>
      {(field) => (
        <input
          id={field.id}
          aria-invalid={field["aria-invalid"] ?? (describedBy ? true : undefined)}
          aria-describedby={
            [field["aria-describedby"], describedBy].filter(Boolean).join(" ") || undefined
          }
          type={type}
          inputMode={inputMode}
          autoCapitalize={capitals ? "characters" : undefined}
          name={name}
          autoComplete="off"
          // biome-ignore lint/a11y/noAutofocus: only the first field of something just opened
          autoFocus={autoFocus}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          className={INPUT}
        />
      )}
    </Field>
  );
}

/** The phone's own picker, with a mark that shows it opens a list. */
export function SelectField({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: readonly { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  return (
    <Field label={label}>
      {(field) => (
        <div className="relative">
          <select
            {...field}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            className={`${INPUT} pr-12`}
          >
            {options.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <span className="pointer-events-none absolute inset-y-0 right-0 flex w-11 items-center justify-center text-ink-soft">
            <DownIcon />
          </span>
        </div>
      )}
    </Field>
  );
}

/** A row to tick. The whole row is the checkbox, so it is easy to tap. */
export function CheckField({
  label,
  hint,
  checked,
  onChange,
  describedBy,
}: {
  label: string;
  hint?: string | undefined;
  checked: boolean;
  onChange: (checked: boolean) => void;
  describedBy?: string | undefined;
}) {
  const id = useId();
  const described = [hint ? `${id}-hint` : "", describedBy].filter(Boolean).join(" ");
  return (
    <div className="relative flex min-h-11 items-center gap-3 py-1.5">
      <input
        id={id}
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        aria-describedby={described || undefined}
        className={`${FOCUS_RING} peer absolute inset-0 size-full touch-manipulation appearance-none rounded-xl text-base`}
      />
      <span
        aria-hidden="true"
        className="pointer-events-none flex size-6 shrink-0 items-center justify-center rounded-md border border-border-strong bg-surface text-surface peer-checked:border-ink peer-checked:bg-ink peer-disabled:border-border peer-checked:peer-disabled:bg-ink-muted"
      >
        <CheckIcon />
      </span>
      <span className="pointer-events-none min-w-0">
        <label htmlFor={id} className="block font-semibold text-ink wrap-anywhere">
          {label}
        </label>
        {hint ? (
          <span id={`${id}-hint`} className="block text-sm text-ink-dim">
            {hint}
          </span>
        ) : null}
      </span>
    </div>
  );
}

/** Puts focus on a screen's title when the screen opens. */
export function useTitleFocus(): Ref<HTMLHeadingElement> {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus({ preventScroll: true }), []);
  return title;
}

/** Moves focus to the first field with an error, or to a message about no single field. */
export function focusFirstError(form: HTMLElement | null): void {
  form?.querySelector<HTMLElement>('[aria-invalid="true"], [data-form-error]')?.focus();
}

/** A problem a whole screen or form has, with what to do about it. */
export function Problem({
  title,
  children,
  action,
}: {
  title?: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div
      role="alert"
      className="flex flex-col items-start gap-3 rounded-2xl border border-border-strong bg-bad-tint p-4 text-bad"
    >
      <div>
        {title ? <h2 className="font-semibold">{title}</h2> : null}
        <p>{children}</p>
      </div>
      {action}
    </div>
  );
}

export interface StatusMessage {
  /** A new number shows the same words again. */
  id: number;
  text: string;
}

/** The latest message and a way to show the next one. */
export function useStatusMessage(): [StatusMessage | null, (text: string) => void] {
  const [message, setMessage] = useState<StatusMessage | null>(null);
  const announce = useCallback(
    (text: string) => setMessage((last) => ({ id: (last?.id ?? 0) + 1, text })),
    [],
  );
  return [message, announce];
}

/**
 * What just happened, at the bottom of the screen. The region is always there, so a screen reader
 * announces each message. The message fades after a few seconds and never takes a tap.
 */
export function StatusRegion({ message }: { message: StatusMessage | null }) {
  return (
    <div
      role="status"
      className="pointer-events-none fixed inset-x-0 bottom-[calc(var(--shell-tab-bar)+0.75rem)] z-10 flex justify-center px-6 md:bottom-6"
    >
      {message ? (
        <p
          key={message.id}
          className="rounded-full border border-border-strong bg-banner px-4 py-2 text-center text-banner-ink opacity-0 transition-opacity delay-[4s] duration-500 starting:opacity-100"
        >
          {message.text}
        </p>
      ) : null}
    </div>
  );
}

/** A screen's title. Focus can be put on it when the screen opens, so it has no ring of its own. */
export function ScreenTitle({
  children,
  ref,
}: {
  children: ReactNode;
  ref?: Ref<HTMLHeadingElement>;
}) {
  return (
    <h1
      ref={ref}
      tabIndex={-1}
      className="min-w-0 text-2xl font-bold tracking-tight text-ink outline-none wrap-anywhere"
    >
      {children}
    </h1>
  );
}

function Icon({ path }: { path: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className="size-4"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={path} />
    </svg>
  );
}

export const PlusIcon = () => <Icon path="M8 3v10M3 8h10" />;
export const BackIcon = () => <Icon path="M10 3 5 8l5 5" />;
export const CheckIcon = () => <Icon path="m3 8 4 4 6-8" />;
export const DownIcon = () => <Icon path="m4 6 4 4 4-4" />;
