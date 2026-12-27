import type { ReactNode } from "react";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";

/** A panel: the library card, with an optional header row (title and line left, action right). */
export function Panel({
  title,
  sub,
  action,
  children,
  className,
  bodyClass,
}: {
  title?: ReactNode;
  sub?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClass?: string;
}) {
  return (
    <Card data-whenture="panel" className={cn("gap-0 py-0", className)}>
      {title !== undefined && (
        <div
          data-whenture="panel-header"
          className="flex min-h-16 items-center justify-between gap-3 border-b px-5 py-3"
        >
          <div className="min-w-0">
            <h2 className="text-lg leading-7 font-semibold">{title}</h2>
            {sub !== undefined && <p className="text-sm text-muted-foreground">{sub}</p>}
          </div>
          {action}
        </div>
      )}
      <div data-whenture="panel-body" className={bodyClass}>
        {children}
      </div>
    </Card>
  );
}
