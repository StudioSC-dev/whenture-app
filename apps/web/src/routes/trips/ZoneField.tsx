import { useMemo } from "react";
import {
  Button,
  ComboBox,
  FieldError,
  Input,
  Label,
  ListBox,
  ListBoxItem,
  Popover,
} from "react-aria-components";
import { DownIcon, INPUT } from "./ui.tsx";
import { browserZones, type ZoneChoice, zoneMatches, zoneNamed } from "./zones.ts";

/**
 * A city's time zone: a list that is searched by typing. `zone` is the zone to show, whether it was
 * picked or filled in. Emptying the field keeps it empty while the traveler types; leaving it empty
 * lets it fill itself in again. A zone typed or pasted in full is picked there and then, as if from
 * the list. Any other text goes back to the last picked zone on leaving the field.
 */
export function ZoneField({
  label = "Time zone",
  zone,
  choice,
  error,
  isDisabled,
  onChange,
}: {
  /** Says whose zone it is, when a form has several. */
  label?: string;
  zone: string | null;
  choice: ZoneChoice;
  error: string | undefined;
  isDisabled: boolean;
  onChange: (choice: ZoneChoice) => void;
}) {
  const items = useMemo(() => {
    const zones = browserZones();
    // A zone this browser doesn't list still shows, as it is.
    const all = zone === null || zones.includes(zone) ? zones : [...zones, zone];
    return all.map((id) => ({ id }));
  }, [zone]);
  return (
    <ComboBox
      value={zone}
      onChange={(key) =>
        onChange(key === null ? { kind: "cleared" } : { kind: "picked", zone: String(key) })
      }
      onBlur={() => {
        if (choice.kind === "cleared") onChange({ kind: "auto" });
      }}
      defaultItems={items}
      defaultFilter={zoneMatches}
      isInvalid={error !== undefined}
      isDisabled={isDisabled}
      validationBehavior="aria"
      className="flex min-w-0 flex-col gap-1"
    >
      <Label className="text-sm font-semibold text-ink-soft">{label}</Label>
      <div className="relative">
        <Input
          autoComplete="off"
          placeholder="Search"
          className={`${INPUT} pr-12`}
          // This can't wait until the field is left: the list also closes, and puts the old text
          // back, when the page scrolls.
          onInput={({ currentTarget }) => {
            const named = zoneNamed(
              currentTarget.value,
              items.map(({ id }) => id),
            );
            if (named !== null && named !== zone) onChange({ kind: "picked", zone: named });
          }}
        />
        <Button className="absolute inset-y-0 right-0 flex w-11 touch-manipulation items-center justify-center rounded-xl text-ink-soft">
          <DownIcon />
        </Button>
      </div>
      <FieldError className="text-sm text-bad">{error}</FieldError>
      <Popover className="w-(--trigger-width) overflow-hidden rounded-2xl border border-border-strong bg-surface shadow-lg">
        <ListBox<{
          id: string;
        }> className="max-h-72 overflow-y-auto overscroll-contain p-1 outline-none">
          {({ id }) => (
            <ListBoxItem
              id={id}
              textValue={id}
              className="flex min-h-11 cursor-default items-center rounded-xl px-3 py-2 text-base text-ink outline-ink -outline-offset-2 data-focused:bg-surface-hover data-focused:outline-2 data-selected:font-semibold"
            >
              {id.replaceAll("_", " ")}
            </ListBoxItem>
          )}
        </ListBox>
      </Popover>
    </ComboBox>
  );
}
