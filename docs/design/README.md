# Screen designs

These files are a snapshot of the Whenture design canvas (16 Nov 2026).

| Board | File |
|---|---|
| 1 · Year view: good time to go, trip banner, Ask Whenture, Show local, your trips | `Main.dc.html` |
| 2 · Month view: price calendar, date range, Trip total / Flights / Hotels, pinned only | `Month.dc.html` |
| 6 · Settings and states | `States.dc.html` |
| Month view filter options considered (Option D chosen) | `FilterOptions.dc.html` |

- The `.dc.html` files need the design tool's runtime to render, but their markup and CSS are readable: use them for structure, copy and exact styles
- **Color tokens:** each file defines its colors as CSS variables on `.app` (`--t-<hex>` named after the light value), with a dark set under `prefers-color-scheme` and a `.dark` class. `packages/tokens` turns these into semantic names (`page`, `surface`, `ink`, `inkMuted`, `border`, `good`, `warn`, `bad`, ...)
- Prices and places in the designs are sample data for layout only

## The web component library

`apps/web/src/components/ui/` holds 23 shadcn/ui components (`docs/adr/0008-component-library.md`). They were generated with `shadcn` 4.24.1 in the `aria-nova` style, changed for the approved mockup, then edited for this repository. To generate one again, run the CLI with `apps/web/components.json` and repeat the changes in both tables.

### What the mockup changed in the generated files

Compared with the registry on 25 December 2026. The registry imports `cn` from a package named `cn`; every file here that uses it imports it from `@/lib/utils`.

| File | Difference from the generated file |
|---|---|
| `badge.tsx` | Taller, fully round, wider padding; seven more variants: `good`, `warn`, `bad`, `info`, `idea`, `neutral`, `onBanner` |
| `button.tsx` | `outline` has the card background and the input border; larger sizes, on the 44 px `ctl` size; simpler radius classes |
| `calendar.tsx` | The `cn` import only |
| `card.tsx` | A border and `shadow-e1` in place of the ring; the title uses `font-heading` |
| `collapsible.tsx` | The `"use client"` line removed |
| `combobox.tsx` | The `"use client"` line removed |
| `dialog.tsx` | The scrim colour, no blur, a slower fade, more padding, `shadow-e3`, the heading font; a `role` prop |
| `dropdown-menu.tsx` | The `cn` import only |
| `empty.tsx` | A larger icon box and icon; the heading font |
| `input.tsx` | 44 px high, the card background, more padding; `md:text-sm` removed |
| `input-group.tsx` | 44 px high, the card background, simpler radius classes |
| `label.tsx` | The `cn` import only |
| `popover.tsx` | The `"use client"` line removed |
| `radio-group.tsx` | The `cn` import only |
| `select.tsx` | The trigger is 44 px high, with the card background, base text, and its own padding and radius |
| `sheet.tsx` | The scrim colour, no blur, its own timing and easing, `shadow-e3`, the heading font; `"use client"` added |
| `skeleton.tsx` | The `cn` import only |
| `spinner.tsx` | The `cn` import only |
| `switch.tsx` | The `"use client"` line removed |
| `tabs.tsx` | The tab list is 44 px high |
| `textarea.tsx` | The card background, more padding; `md:text-sm` and `"use client"` removed |
| `toggle.tsx` | Larger sizes, a simpler radius class |
| `toggle-group.tsx` | A simpler radius class; `"use client"` added |
| `src/lib/utils.ts` | `cn` built from `clsx` and `tailwind-merge`, which learns the names `app.css` adds to Tailwind's scales: the `ctl` size, the `hero` text size, the `e1`, `e3` and `glow` shadows and the `out-soft` easing, so it sorts them into their groups and does not read them as colours; the registry's file only passes on its `cn` package |

### Edits made since

The line is the one in the approved copy, before Biome formats it. Biome's own fixes (formatting, import order, `import type`) were applied to every file and are not listed. `card.tsx`, `empty.tsx`, `skeleton.tsx`, `toggle-group.tsx` and `src/lib/utils.ts` have no other edit. The overlays of `dialog.tsx` and `sheet.tsx` already used `bg-scrim`, so there is no scrim edit.

"Fill" means `bg-input` became `bg-border-strong` at the same alpha, in every variant on that line, because the `input` colour is now for edges only.

| File | Line | Kind | Edit |
|---|---|---|---|
| `badge.tsx` | 5 | focus | The focus edge also shows when invalid |
| `badge.tsx` | 25 | palette | `white` became `banner-ink` at the same alphas |
| `button.tsx` | 12 | focus | The focus edge also shows when invalid |
| `button.tsx` | 18 | fill | `outline` in dark, plain and hovered |
| `button.tsx` | 20 | variable name | `--secondary` and `--foreground` became `--color-secondary` and `--color-foreground` |
| `button.tsx` | 24 | focus | `destructive` keeps the shared focus edge; its own `destructive/40` edge is gone |
| `calendar.tsx` | 6 | type | Two more prop types imported |
| `calendar.tsx` | 53 | focus | An unavailable day is not faded while it has focus |
| `calendar.tsx` | 164 | lint | `biome-ignore` for `noArrayIndexKey`: the months are a fixed row |
| `calendar.tsx` | 174 | type | `format` passed only when set, cast to the heading's own prop type |
| `calendar.tsx` | 211 | focus | The focused day has an edge of 1 px, so its focus colour shows |
| `calendar.tsx` | 229, 252 | type | `format` may be `undefined` |
| `calendar.tsx` | 231, 254 | type | `format` passed only when set; the year's is cast to the picker's own prop type |
| `collapsible.tsx` | 14 | focus | The trigger has a 2 px focus outline, joined with the caller's `className` |
| `combobox.tsx` | 57 | focus | The trigger has a 2 px focus outline |
| `combobox.tsx` | 100 | type | Props taken from `InputGroupInput` |
| `combobox.tsx` | 147 | type | `triggerRef` passed only when set |
| `combobox.tsx` | 148 | edge, fill | The popover's search field has the full `border-input` edge, not 30 percent of it |
| `combobox.tsx` | 178 | type | `textValue` passed only when set |
| `combobox.tsx` | 180 | focus | The item has a 2 px inset focus ring |
| `combobox.tsx` | 250 | focus, fill | The focus edge also shows when invalid |
| `combobox.tsx` | 302 | focus | The chip has a 2 px focus outline |
| `combobox.tsx` | 313 | focus | The chip's remove button is not faded while it has focus |
| `dialog.tsx` | 88 | type | `role` passed only when set |
| `dialog.tsx` | 89 | focus | The dialog has a 2 px focus outline in place of `outline-none`: it takes focus itself when it holds only text |
| `dropdown-menu.tsx` | 54 | focus | The menu has a 2 px inset focus outline in place of `outline-hidden`, for when no item can take focus, and a minimum height when it is empty, so that outline has room |
| `dropdown-menu.tsx` | 92, 174 | focus | The item and the submenu's trigger have a 2 px inset focus ring |
| `dropdown-menu.tsx` | 121, 172 | type | `textValue` passed only when set |
| `input.tsx` | 21 | focus, fill | The focus edge also shows when invalid |
| `input-group.tsx` | 17 | focus, fill | The focus edge also shows when invalid |
| `input-group.tsx` | 52 | lint | `biome-ignore` for `useKeyWithClickEvents`: a click only moves focus to the field |
| `input-group.tsx` | 53 | lint | `biome-ignore` for `useSemanticElements`: a `fieldset` cannot be laid out inside the field's row |
| `input-group.tsx` | 122, 138 | type | Props taken from `Input` and `Textarea`, with a plain `className` |
| `label.tsx` | 1 | lint | The unused React import removed |
| `popover.tsx` | 35 | focus | The popover has a 2 px focus outline in place of `outline-hidden`: it takes focus itself when it holds only text |
| `radio-group.tsx` | 25 | focus, fill | The focus edge also shows when invalid. A chosen radio no longer has an edge of its own when invalid (`border-primary`), so at rest its edge is the `destructive` one |
| `select.tsx` | 91 | focus, fill | The focus edge also shows when invalid |
| `select.tsx` | 140 | type | `className` may be `undefined` |
| `select.tsx` | 165 | focus | The list has a 2 px inset focus outline in place of `outline-hidden`, for when no item can take focus, and a minimum height when it is empty, so that outline has room |
| `select.tsx` | 183 | focus | The search field keeps its group's `data-slot`, which the group watches to draw its focus edge |
| `select.tsx` | 215 | type | `textValue` passed only when set |
| `select.tsx` | 217 | focus | The item has a 2 px inset focus ring |
| `sheet.tsx` | 72 | type | `className` may be `undefined` |
| `sheet.tsx` | 89 | focus | The sheet has a 2 px inset focus outline in place of `outline-none`: it takes focus itself when it holds only text, with a minimum height that applies only when the sheet holds nothing but the close button, so that outline has room |
| `spinner.tsx` | 4 | type | Props taken from the icon |
| `switch.tsx` | 21 | focus, fill | The focus edge also shows when invalid |
| `tabs.tsx` | 68 | fill | The chosen tab in dark |
| `tabs.tsx` | 84 | focus | The panel has a 2 px focus outline in place of `outline-none` |
| `textarea.tsx` | 17 | focus, fill | The focus edge also shows when invalid |
| `toggle.tsx` | 9 | focus | The focus edge also shows when invalid |
| `toggle.tsx` | 13 | focus | The default variant has a transparent edge of 1 px, so its focus colour shows |

### Edges with no colour of their own

Tailwind 4 draws a border that has no colour class in `currentColor`, the text colour. The library has a few such edges: the card footer, the dialog footer, the sheet's edge on each side, and the empty state given a width. So `apps/web/src/styles/app.css` sets one rule inside its `@layer base`:

```css
*, ::after, ::before, ::backdrop, ::file-selector-button { border-color: var(--color-border); }
```

An edge with no colour of its own draws in `border`, as the mockup's base rule did. Any border colour class still wins, since utilities sit in a later layer. No library file was edited for it, so it is not in the tables above. The mockup's `outline-ring/50` was not copied: each library focus outline already has its own colour. The tests "library edges with no colour of their own draw in the border colour in both themes" and "the base border colour changes no edge on today's screens" (both `look.spec.ts` files) hold it.

### Measured sizes

Everything a build loads before its first paint, in bytes, each file under `gzip -9 -c <file> | wc -c`, `index.html` included. The limit is the size before the library plus 160,000. Measured on 26 December 2026, with the shell in place.

| Build and first view | Before | Now | Of that, fonts | Limit | Room |
|---|---|---|---|---|---|
| Home (year view) | 209,887 | 338,256 | 71,117 | 369,887 | 31,631 |
| Cloud, signed out (sign-in) | 261,159 | 340,147 | 46,908 | 421,159 | 81,012 |
| Cloud, signed in (trips) | 261,159 | 364,356 | 71,117 | 421,159 | 56,803 |
| Cloud with `WHENTURE_ENV=dev`, signed out | 261,676 | 340,628 | 46,908 | 421,676 | 81,048 |
| Cloud with `WHENTURE_ENV=dev`, signed in | 261,676 | 364,837 | 71,117 | 421,676 | 56,839 |

The home year view and the signed-in cloud views request three font files (Latin 400, Latin 500, Latin 600); the signed-out cloud view requests two (Latin 400, Latin 600). The others load when a screen needs them. The service worker downloads 389,757 bytes when it installs the home build, 415,857 when it installs the cloud build and 416,338 when it installs the cloud build with `WHENTURE_ENV=dev`.

## The shell

`apps/web/src/shell/` puts every screen in one frame: from 768 px a top bar with the places, New trip (cloud) and the account button; below 768 px an account row above the screen and a tab bar at the bottom. On a trip's plan, bookings, prep and costs, the trip sections sit above the screen. The account menu holds the theme (Light, Dark, Match system), Settings and Sign out. The only thing kept in local storage is the theme, under `whenture.theme`; `index.html`'s one inline script applies it before the first paint.

### Deliberate changes from the mockup

1. **Palette colours** on the top bar, the account button and the hero's dark edge (`bg-white/12`, `bg-white/14`, `border-white/22`, `hover:bg-white/10`, `dark:border-white/8`) became the same alphas of `banner-ink` (`#FFFFFE` in both themes), since Tailwind's palette is gone.
2. **The tab bar's shadow** (`shadow-[0_-1px_2px_#1f1f1e0f]`) is a raw colour, which the colour tests forbid. It was dropped; the top edge marks the bar.
3. **Stacking:** the mockup's bars are `z-30` and its toast `z-[60]`; here the bars are `z-10`.
4. **Menu items** are 44 px high, not 40.
5. **The trip section track** is drawn with 36 px triggers in 4 px of padding; here the links fill the 44 px track and draw the pill 4 px in.
6. **Places and sections are links,** not tabs with a sliding selection indicator.
7. **No initial and no "Signed in as S".** The button is named "Account and settings", not "Account, theme and animations".
8. **The menu** has Match system and no Animations group.
9. **The phone account button** sits in its own row, not in each page's title row.
10. **The trip sections** sit above the trip screen, not under its hero.
11. **New trip** opens the `/trips/new` page, not a sheet.
12. **The sign-out message** shows in the account row, not as the mockup's success toast, so it never floats over content.
13. **No motion** beyond the menu's own short open and close.
14. **The page container** stays `max-w-5xl p-6` for now.
15. **The coming-later pages** (When and You in the cloud, You at home, a trip's Prep and Costs) are drawn nowhere; they are built from the drawn panel and empty block.
