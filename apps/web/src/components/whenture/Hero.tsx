import type { ReactNode } from "react";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";

/** The one dark banner on a page: the library card in the banner's colours. */
export function Hero({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <Card
      data-whenture="hero"
      className={cn(
        "gap-0 border-transparent bg-banner py-0 text-banner-ink dark:border-banner-ink/8",
        className,
      )}
    >
      {children}
    </Card>
  );
}
