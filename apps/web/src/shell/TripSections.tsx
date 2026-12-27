import { Link } from "@tanstack/react-router";
import { cn } from "@/lib/utils";
import { useCurrentRoute } from "./Shell.tsx";

const SECTIONS = [
  { name: "Plan", to: "/trips/$tripId" },
  { name: "Bookings", to: "/trips/$tripId/bookings" },
  { name: "Prep", to: "/trips/$tripId/prep" },
  { name: "Costs", to: "/trips/$tripId/costs" },
] as const;

/**
 * A trip's four sections, above the screen of each. Only those four routes render it; it renders
 * nothing when the address is not found. The Plan link carries no day.
 */
export function TripSections({ tripId }: { tripId: string }) {
  const current = useCurrentRoute();
  if (current === null) return null;
  return (
    <nav aria-label="Trip sections" className="mb-6 flex h-ctl rounded-full bg-muted md:w-fit">
      {SECTIONS.map((section) => {
        const isCurrent = current === section.to;
        return (
          <Link
            key={section.to}
            to={section.to}
            params={{ tripId }}
            activeOptions={{ exact: true }}
            aria-current={isCurrent ? "page" : undefined}
            className={cn(
              "relative flex min-w-ctl flex-1 items-center justify-center text-[15px] font-medium transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring md:flex-none md:px-5",
              isCurrent ? "text-ink" : "text-ink-dim dark:text-ink-muted",
            )}
          >
            {isCurrent ? (
              <span
                data-pill
                className="absolute inset-1 rounded-full bg-card shadow-e1 dark:bg-surface-hover"
              />
            ) : null}
            <span className="relative">{section.name}</span>
          </Link>
        );
      })}
    </nav>
  );
}
