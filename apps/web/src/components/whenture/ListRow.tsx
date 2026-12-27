import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** One row of a panel's list: a leading part, the body, and a trailing part. */
export function ListRow({
  lead,
  children,
  trail,
  className,
}: {
  lead?: ReactNode;
  children: ReactNode;
  trail?: ReactNode;
  className?: string;
}) {
  return (
    <div
      data-whenture="list-row"
      className={cn("flex items-center gap-3 border-b px-5 py-3 last:border-b-0", className)}
    >
      {lead}
      <div className="min-w-0 flex-1">{children}</div>
      {trail}
    </div>
  );
}
