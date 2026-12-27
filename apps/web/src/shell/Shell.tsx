import { Link, useRouterState } from "@tanstack/react-router";
import { type MouseEvent, type ReactNode, useEffect } from "react";
import { SignOutMessage, useSignOut } from "@/auth/SignOutButton";
import { Mark } from "@/components/whenture/Mark";
import { cn } from "@/lib/utils";
import { AccountMenu } from "./AccountMenu.tsx";
import { type Place, places } from "./places.tsx";

/**
 * The matched route's id, or null when any match is not found. The not-found check comes first, so
 * an address the router matches only in part marks nothing. The address text is never read.
 */
export function useCurrentRoute(): string | null {
  return useRouterState({
    select: (state) => {
      if (state.matches.some((match) => match._notFound === true || match.status === "notFound"))
        return null;
      return state.matches.at(-1)?.routeId ?? null;
    },
  });
}

/** Overlays keep their own focus and scrolling, so the bars never move the page under them. */
const OVERLAY =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-slot="popover-content"]';

/**
 * Scrolls the window so a focused control whose centre lies under a visible bar clears it by 8 px,
 * vertically only. A bar's own links, and anything in an overlay, are left alone.
 */
function clearBars(element: Element): void {
  if (document.activeElement !== element || element.closest(OVERLAY)) return;
  const box = element.getBoundingClientRect();
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  const bar = hit?.closest<HTMLElement>('[data-shell="top-bar"], [data-shell="tab-bar"]');
  if (!bar || bar.contains(element)) return;
  const edge = bar.getBoundingClientRect();
  const top =
    bar.dataset.shell === "top-bar" ? box.top - edge.bottom - 8 : box.bottom - edge.top + 8;
  window.scrollBy({ top, behavior: "instant" });
}

/**
 * A place's link. At its own address the current place's link does nothing, search included. The
 * router marks a link current only on its exact path, which is always one this link names too.
 */
function PlaceLink({
  place,
  current,
  bar,
}: {
  place: Place;
  current: string | null;
  bar: "top" | "tab";
}) {
  const isCurrent = current !== null && place.routeIds.includes(current);
  const atOwnAddress = isCurrent && current === place.to;
  const PlaceIcon = place.icon;
  const stay = (event: MouseEvent) => {
    if (atOwnAddress) event.preventDefault();
  };
  if (bar === "top")
    return (
      <Link
        to={place.to}
        onClick={stay}
        activeOptions={{ exact: true }}
        aria-current={isCurrent ? "page" : undefined}
        className={cn(
          "inline-flex h-ctl items-center gap-2 rounded-full border px-4 text-[15px] font-medium transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-banner-ink",
          isCurrent
            ? "border-banner-ink/22 bg-banner-ink/12 text-banner-ink"
            : "border-transparent text-banner-ink-muted hover:text-banner-ink",
        )}
      >
        <PlaceIcon className="size-5" weight={isCurrent ? "fill" : "regular"} aria-hidden />
        {place.name}
      </Link>
    );
  return (
    <Link
      to={place.to}
      onClick={stay}
      activeOptions={{ exact: true }}
      aria-current={isCurrent ? "page" : undefined}
      className={cn(
        "relative flex min-h-ctl min-w-ctl flex-col items-center justify-center gap-0.5 text-xs font-medium transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        isCurrent ? "text-ink" : "text-ink-muted",
      )}
    >
      {isCurrent ? (
        <span data-pill className="absolute inset-y-0 inset-x-3 -z-10 rounded-full bg-muted" />
      ) : null}
      <PlaceIcon className="size-6" weight={isCurrent ? "fill" : "regular"} aria-hidden />
      {place.name}
    </Link>
  );
}

/**
 * The frame around every signed-in screen: the top bar from 768 px, and below it the account row at
 * the top of the page and the tab bar at the bottom. Both bars are always in the page and shown or
 * hidden by CSS, so the hidden one is out of the tab order. The page container keeps today's width
 * and is keyed by who is signed in. The shell renders no `main`: every screen has its own.
 */
export function Shell({
  pageKey,
  onSignedOut,
  children,
}: {
  pageKey: string;
  onSignedOut: () => void;
  children: ReactNode;
}) {
  const current = useCurrentRoute();
  const { NewTrip } = places;
  // The sign-out lives here, not in the menu, so its state and message outlive the menu.
  const { state, signOut } = useSignOut(onSignedOut);
  const menu = { signingOut: state === "busy", onSignOut: signOut };

  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (target instanceof Element) requestAnimationFrame(() => clearBars(target));
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, []);

  return (
    <>
      <header
        data-shell="top-bar"
        className="sticky top-0 z-10 hidden h-16 bg-banner text-banner-ink md:block"
      >
        <div className="mx-auto flex h-full max-w-[1280px] items-center gap-6 px-6">
          <Mark />
          <nav aria-label="Places" data-places={places.marker} className="flex items-center gap-1">
            {places.places.map((place) => (
              <PlaceLink key={place.to} place={place} current={current} bar="top" />
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-3">
            {NewTrip ? <NewTrip /> : null}
            <AccountMenu bar="top" {...menu} />
          </div>
        </div>
      </header>
      <div
        key={pageKey}
        data-shell="page"
        className="mx-auto max-w-5xl p-6 max-md:pb-[calc(var(--shell-tab-bar)+1.5rem)]"
      >
        <div
          data-shell="account-row"
          className={cn(
            "mb-2 flex min-h-11 items-center justify-end gap-3",
            state === "idle" && "md:hidden",
          )}
        >
          {state === "busy" ? (
            <p role="status" className="text-ink-muted text-sm">
              Signing out
            </p>
          ) : null}
          <SignOutMessage state={state} />
          <AccountMenu bar="row" {...menu} className="md:hidden" />
        </div>
        {children}
      </div>
      <nav
        aria-label="Places"
        data-shell="tab-bar"
        data-places={places.marker}
        className="fixed inset-x-0 bottom-0 z-10 h-(--shell-tab-bar) border-t bg-card/95 pb-(--shell-safe-bottom) backdrop-blur md:hidden"
      >
        <div className="grid h-16 auto-cols-fr grid-flow-col gap-1 px-3 py-1.5">
          {places.places.map((place) => (
            <PlaceLink key={place.to} place={place} current={current} bar="tab" />
          ))}
        </div>
      </nav>
    </>
  );
}
