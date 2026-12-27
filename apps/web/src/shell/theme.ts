import { useSyncExternalStore } from "react";

/*
 * Light, Dark or Match system, picked in the account menu. The pick belongs to this device, not to
 * a traveler: it outlives sign-out and a change of traveler. Light or Dark is kept under one key of
 * the browser's local storage; Match system is the key's absence, so nothing is kept until a
 * person picks. index.html applies the kept pick before the first paint; this file applies a new
 * one at once, as the class `light` or `dark` on <html>, which the token stylesheet and the `dark:`
 * variant follow. With a storage that is blocked or full, a pick still applies for the page and
 * nothing throws.
 *
 * These are the only storage calls of the app outside the drafts, and test/bearer.test.ts holds
 * them to one key and two values.
 */

const THEME_KEY = "whenture.theme";

type ThemeChoice = "light" | "dark";

/** What the menu shows as checked. */
export type Theme = ThemeChoice | "system";

function readKept(): ThemeChoice | null {
  try {
    const kept = localStorage.getItem(THEME_KEY);
    if (kept === "light" || kept === "dark") return kept;
    // Anything else counts as Match system, and is not kept.
    if (kept !== null) forgetKept();
  } catch {
    // A blocked storage: Match system until a pick.
  }
  return null;
}

function keep(choice: ThemeChoice): void {
  try {
    if (choice !== "light" && choice !== "dark") return;
    localStorage.setItem(THEME_KEY, choice);
  } catch {
    // Blocked or full: the pick holds for this page only.
  }
}

function forgetKept(): void {
  try {
    localStorage.removeItem(THEME_KEY);
  } catch {
    // Blocked: nothing was kept.
  }
}

/** Puts the theme's class on <html>, the other one off first. Match system has neither. */
function apply(theme: Theme): void {
  const classes = document.documentElement.classList;
  classes.remove(theme === "light" ? "dark" : "light");
  if (theme === "system") classes.remove("dark");
  else classes.add(theme);
}

let current: Theme | null = null;
const listeners = new Set<() => void>();

function get(): Theme {
  if (current === null) current = readKept() ?? "system";
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Applies a pick, keeps it (or forgets the kept one, for Match system) and tells every menu. */
export function setTheme(theme: Theme): void {
  apply(theme);
  if (theme === "system") forgetKept();
  else keep(theme);
  current = theme;
  for (const listener of listeners) listener();
}

/** The theme picked on this device, kept in step across the shell's menus. */
export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, get, get);
}
