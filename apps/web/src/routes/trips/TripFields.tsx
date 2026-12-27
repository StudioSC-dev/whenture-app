import { type RefObject, useId, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { uuidv7 } from "./ids.ts";
import {
  type CityErrors,
  type CityValues,
  changeCity,
  MAX_CITIES,
  newCity,
  type TripErrors,
  type TripValues,
  tripDates,
  withoutCity,
} from "./trip-form.ts";
import {
  BUTTON_ADD,
  BUTTON_QUIET_DANGER,
  CARD,
  FieldError,
  focusFirstError,
  InputField,
  PlusIcon,
} from "./ui.tsx";
import { ZoneField } from "./ZoneField.tsx";
import { browserZones, cityZones } from "./zones.ts";

const NO_ERRORS: TripErrors = { cities: {} };

export interface TripForm {
  /** For the form element, so focus can be put on its fields. */
  ref: RefObject<HTMLFormElement | null>;
  values: TripValues;
  /** The cities' zones, filled in where none was picked. */
  zones: (string | null)[];
  errors: TripErrors;
  /** Changes everything at once, when the plan behind the form was read again. */
  setValues: (change: (now: TripValues) => TripValues) => void;
  /** Shows what has to be fixed, with focus on the first of it. Null clears it. */
  show: (found: TripErrors | null) => void;
  setTitle: (title: string) => void;
  setCity: (key: string, change: Partial<CityValues>) => void;
  addCity: () => void;
  removeCity: (key: string) => void;
}

/** What is typed in a trip's title and cities, for the create and edit forms. */
export function useTripForm(initial: () => TripValues): TripForm {
  const [values, setValues] = useState(initial);
  const [errors, setErrors] = useState<TripErrors>(NO_ERRORS);
  const ref = useRef<HTMLFormElement>(null);
  const focusOn = (selector: string) =>
    requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>(selector)?.focus());

  return {
    ref,
    values,
    zones: cityZones(values.cities, browserZones()),
    errors,
    setValues,
    show(found) {
      setErrors(found ?? NO_ERRORS);
      if (found !== null) requestAnimationFrame(() => focusFirstError(ref.current));
    },
    setTitle(title) {
      setValues((now) => ({ ...now, title }));
      setErrors(({ title: _title, ...rest }) => rest);
    },
    setCity(key, change) {
      // A first day the change moves loses its message, as a typed one does.
      const moved = changeCity(values.cities, key, change)
        .filter((city, index) => city.key !== key && city !== values.cities[index])
        .map((city) => city.key);
      setValues((now) => ({ ...now, cities: changeCity(now.cities, key, change) }));
      setErrors(({ length: _length, tooMany: _tooMany, ...rest }) => {
        const left = { ...rest.cities[key] };
        for (const field of Object.keys(change)) delete left[field as keyof CityErrors];
        const cities = { ...rest.cities, [key]: left };
        for (const other of moved) {
          const { startDate: _startDate, ...kept } = rest.cities[other] ?? {};
          cities[other] = kept;
        }
        return { ...rest, cities };
      });
    },
    addCity() {
      const key = uuidv7();
      setValues((now) => ({ ...now, cities: [...now.cities, newCity(key, now.cities.at(-1))] }));
      focusOn(`[data-city="${key}"] input`);
    },
    removeCity(key) {
      setValues((now) => ({ ...now, cities: withoutCity(now.cities, key) }));
      setErrors(({ length: _length, tooMany: _tooMany, ...rest }) => rest);
      focusOn("[data-add-city]");
    },
  };
}

/**
 * The title, one block per city, and the dates they add up to. `summary` says those dates. At least
 * one city stays, except in a trip that was saved with none (`mayBeEmpty`). `length` is a message
 * about the dates that shows before anything is submitted.
 */
export function TripFields({
  form,
  locked,
  summary,
  length,
  mayBeEmpty = false,
}: {
  form: TripForm;
  locked: boolean;
  summary: string | null;
  length?: string | undefined;
  mayBeEmpty?: boolean;
}) {
  const { values, zones, errors, setCity } = form;
  const lengthId = useId();
  const lengthMessage = errors.length ?? length;
  // The city that ends last is the one to shorten, so its last day carries the length message.
  const lastDay = tripDates(values.cities)?.endDate;
  const longCity = errors.length
    ? values.cities.find(({ endDate }) => endDate === lastDay)?.key
    : undefined;
  return (
    <>
      <fieldset disabled={locked} className="flex min-w-0 flex-col gap-5">
        <InputField
          label="Title"
          value={values.title}
          onChange={form.setTitle}
          error={errors.title}
        />
        {values.cities.map((city, index) => {
          const found = errors.cities[city.key] ?? {};
          const position = values.cities.length === 1 ? "" : ` ${index + 1}`;
          return (
            <fieldset
              key={city.key}
              data-city={city.key}
              className={`${CARD} flex min-w-0 flex-col gap-4 p-4`}
            >
              <legend className="sr-only">City{position}</legend>
              <InputField
                label={`City${position}`}
                value={city.name}
                onChange={(name) => setCity(city.key, { name })}
                error={found.name}
              />
              <ZoneField
                zone={zones[index] ?? null}
                choice={city.zone}
                // It can fill itself in after a failed check.
                error={zones[index] == null ? found.zone : undefined}
                isDisabled={locked}
                onChange={(zone) =>
                  setCity(city.key, {
                    zone:
                      zone.kind === "auto" && city.savedZone !== undefined
                        ? { kind: "picked", zone: city.savedZone }
                        : zone,
                  })
                }
              />
              <div className="grid grid-cols-2 gap-3">
                <InputField
                  label="First day"
                  type="date"
                  value={city.startDate}
                  onChange={(startDate) => setCity(city.key, { startDate })}
                  error={found.startDate}
                />
                <InputField
                  label="Last day"
                  type="date"
                  value={city.endDate}
                  onChange={(endDate) => setCity(city.key, { endDate })}
                  error={found.endDate}
                  describedBy={city.key === longCity ? lengthId : undefined}
                />
              </div>
              {values.cities.length > 1 || mayBeEmpty ? (
                <Button
                  aria-label={`Remove city ${index + 1}`}
                  className={`${BUTTON_QUIET_DANGER} -my-2`}
                  onPress={() => form.removeCity(city.key)}
                >
                  Remove city
                </Button>
              ) : null}
            </fieldset>
          );
        })}
        {values.cities.length < MAX_CITIES ? (
          <Button data-add-city className={BUTTON_ADD} onPress={form.addCity}>
            <PlusIcon />
            Add city
          </Button>
        ) : null}
      </fieldset>
      <div data-testid="trip-dates">
        <p className="font-semibold text-ink">{summary ?? "No dates yet"}</p>
        {lengthMessage ? <FieldError id={lengthId}>{lengthMessage}</FieldError> : null}
        {errors.tooMany ? (
          <p tabIndex={-1} data-form-error className="text-sm text-bad outline-none">
            {errors.tooMany}
          </p>
        ) : null}
      </div>
    </>
  );
}
