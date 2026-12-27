import type { Icon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { cn } from "@/lib/utils";

/** An empty state: the icon on its tile, a title, a line of text and, if given, actions. */
export function EmptyBlock({
  icon: Shown,
  title,
  text,
  children,
  className,
}: {
  icon: Icon;
  title: string;
  text: string;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <Empty className={cn("border-0 py-12", className)}>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Shown aria-hidden />
        </EmptyMedia>
        <EmptyTitle className="text-lg font-semibold">{title}</EmptyTitle>
        <EmptyDescription className="text-base text-ink-dim">{text}</EmptyDescription>
      </EmptyHeader>
      {children !== undefined && (
        <EmptyContent className="flex-row justify-center">{children}</EmptyContent>
      )}
    </Empty>
  );
}
