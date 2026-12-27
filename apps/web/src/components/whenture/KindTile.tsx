import {
  AirplaneTiltIcon,
  BedIcon,
  BinocularsIcon,
  ForkKnifeIcon,
  type Icon,
  PersonSimpleWalkIcon,
  TicketIcon,
  TrainIcon,
} from "@phosphor-icons/react";
import { cn } from "@/lib/utils";

export type Kind = "flight" | "stay" | "train" | "activity" | "food" | "sight" | "walk";

const KINDS: Record<Kind, { icon: Icon; tile: string }> = {
  flight: { icon: AirplaneTiltIcon, tile: "bg-info-tint text-info" },
  stay: { icon: BedIcon, tile: "bg-idea-tint text-idea" },
  train: { icon: TrainIcon, tile: "bg-good-tint text-good" },
  activity: { icon: TicketIcon, tile: "bg-visit-tint text-visit" },
  food: { icon: ForkKnifeIcon, tile: "bg-warn-tint text-warn" },
  sight: { icon: BinocularsIcon, tile: "bg-muted text-ink-soft" },
  walk: { icon: PersonSimpleWalkIcon, tile: "bg-muted text-ink-soft" },
};

/** A tinted tile with the icon of a kind of thing, and its place in the day if given. */
export function KindTile({ kind, n, className }: { kind: Kind; n?: number; className?: string }) {
  const { icon: Shown, tile } = KINDS[kind];
  return (
    <span
      data-whenture="kind-tile"
      data-kind={kind}
      className={cn(
        "relative inline-flex size-10 shrink-0 items-center justify-center rounded-lg",
        tile,
        className,
      )}
    >
      <Shown className="size-5" weight="regular" aria-hidden />
      {n !== undefined && (
        <span className="num absolute -top-1.5 -left-1.5 inline-flex size-5 items-center justify-center rounded-full bg-ink text-[11px] font-semibold text-page ring-2 ring-card">
          {n}
        </span>
      )}
    </span>
  );
}
