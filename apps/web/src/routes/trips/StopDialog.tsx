import { type FormEvent, useEffect, useRef, useState } from "react";
import { Button, Heading } from "react-aria-components";
import type { Itinerary, TripChange, TripWrite } from "../../api/trips.ts";
import { type Stop, stopsOn } from "./days.ts";
import { sameValues, stopDraft, stopSlot } from "./draft-forms.ts";
import type { FormDraft } from "./drafts.ts";
import { uuidv7 } from "./ids.ts";
import { dayDate, plainWords, zoneLabel } from "./labels.ts";
import { neighbours, placeAfter } from "./position.ts";
import { SaveBar } from "./SaveBar.tsx";
import { Sheet } from "./Sheet.tsx";
import { isLocked, type SaveState } from "./saving.ts";
import {
  addStop,
  kindOptions,
  NEW_STOP,
  type StopErrors,
  type StopValues,
  stopErrors,
  stopValues,
  updateStop,
} from "./stop-form.ts";
import {
  BUTTON_DANGER,
  BUTTON_QUIET,
  BUTTON_QUIET_DANGER,
  Field,
  focusFirstError,
  INPUT,
  InputField,
  SelectField,
} from "./ui.tsx";
import { RestoredNote, useDraft } from "./use-draft.tsx";
import { submitSave, useSaver } from "./use-saver.ts";

/** What the dialog is for. `stop` is the stop as it was when the dialog opened. */
export type StopTask =
  | { kind: "add"; date: string | null; zone: string }
  | { kind: "edit"; stop: Stop }
  | { kind: "move"; stop: Stop };

/** What was done, for the message and for where focus goes. */
export type StopResult =
  | { kind: "added"; stopId: string; title: string }
  | { kind: "edited"; title: string }
  /** `nearby` is the day's other stops, the one to focus first: the next ones, then the previous. */
  | { kind: "removed"; title: string; nearby: string[] }
  /** `from` is the date it left. `to` names the day it went to, or is null when it stayed. */
  | {
      kind: "moved";
      stopId: string;
      title: string;
      from: string | null;
      to: string | null;
      nearby: string[];
    };

export interface StopDialogProps<Task extends StopTask = StopTask> {
  task: Task;
  /** The latest plan. The place of a new stop is worked out from it at the moment of saving. */
  plan: Itinerary;
  reread: () => Promise<boolean>;
  onSaved: (result: StopResult, fresh: boolean) => void;
  onCancel: () => void;
  /** Closed after an unknown result, or because the stop or its day is gone. */
  onClose: () => void;
}

export function changeTrip(plan: Itinerary, ...changes: TripChange[]): TripWrite {
  return { kind: "changes", tripId: plan.trip.id, body: { changes } };
}

/**
 * Why this task can't be saved any more, or null. After a refusal the plan has been read again, and
 * it says whether the stop or its day still exists.
 */
export function whatIsGone(
  task: StopTask,
  plan: Itinerary,
  state: SaveState<unknown>,
): string | null {
  if (state.phase !== "refused" || !state.fresh) return null;
  if (task.kind !== "add") {
    return plan.stops.some(({ id }) => id === task.stop.id)
      ? null
      : `${task.stop.title} was removed from this trip, so there is nothing left to change.`;
  }
  const { date } = task;
  return date === null || plan.days.some((day) => day.date === date)
    ? null
    : `${dayDate(date)} is no longer part of this trip. Copy what you need, then close this.`;
}

type AddOrEdit = Exclude<StopTask, { kind: "move" }>;

/** The one change in a stop dialog's request that says what it does. */
export function mainChange(write: TripWrite): TripChange | undefined {
  return write.kind === "changes" ? write.body.changes[0] : undefined;
}

/**
 * Adds, edits or removes one stop. What was typed is kept here while the remove question shows, and
 * in a draft. A restored dialog goes on from the stop as it was when that draft was opened.
 */
export function StopDialog(props: StopDialogProps<AddOrEdit>) {
  const { plan, onCancel, onClose } = props;
  const draft = useDraft(stopSlot(plan.trip.id, props.task), stopDraft);
  const [task] = useState(draft.restored?.opened ?? props.task);
  const [opened] = useState<StopValues>(task.kind === "edit" ? stopValues(task.stop) : NEW_STOP);
  const [values, setValues] = useState(draft.restored?.values ?? opened);
  const [asking, setAsking] = useState(() => {
    const pending = draft.pending();
    return pending !== null && mainChange(pending.request)?.type === "stop.remove";
  });
  const [asked, setAsked] = useState(false);
  useEffect(
    () => draft.keep(task, values, !sameValues(opened, values)),
    [draft, task, opened, values],
  );
  const giveUp = (leave: () => void) => () => {
    draft.drop();
    leave();
  };

  if (asking && task.kind === "edit") {
    const keep = () => {
      setAsking(false);
      setAsked(true);
    };
    return (
      <RemoveQuestion
        {...props}
        task={task}
        draft={draft}
        onCancel={keep}
        onClose={giveUp(onClose)}
      />
    );
  }
  return (
    <StopForm
      {...props}
      task={task}
      draft={draft}
      onCancel={giveUp(onCancel)}
      onClose={giveUp(onClose)}
      opened={opened}
      values={values}
      setValues={setValues}
      focusRemove={asked}
      onRemove={() => setAsking(true)}
    />
  );
}

type StopDraft = FormDraft<AddOrEdit, StopValues>;

interface StopFormProps extends StopDialogProps<AddOrEdit> {
  draft: StopDraft;
  opened: StopValues;
  values: StopValues;
  setValues: (change: (now: StopValues) => StopValues) => void;
  /** Back from the remove question: focus returns to the button that asked it. */
  focusRemove: boolean;
  onRemove: () => void;
}

function StopForm({
  task,
  draft,
  plan,
  reread,
  onSaved,
  onCancel,
  onClose,
  opened,
  values,
  setValues,
  focusRemove,
  onRemove,
}: StopFormProps) {
  const [errors, setErrors] = useState<StopErrors>({});
  const form = useRef<HTMLFormElement>(null);
  const saver = useSaver({
    draft,
    reread,
    onSaved: (write, fresh) => {
      const title = values.title.trim();
      const change = mainChange(write);
      onSaved(
        change?.type === "stop.add"
          ? { kind: "added", stopId: change.id, title }
          : { kind: "edited", title },
        fresh,
      );
    },
  });
  const { state } = saver;
  const locked = isLocked(state);
  const over = whatIsGone(task, plan, state);

  const set = (field: keyof StopValues) => (value: string) => {
    setValues((now) => ({ ...now, [field]: value }));
    setErrors(({ [field]: _fixed, ...rest }) => rest);
  };

  const save = () => {
    const found = stopErrors(values);
    // With half a time in it, the phone's time field says its value is empty.
    const time = form.current?.querySelector<HTMLInputElement>('input[type="time"]');
    if (time?.validity.badInput) found.time = "Enter the whole time, or delete all of it";
    setErrors(found);
    if (Object.keys(found).length > 0) {
      requestAnimationFrame(() => focusFirstError(form.current));
      return;
    }
    if (task.kind === "edit") {
      const change = updateStop(task.stop.id, opened, values);
      if (change === null) {
        onCancel();
        return;
      }
      void saver.save(() => changeTrip(plan, change));
      return;
    }
    void saver.save(() => {
      const id = uuidv7();
      const time = values.time === "" ? null : values.time;
      const afterStopId = placeAfter(stopsOn(plan, task.date), time);
      return changeTrip(plan, addStop(values, { id, date: task.date, afterStopId }));
    });
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitSave(event.currentTarget, saver, save);
  };

  const onEscape = () => {
    if (state.phase === "unknown" || over !== null) onClose();
    else if (!locked) onCancel();
  };

  const date = task.kind === "edit" ? task.stop.date : task.date;
  return (
    <Sheet onEscape={onEscape}>
      <form ref={form} noValidate onSubmit={submit} className="flex min-h-0 flex-col">
        <div className="px-6 pt-5 pb-2">
          <Heading slot="title" className="text-xl font-bold text-ink">
            {task.kind === "edit" ? "Edit stop" : "Add stop"}
          </Heading>
          <p className="text-ink-dim">{date === null ? "No day yet" : dayDate(date)}</p>
          <RestoredNote draft={draft} />
        </div>
        <div className="min-h-0 overflow-y-auto overscroll-contain px-6 py-2">
          <fieldset disabled={locked || over !== null} className="flex min-w-0 flex-col gap-4">
            <InputField
              label="Title"
              value={values.title}
              onChange={set("title")}
              error={errors.title}
              autoFocus={task.kind === "add"}
            />
            <SelectField
              label="Kind"
              value={values.kind}
              options={kindOptions(values.kind).map((kind) => ({
                value: kind,
                label: plainWords(kind),
              }))}
              onChange={set("kind")}
            />
            <div className="grid grid-cols-2 gap-3">
              <InputField
                label="Time (optional)"
                type="time"
                value={values.time}
                onChange={set("time")}
                error={errors.time}
                hint={zoneLabel(task.kind === "edit" ? task.stop.tz : task.zone)}
              />
              <InputField
                label="Minutes"
                inputMode="numeric"
                value={values.duration}
                onChange={set("duration")}
                error={errors.duration}
              />
            </div>
            {values.time === "" ? null : (
              <Button
                isDisabled={locked || over !== null}
                className={`${BUTTON_QUIET} -my-2`}
                onPress={() => set("time")("")}
              >
                Clear the time
              </Button>
            )}
            <Field label="Note (optional)" error={errors.note}>
              {(field) => (
                <textarea
                  {...field}
                  rows={3}
                  value={values.note}
                  onChange={(event) => set("note")(event.target.value)}
                  className={`${INPUT} resize-none`}
                />
              )}
            </Field>
            {task.kind === "edit" ? (
              <Button
                autoFocus={focusRemove}
                isDisabled={locked || over !== null || (state.phase === "refused" && !state.fresh)}
                className={BUTTON_QUIET_DANGER}
                onPress={onRemove}
              >
                Remove stop
              </Button>
            ) : null}
          </fieldset>
        </div>
        <div className="border-t border-border px-6 py-4">
          <SaveBar saver={saver} label="Save" over={over} onCancel={onCancel} onClose={onClose} />
        </div>
      </form>
    </Sheet>
  );
}

function RemoveQuestion({
  task,
  draft,
  plan,
  reread,
  onSaved,
  onCancel,
  onClose,
}: StopDialogProps<Extract<StopTask, { kind: "edit" }>> & { draft: StopDraft }) {
  const { stop } = task;
  // A restored question may be about a stop that is gone already: then its day's others come first.
  const others = () => neighbours(stopsOn(plan, stop.date), stop.id);
  const nearby = useRef(others());
  const saver = useSaver({
    draft,
    reread,
    onSaved: (_write, fresh) =>
      onSaved({ kind: "removed", title: stop.title, nearby: nearby.current }, fresh),
  });
  const over = whatIsGone(task, plan, saver.state);
  const question = useRef<HTMLHeadingElement>(null);
  useEffect(() => question.current?.focus(), []);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitSave(event.currentTarget, saver, () => {
      // Now, because the plan is read again before `onSaved`, and the stop is gone by then.
      nearby.current = others();
      void saver.save(() => changeTrip(plan, { type: "stop.remove", stopId: stop.id }));
    });
  };
  const onEscape = () => {
    if (saver.state.phase === "unknown" || over !== null) onClose();
    else if (!isLocked(saver.state)) onCancel();
  };

  return (
    <Sheet onEscape={onEscape}>
      <form noValidate onSubmit={submit} className="flex flex-col gap-5 p-6">
        <div>
          <Heading
            slot="title"
            ref={question}
            tabIndex={-1}
            className="text-xl font-bold text-ink outline-none wrap-anywhere"
          >
            Remove {stop.title}?
          </Heading>
          <p className="text-ink-dim">You can't undo this.</p>
        </div>
        <SaveBar
          saver={saver}
          label="Remove"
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
