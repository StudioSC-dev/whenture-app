import { type FormEvent, useEffect, useRef, useState } from "react";
import { Heading } from "react-aria-components";
import type { Itinerary } from "../../api/trips.ts";
import { type Stop, stopsOn, UNSCHEDULED } from "./days.ts";
import { moveDraft, stopSlot } from "./draft-forms.ts";
import { dayDate, dayName } from "./labels.ts";
import { currentPlace, moveStop, othersOn, type StopPlace, startPlace } from "./move-stop.ts";
import { neighbours } from "./position.ts";
import { SaveBar } from "./SaveBar.tsx";
import { Sheet } from "./Sheet.tsx";
import {
  changeTrip,
  mainChange,
  StopDialog,
  type StopDialogProps,
  type StopResult,
  type StopTask,
  whatIsGone,
} from "./StopDialog.tsx";
import { isLocked } from "./saving.ts";
import { SelectField } from "./ui.tsx";
import { RestoredNote, useDraft } from "./use-draft.tsx";
import { submitSave, useSaver } from "./use-saver.ts";

const FIRST = "first";

/** The dialog for anything done to one stop. */
export function StopTaskDialog({ task, ...props }: StopDialogProps) {
  return task.kind === "move" ? (
    <MoveDialog {...props} task={task} />
  ) : (
    <StopDialog {...props} task={task} />
  );
}

/** What a move did, from the plan it was made in. */
function moved(plan: Itinerary, stop: Stop, to: string | null): StopResult {
  const number = plan.days.findIndex(({ date }) => date === to) + 1;
  return {
    kind: "moved",
    stopId: stop.id,
    title: stop.title,
    from: stop.date,
    to: to === stop.date ? null : to === null ? "No day yet" : dayName(number, to),
    nearby: neighbours(stopsOn(plan, stop.date), stop.id),
  };
}

/** Moves one stop: to any day or none, and to any place among that day's stops. */
function MoveDialog({
  task: asked,
  plan: latest,
  reread,
  onSaved,
  onCancel,
  onClose,
}: StopDialogProps<Extract<StopTask, { kind: "move" }>>) {
  const draft = useDraft(stopSlot(latest.trip.id, asked), moveDraft);
  const [task] = useState(draft.restored?.opened ?? asked);
  const giveUp = (leave: () => void) => () => {
    draft.drop();
    leave();
  };

  /** Worked out before sending: the plan is read again before `onSaved`, and by then it has moved. */
  const result = useRef<StopResult | null>(null);
  const saver = useSaver({
    draft,
    reread,
    onSaved: (write, fresh) => {
      const change = mainChange(write);
      const to = change?.type === "stop.move" ? change.date : null;
      onSaved(result.current ?? moved(plan, task.stop, to), fresh);
    },
  });
  const { state } = saver;
  const locked = isLocked(state);
  const over = whatIsGone(task, latest, state);

  // While a move is under way, the fields show the day and position it was sent with.
  const [plan, setPlan] = useState(latest);
  if (!locked && plan !== latest) setPlan(latest);

  // The stop and the choice follow the latest plan, so a refused move can be saved again as shown.
  const stop = plan.stops.find(({ id }) => id === task.stop.id) ?? task.stop;
  const [chosen, setChosen] = useState<StopPlace | null>(draft.restored?.values ?? null);
  const place = (locked ? chosen : stillThere(chosen)) ?? currentPlace(plan, stop);
  useEffect(() => draft.keep(task, chosen, chosen !== null), [draft, task, chosen]);

  function stillThere(choice: StopPlace | null): StopPlace | null {
    if (choice === null) return null;
    const { date, afterStopId } = choice;
    if (date !== null && !plan.days.some((day) => day.date === date)) return null;
    return afterStopId === null || othersOn(plan, stop, date).some(({ id }) => id === afterStopId)
      ? choice
      : startPlace(plan, stop, date);
  }

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitSave(event.currentTarget, saver, () => {
      const changes = moveStop(plan, stop, place);
      if (changes.length === 0) {
        giveUp(onCancel)();
        return;
      }
      result.current = moved(plan, stop, place.date);
      // What is sent, when the latest plan had changed what was chosen.
      setChosen(place);
      void saver.save(() => changeTrip(plan, ...changes));
    });
  };
  const onEscape = () => {
    if (state.phase === "unknown" || over !== null) giveUp(onClose)();
    else if (!locked) giveUp(onCancel)();
  };

  // A restored move can have been sent to a day or after a stop that is gone by now.
  const days = plan.days.map(({ date }, index) => ({
    value: date,
    label: dayName(index + 1, date),
  }));
  if (place.date !== null && !plan.days.some(({ date }) => date === place.date)) {
    days.push({ value: place.date, label: dayDate(place.date) });
  }
  const others = othersOn(plan, stop, place.date).map(({ id, title }) => ({
    value: id,
    label: `After ${title}`,
  }));
  if (place.afterStopId !== null && !others.some(({ value }) => value === place.afterStopId)) {
    others.push({ value: place.afterStopId, label: "After a stop that is no longer there" });
  }

  return (
    <Sheet onEscape={onEscape}>
      <form noValidate onSubmit={submit} className="flex min-h-0 flex-col gap-5 p-6">
        <Heading slot="title" className="text-xl font-bold text-ink wrap-anywhere">
          Move {stop.title}
        </Heading>
        <RestoredNote draft={draft} />
        <fieldset disabled={locked || over !== null} className="flex min-w-0 flex-col gap-4">
          <SelectField
            label="Day"
            value={place.date ?? UNSCHEDULED}
            options={[...days, { value: UNSCHEDULED, label: "No day yet" }]}
            onChange={(day) => setChosen(startPlace(plan, stop, day === UNSCHEDULED ? null : day))}
          />
          <SelectField
            label="Position"
            value={place.afterStopId ?? FIRST}
            options={[{ value: FIRST, label: "First" }, ...others]}
            onChange={(after) =>
              setChosen({ date: place.date, afterStopId: after === FIRST ? null : after })
            }
          />
        </fieldset>
        <SaveBar
          saver={saver}
          label="Move"
          over={over}
          onCancel={giveUp(onCancel)}
          onClose={giveUp(onClose)}
        />
      </form>
    </Sheet>
  );
}
