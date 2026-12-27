import { useEffect, useId, useState } from "react";
import { type Airport, type AirportTable, airportLine, searchAirports } from "./airports.ts";
import { FieldError, INPUT } from "./ui.tsx";

interface AirportFieldProps {
  value: string;
  /** Null while the table is on its way or after it failed: the field is then plain text. */
  table: AirportTable | null;
  /** The airport whose code is the text, named under the field. */
  chosen: Airport | null;
  /** Tells a form which of its fields this is. */
  name: string;
  error: string | undefined;
  onChange: (text: string) => void;
}

/**
 * A flight end's airport: a code typed by hand, or found by its code, name or city. The text is kept
 * as typed, also on leaving the field. Picking a row puts its code in the field. Enter picks the row
 * chosen with the arrow keys, and otherwise sends the form, as in any other field.
 */
export function AirportField({ value, table, chosen, name, error, onChange }: AirportFieldProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState<number | null>(null);
  const rows = open ? searchAirports(table, value) : [];
  const listed = rows.length > 0;
  const current = active !== null && active < rows.length ? active : null;
  // The row chosen with the arrow keys is always on screen, moved there as little as possible.
  useEffect(() => {
    if (current !== null)
      document.getElementById(`${id}-${current}`)?.scrollIntoView({ block: "nearest" });
  }, [id, current]);
  const pick = (row: Airport) => {
    setOpen(false);
    setActive(null);
    // Values follow a change of the text; picking the airport the text already names is none.
    if (row.code !== value) onChange(row.code);
  };
  const described = [`${id}-hint`, chosen ? `${id}-chosen` : "", error ? `${id}-error` : ""]
    .filter(Boolean)
    .join(" ");
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-sm font-semibold text-ink-soft">
        Airport
      </label>
      <div className="relative">
        <input
          id={id}
          role="combobox"
          aria-expanded={listed}
          aria-controls={`${id}-list`}
          aria-autocomplete="list"
          aria-activedescendant={current === null ? undefined : `${id}-${current}`}
          aria-invalid={error ? true : undefined}
          aria-describedby={described}
          autoCapitalize="characters"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          name={name}
          value={value}
          onChange={(event) => {
            setOpen(true);
            setActive(null);
            onChange(event.target.value);
          }}
          onKeyDown={(event) => {
            if (!listed) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const down = event.key === "ArrowDown";
              const from = current ?? (down ? -1 : 0);
              setActive((from + (down ? 1 : rows.length - 1)) % rows.length);
            } else if (event.key === "Enter" && current !== null) {
              const row = rows[current];
              if (row === undefined) return;
              event.preventDefault();
              pick(row);
            } else if (event.key === "Escape") {
              event.preventDefault();
              setOpen(false);
              setActive(null);
            }
          }}
          onBlur={() => {
            setOpen(false);
            setActive(null);
          }}
          className={INPUT}
        />
        <div
          id={`${id}-list`}
          role="listbox"
          aria-label="Airports"
          hidden={!listed}
          className="absolute inset-x-0 top-full z-10 mt-1 overflow-hidden rounded-2xl border border-border-strong bg-surface p-1 shadow-lg"
        >
          {rows.map((row, index) => (
            // biome-ignore lint/a11y/useKeyWithClickEvents: the field's arrow keys and Enter pick a row
            <div
              key={row.code}
              id={`${id}-${index}`}
              role="option"
              tabIndex={-1}
              aria-label={`${row.code} ${airportLine(row)}`}
              aria-selected={index === current}
              data-focused={index === current ? true : undefined}
              // A tap on a row must not take focus from the field before the row is picked.
              onPointerDown={(event) => event.preventDefault()}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => pick(row)}
              className="flex min-h-11 cursor-default items-center gap-3 rounded-xl px-3 py-2 text-base text-ink outline-ink -outline-offset-2 hover:bg-surface-hover data-focused:bg-surface-hover data-focused:outline-2"
            >
              <span className="w-10 shrink-0 font-semibold">{row.code}</span>
              <span className="min-w-0">{airportLine(row)}</span>
            </div>
          ))}
        </div>
      </div>
      <p id={`${id}-hint`} className="text-sm text-ink-dim">
        Code, name or city
      </p>
      {chosen ? (
        <p id={`${id}-chosen`} className="font-semibold text-ink">
          {airportLine(chosen)}
        </p>
      ) : null}
      {error ? <FieldError id={`${id}-error`}>{error}</FieldError> : null}
    </div>
  );
}
