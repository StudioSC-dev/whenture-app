import { Skeleton } from "@/components/ui/skeleton";

/** The widths of the rows' first lines, in turn. */
const FIRST_LINES = [52, 38, 61, 45, 56];

/** Rows that stand in for a list while it loads. Hidden from screen readers. */
export function SkeletonRows({ n = 4, tile = true }: { n?: number; tile?: boolean }) {
  return (
    <div data-whenture="skeleton-rows" aria-hidden="true">
      {Array.from({ length: n }, (_, row) => (
        <div
          // The rows never move, so their place is their key
          // biome-ignore lint/suspicious/noArrayIndexKey: placeholders with no identity
          key={row}
          className="flex items-center gap-3 border-b px-5 py-4 last:border-b-0"
        >
          {tile && <Skeleton className="size-10" />}
          <div className="flex-1 space-y-2">
            <Skeleton
              className="h-3.5"
              style={{ width: `${FIRST_LINES[row % FIRST_LINES.length]}%` }}
            />
            <Skeleton className="h-3 w-1/4" />
          </div>
          <Skeleton className="h-4 w-16" />
        </div>
      ))}
    </div>
  );
}
