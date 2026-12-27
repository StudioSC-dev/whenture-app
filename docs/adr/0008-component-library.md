# 0008: The web component library, its fonts and its icons

Date: 2026-12-25. Status: accepted.

## Problem

The approved redesign is drawn with one set of controls: buttons, fields, sheets, menus, a calendar. The web app builds each of its own by hand on React Aria Components, and the token package holds colours only, so corners, shadows, type, motion and control heights are written out screen by screen. The redesign needs the controls and the scales in one place before any screen moves to them.

## Decision

- **The controls are shadcn/ui's, copied into the repository.** 23 files in `apps/web/src/components/ui/`, in the `aria-nova` style, which is built on React Aria Components, the library the app already uses. They are our code: there is no runtime dependency on shadcn/ui, only its small stylesheet of variants at build time. `components.json` pins the style, the icon library and the paths. The starting point is the owner's approved copies, which differ from the generated files; `docs/design/README.md` lists every difference and every edit made since, so a file can be generated again and brought back to the same state.
- **Icons are Phosphor's** (`@phosphor-icons/react`), the set the approved screens use. Only the icons imported are built.
- **The typeface is IBM Plex Sans**, weights 400, 500 and 600, served from the app's own origin (`@fontsource/ibm-plex-sans`). Each weight has two files, Latin and Latin Extended, with Fontsource's own character ranges, so a browser fetches the second only when it needs a character in it. The peso sign is one. The service worker keeps all six for offline use.
- **The scales join the colours in `packages/tokens`**: one corner radius (12 px), two elevations and a glow, the 44 px control height, the hero size, the weights, three durations and two easings, and the scrim behind a sheet. They are structured values, so the iPhone generator can read them too.
- **The library's colour names are aliases of our tokens** (`packages/tokens/src/aliases.ts`): `card` is `surface`, `primary` is `ink`, and so on. No colour was added. Tailwind's own palette stays removed.
- **Field edges are stronger than drawn.** The library's `input` colour is `inkFaint` in light and `borderDashed` in dark, at least 3:1 against a card and the page. The drawn colour, `borderStrong`, is 1.48:1 on a card in light and 1.83:1 in dark. It stays the colour of the fills that used it.
- **Every control that takes the keyboard shows an opaque focus mark** in the `ring` colour (`inkMuted`). The generated files leave some with a translucent halo or a background change only.
- **One global rule for reduced motion**: when the device asks for less motion, every CSS animation and transition is one instant run. A second rule, not in the mockup, names no transition property for an element that has no transition of its own. Without it the first rule gives every such element a 0.01 ms transition, and a theme change reaches the page a frame late.

## Limits

- **Size.** What each build loads before its first paint may grow by at most 160,000 bytes under `gzip -9`, fonts included. `apps/web/test/size.test.ts` and `apps/web/test/cloud/cloud-e2e.test.ts` hold it, and the browser suites pin which fonts a first view requests. The measured sizes are in `docs/design/README.md`.
- **A theme class works on `<html>` only.** `dark:` applies when `<html>` has `.dark`, or when the system is dark and `<html>` has no `.light`. The app sets neither today.
- **English only.** The build leaves out React Aria's strings for every other language. A second language means adding it to the plugin's list in `apps/web/vite.config.ts`.

## Rejected

- **A shared UI package.** There is one web app, and the iPhone app is SwiftUI. What the two share is the design values, and those are in `packages/tokens`.
- **The registry's `cn` package.** `cn` stays in `src/lib/utils.ts`, on `clsx` and `tailwind-merge`, because it must know the 44 px `ctl` size.
- **`inkMuted` for quiet text in light**, as drawn. It is 4.34:1 on the sunken surface, under the 4.5:1 that text needs, so `muted-foreground` is `inkDim` in light.
- **Latin files only.** The peso sign would paint in the system's font in the middle of a price.
- **The mockup's `dark:` rule**, any element inside `.dark`. It ignores the system's setting, which is what the app follows.

## Licences

Read from the installed packages: IBM Plex Sans is OFL-1.1; Phosphor, shadcn, clsx, tailwind-merge and tw-animate-css are MIT; class-variance-authority and the locale plugin are Apache-2.0. Nothing here is paid.

## Known gaps

- No screen uses the library yet; existing screens change only in typeface and corners.
- With one radius for every step, a 24 px box with a corner step becomes a circle. The booking form's tick boxes are round until they move to a library control.
- `cn` does not know the names `text-hero`, `shadow-e1`, `shadow-e3` and `shadow-glow`: `cn("text-hero", "text-foreground")` drops the size, and a named shadow is not replaced by a Tailwind one. Teach it those names before a component mixes them.
