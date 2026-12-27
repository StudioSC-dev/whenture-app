import { CompassIcon } from "@phosphor-icons/react";
import { cn } from "@/lib/utils";

/** Whenture's mark: the compass on its tile, then the name. Not a link, so never focused. */
export function Mark({ onDark = true }: { onDark?: boolean }) {
  return (
    <span data-whenture="mark" className="flex items-center gap-2.5">
      <span
        className={cn(
          "inline-flex size-9 items-center justify-center rounded-lg",
          onDark ? "bg-banner-ink/12 text-banner-ink" : "bg-ink text-page",
        )}
      >
        <CompassIcon className="size-5" weight="bold" aria-hidden />
      </span>
      <span
        className={cn(
          "text-lg font-semibold tracking-tight",
          onDark ? "text-banner-ink" : "text-ink",
        )}
      >
        Whenture
      </span>
    </span>
  );
}
