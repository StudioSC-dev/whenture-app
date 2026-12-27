import { Link } from "@tanstack/react-router";

/** The cloud build's screen for a path with no route (such as a price screen's path). */
export function NotFound() {
  return (
    <section data-testid="not-found" className="flex flex-col gap-2">
      <h1 className="text-2xl font-semibold text-ink">Page not found</h1>
      <p className="text-ink-dim">There is nothing at this address.</p>
      <Link to="/" className="text-ink-soft underline hover:text-ink">
        Go to your trips
      </Link>
    </section>
  );
}
