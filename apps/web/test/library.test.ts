import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { typeStepCss, typeSteps } from "@whenture/tokens";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { badgeVariants } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toggleVariants } from "@/components/ui/toggle";
import { ErrorBlock } from "@/components/whenture/ErrorBlock";
import { cn } from "@/lib/utils";
import { read } from "./helpers/files.ts";
import { repoRoot, webRoot } from "./helpers/paths.ts";

const uiDir = join(webRoot, "src/components/ui");

const approvedFiles = [
  "badge.tsx",
  "button.tsx",
  "calendar.tsx",
  "card.tsx",
  "collapsible.tsx",
  "combobox.tsx",
  "dialog.tsx",
  "dropdown-menu.tsx",
  "empty.tsx",
  "input-group.tsx",
  "input.tsx",
  "label.tsx",
  "popover.tsx",
  "radio-group.tsx",
  "select.tsx",
  "sheet.tsx",
  "skeleton.tsx",
  "spinner.tsx",
  "switch.tsx",
  "tabs.tsx",
  "textarea.tsx",
  "toggle-group.tsx",
  "toggle.tsx",
];

type Sources = Readonly<Record<string, string>>;

const components: Sources = Object.fromEntries(
  approvedFiles.map((name) => [name, read(join(uiDir, name))]),
);
const library: Sources = { ...components, "utils.ts": read(join(webRoot, "src/lib/utils.ts")) };

/** The source of one library file; a name that is not in the folder fails the test. */
function source(file: string, from: Sources = components): string {
  const text = from[file];
  if (text === undefined) throw new Error(`${file} is not a library file`);
  return text;
}

/** Every class-like word inside the double-quoted strings of a source text. */
function words(text: string): string[] {
  return [...text.matchAll(/"([^"\n]*)"/g)]
    .flatMap((m) => (m[1] ?? "").split(/\s+/))
    .filter(Boolean);
}

/** Splits `dark:hover:bg-card/50` into its variants and its utility; brackets keep their colons. */
function parseClass(name: string): { variants: string[]; utility: string } {
  const parts: string[] = [];
  let depth = 0;
  let part = "";
  for (const char of name) {
    if (char === "[" || char === "(") depth++;
    if (char === "]" || char === ")") depth--;
    if (char === ":" && depth === 0) {
      parts.push(part);
      part = "";
    } else part += char;
  }
  return { variants: parts, utility: part };
}

describe("the library folder", () => {
  test("the library folder holds exactly the 23 approved files", () => {
    expect(approvedFiles).toHaveLength(23);
    expect(readdirSync(uiDir).sort()).toEqual([...approvedFiles].sort());
    expect(readdirSync(join(webRoot, "src/lib"))).toEqual(["utils.ts"]);
  });

  test("every import in the library files resolves", () => {
    const manifest: { dependencies: Record<string, string> } = JSON.parse(
      read(join(webRoot, "package.json")),
    );
    const unresolved = (files: Sources) =>
      Object.entries(files).flatMap(([file, text]) =>
        [...text.matchAll(/(?:\bfrom\s+|\bimport\s*\(?\s*)"([^"]+)"/g)]
          .map((m) => m[1] ?? "")
          .filter((specifier) => {
            if (specifier === "@/lib/utils") return false;
            const component = specifier.match(/^@\/components\/ui\/(.+)$/)?.[1];
            if (component !== undefined) return !approvedFiles.includes(`${component}.tsx`);
            const name = specifier.match(/^(?:@[^/]+\/)?[^/]+/)?.[0] ?? "";
            return !(
              name in manifest.dependencies && existsSync(join(webRoot, "node_modules", name))
            );
          })
          .map((specifier) => `${file}: ${specifier}`),
      );
    expect(unresolved(library)).toEqual([]);
    expect(
      unresolved({
        "a.tsx": 'import { Checkbox } from "@/components/ui/checkbox";',
        "b.tsx": 'import { Slot } from "radix-ui";',
        "c.tsx": 'import "@/lib/other";',
        "d.tsx": 'import { useMemo } from "react";',
      }),
    ).toEqual(["a.tsx: @/components/ui/checkbox", "b.tsx: radix-ui", "c.tsx: @/lib/other"]);
  });

  test("library files carry no type escape", () => {
    const typeEscape = /@ts-(?:ignore|expect-error|nocheck)|(?:[:<|&,(]|\bas|=>)\s*any\b/;
    expect(Object.keys(library).filter((file) => typeEscape.test(source(file, library)))).toEqual(
      [],
    );
    for (const sample of ["// @ts-ignore", "x as any", "(a: any) => a", "Array<any>", "a | any"]) {
      expect(typeEscape.test(sample), sample).toBe(true);
    }
  });

  test("components.json pins the aria-nova style, Phosphor icons and the app stylesheet", () => {
    expect(JSON.parse(read(join(webRoot, "components.json")))).toMatchObject({
      style: "aria-nova",
      iconLibrary: "phosphor",
      tailwind: { css: "src/styles/app.css", cssVariables: true },
      aliases: { components: "@/components", ui: "@/components/ui", utils: "@/lib/utils" },
    });
  });
});

describe("library colours", () => {
  const tailwindTheme = read(join(webRoot, "node_modules/tailwindcss/theme.css"));
  const declared = (css: string) => [...css.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1] ?? "");
  const variables = new Set([
    ...declared(read(join(repoRoot, "packages/tokens/dist/tokens.css"))),
    ...declared(read(join(webRoot, "src/styles/app.css"))),
    // The app resets Tailwind's own colours, so those names mean nothing here
    ...declared(tailwindTheme).filter((name) => !name.startsWith("--color-")),
    // React Aria sets these two on every popover
    "--trigger-width",
    "--trigger-anchor-point",
  ]);

  const palette =
    /(?<![\w-])(?:bg|text|border|ring|outline|fill|stroke|from|via|to|shadow|inset-shadow|inset-ring|decoration|accent|caret|divide|placeholder)(?:-[trblxyse])?-(?:black|white|slate|gray|zinc|neutral|stone|taupe|mauve|mist|olive|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)(?![\w])(?:-\d+)?/g;
  const literal = /(?<![\w-])(?:oklch|oklab|lab|lch|color)\(/g;

  function colourProblems(text: string): string[] {
    // A file may set a variable for its own use, as a class ([--gap:4px]) or a style ("--gap": ...)
    const own = new Set([...text.matchAll(/["[](--[\w-]+)"?:/g)].map((m) => m[1] ?? ""));
    const used = [...text.matchAll(/(?:\bvar|-)\((--[\w-]+)/g)].map((m) => m[1] ?? "");
    return [
      ...(text.match(palette) ?? []),
      ...(text.match(literal) ?? []),
      ...used.filter((name) => !own.has(name) && !variables.has(name)),
    ];
  }

  test("library components use only token colours", () => {
    const found = Object.entries(components).flatMap(([file, text]) =>
      colourProblems(text).map((problem) => `${file}: ${problem}`),
    );
    expect(found).toEqual([]);
    expect(colourProblems('"bg-white/12 dark:border-t-zinc-800"')).toEqual([
      "bg-white",
      "border-t-zinc-800",
    ]);
    expect(colourProblems('"bg-[oklch(0.2_0_0)]"')).toEqual(["oklch("]);
    expect(colourProblems('"bg-[color-mix(in_oklch,var(--secondary),transparent)]"')).toEqual([
      "--secondary",
    ]);
    expect(colourProblems('"w-(--nowhere) [--gap:1px] p-(--gap)"')).toEqual(["--nowhere"]);
  });

  test("Whenture's parts use only token colours", () => {
    const partsDir = join(webRoot, "src/components/whenture");
    const parts = readdirSync(partsDir).sort();
    expect(parts).toEqual([
      "EmptyBlock.tsx",
      "ErrorBlock.tsx",
      "Hero.tsx",
      "KindTile.tsx",
      "ListRow.tsx",
      "Mark.tsx",
      "Panel.tsx",
      "SkeletonRows.tsx",
      "StatusChip.tsx",
    ]);
    const found = parts.flatMap((file) =>
      colourProblems(read(join(partsDir, file))).map((problem) => `${file}: ${problem}`),
    );
    expect(found).toEqual([]);
    expect(colourProblems('"bg-white/12"')).toEqual(["bg-white"]);
  });

  test("the shell uses only token colours", () => {
    const shellDir = join(webRoot, "src/shell");
    const files = readdirSync(shellDir, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.tsx?$/.test(file))
      .sort();
    expect(files).toEqual(
      expect.arrayContaining([
        "Shell.tsx",
        "TripSections.tsx",
        "pages/CostsLater.tsx",
        "pages/PrepLater.tsx",
        "pages/WhenLater.tsx",
        "pages/YouLater.tsx",
        "places-cloud.tsx",
        "places-home.tsx",
        "places.tsx",
      ]),
    );
    const found = files.flatMap((file) =>
      colourProblems(read(join(shellDir, file))).map((problem) => `${file}: ${problem}`),
    );
    expect(found).toEqual([]);
    expect(colourProblems('"bg-white/12"')).toEqual(["bg-white"]);
  });

  /** Every fill that the approved copies drew with the input colour, at its approved alpha. */
  const fills = [
    "button.tsx dark:bg-border-strong/30",
    "button.tsx dark:hover:bg-border-strong/50",
    "combobox.tsx *:data-[slot=input-group]:bg-border-strong/30",
    "combobox.tsx dark:bg-border-strong/30",
    "input-group.tsx dark:bg-border-strong/30",
    "input-group.tsx has-disabled:[&:not(:has([popover]_:disabled))]:bg-border-strong/50",
    "input-group.tsx dark:has-disabled:[&:not(:has([popover]_:disabled))]:bg-border-strong/80",
    "input.tsx disabled:bg-border-strong/50",
    "input.tsx dark:bg-border-strong/30",
    "input.tsx dark:disabled:bg-border-strong/80",
    "radio-group.tsx dark:bg-border-strong/30",
    "select.tsx dark:bg-border-strong/30",
    "select.tsx dark:hover:bg-border-strong/50",
    "switch.tsx not-data-selected:bg-border-strong",
    "switch.tsx dark:not-data-selected:bg-border-strong/80",
    "switch.tsx data-unchecked:bg-border-strong",
    "switch.tsx dark:data-unchecked:bg-border-strong/80",
    "tabs.tsx dark:data-selected:bg-border-strong/30",
    "textarea.tsx disabled:bg-border-strong/50",
    "textarea.tsx dark:bg-border-strong/30",
    "textarea.tsx dark:disabled:bg-border-strong/80",
  ];

  test("library fills keep their drawn colour", () => {
    const fillsOf = (files: Sources) =>
      Object.entries(files)
        .flatMap(([file, text]) => words(text).map((name) => ({ file, name })))
        .filter(({ name }) => /^bg-(?:input|border-strong)(?:\/|$)/.test(parseClass(name).utility))
        .map(({ file, name }) => `${file} ${name}`)
        .sort();
    const expected = [...fills].sort();
    expect(fillsOf(components)).toEqual(expected);

    const input = source("input.tsx");
    for (const changed of [
      input.replace("dark:bg-border-strong/30 ", ""),
      input.replace("dark:bg-border-strong/30", "dark:bg-input/30"),
      input.replace("dark:bg-border-strong/30", "dark:bg-border-strong/40"),
    ]) {
      expect(changed).not.toBe(input);
      expect(fillsOf({ ...components, "input.tsx": changed })).not.toEqual(expected);
    }
  });

  test("the combobox search field and the secondary hover use the approved expressions", () => {
    const field = words(source("combobox.tsx")).filter((name) =>
      /^\*:data-\[slot=input-group\]:(?:border|bg)-/.test(name),
    );
    expect(field).toEqual([
      "*:data-[slot=input-group]:border-input",
      "*:data-[slot=input-group]:bg-border-strong/30",
    ]);
    const hover = cn(buttonVariants({ variant: "secondary" }))
      .split(" ")
      .filter((name) => name.startsWith("hover:bg-"));
    expect(hover).toEqual([
      "hover:bg-[color-mix(in_oklch,var(--color-secondary),var(--color-foreground)_5%)]",
    ]);
  });
});

describe("library focus", () => {
  const isFocus = (variant: string) =>
    /focus(?:-visible|-within|ed)/.test(variant) && !/^group-has-/.test(variant);
  const isInvalid = (variant: string) => /invalid/.test(variant);

  /**
   * The opaque focus marks a class list draws, with their widths. A translucent halo, a background
   * change, an edge of no width, a mark another class overrides and a faded control count as none.
   */
  function focusMarks(list: string): string[] {
    const classes = list.split(/\s+/).map(parseClass);
    const plain = classes.filter((c) => c.variants.length === 0).map((c) => c.utility);
    const focused = classes.filter((c) => c.variants.some(isFocus));
    const last = (names: string[], pattern: RegExp) =>
      names.flatMap((name) => name.match(pattern)?.[1] ?? []).at(-1);
    const marks: string[] = [];

    const faded = plain.some((name) => /^opacity-(?!100$)/.test(name));
    if (faded && !focused.some((c) => c.utility === "opacity-100")) return [];

    // A width reads "1" when the utility names none: border, ring, outline
    const width = (names: string[], kind: string) => {
      const pattern = new RegExp(`^(${kind}(?:-\\d+|-\\[\\d+px\\])?)$`);
      const found = last(names, pattern);
      if (found === undefined) return undefined;
      return found === kind ? "1" : found.replace(/^[a-z]+-\[?|px\]$/g, "");
    };

    for (const colour of focused) {
      const kind = colour.utility.match(/^(border|ring|outline)-ring$/)?.[1];
      if (kind === undefined || colour.variants.some(isInvalid)) continue;
      const same = focused
        .filter((c) => c.variants.join(":") === colour.variants.join(":"))
        .map((c) => c.utility);
      // The last colour under the same variants wins
      const colours = same.filter((name) =>
        new RegExp(`^${kind}-(?!\\d|\\[\\d|inset$)[a-z]`).test(name),
      );
      if (colours.at(-1) !== `${kind}-ring`) continue;
      const drawn = width(same, kind) ?? (kind === "border" ? width(plain, kind) : undefined);
      if (drawn === undefined || drawn === "0") continue;
      // Tailwind keeps an outline-none or outline-hidden style under a later outline width
      if (kind === "outline" && plain.some((name) => /^outline-(?:none|hidden)$/.test(name))) {
        continue;
      }
      if (kind === "border") {
        const invalidEdge = classes.some(
          (c) =>
            c.variants.some(isInvalid) &&
            !c.variants.some(isFocus) &&
            c.utility === "border-destructive",
        );
        const repaired = focused.some(
          (c) => c.variants.some(isInvalid) && c.utility === "border-ring",
        );
        if (invalidEdge && !repaired) continue;
        // An edge for invalid and one more state, chosen for one, may win over the repair
        const overridden = classes.some(
          (c) =>
            c.variants.some(isInvalid) &&
            c.variants.some((variant) => variant !== "dark" && !isInvalid(variant)) &&
            !c.variants.some(isFocus) &&
            /^border-(?!\d|\[\d|[trblxyse](?:-|$))/.test(c.utility),
        );
        if (overridden) continue;
      }
      marks.push(`${kind} ${drawn}`);
    }
    return marks;
  }

  /** The class text of the element with this tag or slot: from there to its `{...props}`. */
  function classText(file: string, marker: string): string {
    const text = source(file);
    const start = text.indexOf(marker);
    if (start < 0) throw new Error(`${file} has no ${marker}`);
    const end = text.indexOf("{...props}", start);
    return words(text.slice(start + marker.length, end)).join(" ");
  }

  /** The classes of the element with this slot alone, for one that takes no `{...props}`. */
  function ownClasses(file: string, slot: string): string {
    const element = source(file).match(
      new RegExp(`<\\w+\\s+data-slot="${slot}"[^>]*?className="([^"]*)"`),
    );
    if (!element?.[1]) throw new Error(`${file} has no ${slot} with its own classes`);
    return element[1];
  }

  const buttonVariantNames = [
    "default",
    "outline",
    "secondary",
    "ghost",
    "destructive",
    "link",
  ] as const;
  const badgeVariantNames = [
    "default",
    "secondary",
    "destructive",
    "outline",
    "ghost",
    "link",
    "good",
    "warn",
    "bad",
    "info",
    "idea",
    "neutral",
    "onBanner",
  ] as const;
  const buttonSizes = [
    "default",
    "xs",
    "sm",
    "lg",
    "icon",
    "icon-xs",
    "icon-sm",
    "icon-lg",
  ] as const;

  /** Every focusable control and variant, with the opaque mark it must show. */
  const inventory: { control: string; classes: string; mark: string }[] = [
    ...buttonVariantNames.flatMap((variant) =>
      buttonSizes.map((size) => ({
        control: `button ${variant} ${size}`,
        classes: cn(buttonVariants({ variant, size })),
        mark: "border 1",
      })),
    ),
    ...badgeVariantNames.map((variant) => ({
      control: `badge ${variant}`,
      classes: cn(badgeVariants({ variant })),
      mark: "border 1",
    })),
    ...(["default", "outline"] as const).flatMap((variant) => [
      {
        control: `toggle ${variant}`,
        classes: cn(toggleVariants({ variant })),
        mark: "border 1",
      },
      {
        control: `toggle group item ${variant}`,
        classes: cn(
          classText("toggle-group.tsx", 'data-slot="toggle-group-item"'),
          toggleVariants({ variant }),
        ),
        mark: "border 1",
      },
    ]),
    ...(
      [
        ["input.tsx", 'data-slot="input"', "border 1"],
        ["textarea.tsx", 'data-slot="textarea"', "border 1"],
        // The group draws the edge of the field inside it
        ["input-group.tsx", 'data-slot="input-group"', "border 1"],
        ["combobox.tsx", 'data-slot="combobox-chips"', "border 1"],
        ["select.tsx", 'data-slot="select-trigger"', "border 1"],
        ["radio-group.tsx", 'data-slot="radio-group-item"', "border 1"],
        ["switch.tsx", 'data-slot="switch"', "border 1"],
        ["tabs.tsx", 'data-slot="tabs-trigger"', "outline 1"],
        ["tabs.tsx", 'data-slot="tabs-content"', "outline 2"],
        ["collapsible.tsx", 'data-slot="collapsible-trigger"', "outline 2"],
        ["combobox.tsx", 'data-slot="combobox-trigger"', "outline 2"],
        ["combobox.tsx", 'data-slot="combobox-chip"', "outline 2"],
        ["combobox.tsx", 'data-slot="combobox-item"', "ring 2"],
        ["select.tsx", 'data-slot="select-item"', "ring 2"],
        ["dropdown-menu.tsx", 'data-slot="dropdown-menu-sub-trigger"', "ring 2"],
        // Containers that take focus themselves when nothing inside them can
        ["popover.tsx", 'data-slot="popover-content"', "outline 2"],
        ["dropdown-menu.tsx", "<MenuPrimitive", "outline 2"],
        ["select.tsx", 'data-slot="select-list"', "outline 2"],
      ] as const
    ).map(([file, marker, mark]) => ({
      control: marker,
      classes: classText(file, marker),
      mark,
    })),
    { control: "dialog", classes: ownClasses("dialog.tsx", "dialog"), mark: "outline 2" },
    { control: "sheet", classes: ownClasses("sheet.tsx", "sheet"), mark: "outline 2" },
    {
      control: "dropdown menu item",
      classes:
        source("dropdown-menu.tsx").match(/dropdownMenuItemVariants = cva\(\s*"([^"]+)"/)?.[1] ??
        "",
      mark: "ring 2",
    },
    {
      control: "calendar day",
      classes: cn(
        buttonVariants({ variant: "ghost", size: "icon" }),
        source("calendar.tsx").match(/"(relative isolate z-10 flex aspect-square[^"]+)"/)?.[1],
      ),
      mark: "border 1",
    },
  ];

  test("every focusable library control has an opaque focus indicator in every variant", () => {
    const missing = inventory
      .filter(({ classes, mark }) => !focusMarks(classes).includes(mark))
      .map(({ control, classes, mark }) => `${control}: ${mark}, found ${focusMarks(classes)}`);
    expect(missing).toEqual([]);

    // The checker itself: what does not count as a mark
    for (const [reason, classes] of [
      ["a zero-width border", "focus-visible:border-ring"],
      ["a border switched off", "border border-0 focus-visible:border-ring"],
      ["a halo only", "border focus-visible:ring-3 focus-visible:ring-ring/50"],
      ["a background change", "outline-none focus-visible:bg-accent"],
      ["an edge replaced", "border focus-visible:border-ring focus-visible:border-destructive/40"],
      [
        "an edge lost when invalid",
        "border focus-visible:border-ring aria-invalid:border-destructive",
      ],
      [
        "an edge lost when invalid and chosen",
        "border data-focus-visible:border-ring data-invalid:border-destructive data-invalid:data-focus-visible:border-ring data-invalid:data-selected:border-primary",
      ],
      [
        "an outline without its style",
        "outline-none focus-visible:outline-2 focus-visible:outline-ring",
      ],
      ["a ring without a width", "focus-visible:ring-ring"],
      ["a faded control", "border opacity-50 focus-visible:border-ring"],
    ] as const) {
      expect(focusMarks(classes), reason).toEqual([]);
    }
  });

  test("a container with an inset outline keeps a height for it when it holds nothing", () => {
    const heights = [
      [classText("select.tsx", 'data-slot="select-list"'), "data-empty:min-h-4"],
      [classText("dropdown-menu.tsx", "<MenuPrimitive"), "data-empty:min-h-4"],
      [ownClasses("sheet.tsx", "sheet"), "[&:not(:has(>:not([data-slot=sheet-close])))]:min-h-4"],
    ] as const;
    for (const [classes, height] of heights) {
      const names = classes.split(" ");
      expect(names).toContain("focus-visible:-outline-offset-2");
      expect(names).toContain(height);
    }
    // The sheet's minimum applies only when it holds nothing but the close button
    expect(ownClasses("sheet.tsx", "sheet").split(" ")).not.toContain("min-h-4");
  });

  test("the focus inventory names every focusable element the library renders", () => {
    // Each primitive that takes the keyboard, with the slot the inventory knows it by, or its name
    const primitives =
      /<(ButtonPrimitive|LinkPrimitive|TogglePrimitive|CollapsibleTriggerPrimitive|InputPrimitive|TextareaPrimitive|RadioPrimitive|SwitchPrimitive|TabPrimitive|TabPanelPrimitive|ListBoxItemPrimitive|MenuItemPrimitive|TagPrimitive|CalendarCell|DialogPrimitive|SheetPrimitive|PopoverPrimitive|MenuPrimitive|ListBoxPrimitive)\b([^>]*)/g;
    const slots = Object.values(components).flatMap((text) =>
      [...text.matchAll(primitives)].map((m) => m[2]?.match(/data-slot="([^"]+)"/)?.[1] ?? m[1]),
    );
    expect(slots.sort()).toEqual(
      [
        "button",
        "button",
        "CalendarCell",
        "collapsible-trigger",
        "combobox-chip",
        // The chips' own input: its group draws the edge
        "combobox-chip-input",
        "combobox-item",
        "combobox-trigger",
        // Focus stays in the field while its list is open
        "combobox-content",
        "combobox-list",
        "dialog",
        "dropdown-menu-item",
        "dropdown-menu-sub-trigger",
        "input",
        "MenuPrimitive",
        "popover-content",
        // The menu's popover: the menu in it takes focus
        "PopoverPrimitive",
        "radio-group-item",
        // The select's popover: the list in it takes focus
        "select-content",
        "select-item",
        "select-list",
        "select-trigger",
        "sheet",
        "switch",
        "tabs-content",
        "tabs-trigger",
        "textarea",
        "toggle",
        "toggle-group-item",
      ].sort(),
    );
  });

  test("a button inside another component keeps its focus indicator", () => {
    const nested = Object.entries(components).flatMap(([file, text]) =>
      [
        ...text.matchAll(
          /<(?:Button|InputGroupButton|DialogClose|SheetClose)\b[^>]*?className="([^"]*)"/g,
        ),
      ].map((m) => ({ file, extra: m[1] ?? "" })),
    );
    // Calendar 2, combobox trigger and chip remove, dialog close, sheet close
    expect(nested).toHaveLength(6);
    const lost = nested.filter(
      ({ extra }) =>
        !focusMarks(cn(buttonVariants({ variant: "ghost" }), extra)).includes("border 1"),
    );
    expect(lost).toEqual([]);
  });

  test("a field inside an input group keeps the slot its group watches for focus", () => {
    const renamed = Object.entries(components).flatMap(([file, text]) =>
      [...text.matchAll(/<InputGroup(?:Input|Textarea)\b[^>]*data-slot=/g)].map(() => file),
    );
    expect(renamed).toEqual([]);
  });

  test("an unavailable calendar day is not faded while it has focus", () => {
    const unavailable = source("calendar.tsx").match(/isUnavailable: \{\s*true: "([^"]+)"/)?.[1];
    expect(unavailable?.split(" ")).toEqual(
      expect.arrayContaining(["opacity-50", "data-[focused=true]:opacity-100"]),
    );
  });
});

describe("library basics", () => {
  test("the Input's required classes are all present", () => {
    const required = {
      edge: ["rounded-lg", "border", "border-input"],
      fill: ["bg-card", "dark:bg-border-strong/30"],
      disabled: [
        "disabled:pointer-events-none",
        "disabled:cursor-not-allowed",
        "disabled:bg-border-strong/50",
        "disabled:opacity-50",
        "dark:disabled:bg-border-strong/80",
      ],
      invalid: [
        "aria-invalid:border-destructive",
        "aria-invalid:ring-3",
        "aria-invalid:ring-destructive/20",
        "dark:aria-invalid:border-destructive/50",
        "dark:aria-invalid:ring-destructive/40",
      ],
      focus: [
        "outline-none",
        "focus-visible:border-ring",
        "focus-visible:ring-3",
        "focus-visible:ring-ring/50",
        "aria-invalid:focus-visible:border-ring",
      ],
      height: ["h-ctl"],
    };
    const markup = renderToStaticMarkup(createElement(Input));
    const rendered = new Set(
      (markup.match(/ class="([^"]*)"/)?.[1] ?? "").replaceAll("&amp;", "&").split(" "),
    );
    const missing = Object.values(required)
      .flat()
      .filter((name) => !rendered.has(name));
    expect(missing).toEqual([]);
  });

  test("the recorded type steps equal the installed Tailwind defaults", () => {
    const theme = read(join(webRoot, "node_modules/tailwindcss/theme.css"));
    const value = (name: string) => theme.match(new RegExp(`^\\s*${name}: ([^;]+);$`, "m"))?.[1];
    const installed = Object.keys(typeSteps).map((step) => [
      step,
      { size: value(`--text-${step}`), lineHeight: value(`--text-${step}--line-height`) },
    ]);
    expect(Object.entries(typeSteps).map(([step, entry]) => [step, typeStepCss(entry)])).toEqual(
      installed,
    );
  });
});

describe("Whenture's parts", () => {
  interface Element {
    type: unknown;
    props: Record<string, unknown>;
  }
  const isElement = (node: unknown): node is Element =>
    typeof node === "object" && node !== null && "type" in node && "props" in node;

  /** The first element that `matches`, in a tree of elements walked through their children. */
  function findElement(node: unknown, matches: (element: Element) => boolean): Element | null {
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = findElement(child, matches);
        if (found) return found;
      }
      return null;
    }
    if (!isElement(node)) return null;
    if (matches(node)) return node;
    return findElement(node.props.children, matches);
  }

  test("the error block's Try again calls onRetry once", () => {
    let retries = 0;
    const block = ErrorBlock({ what: "your trips", onRetry: () => retries++ });
    const isButton = (element: Element) =>
      typeof element.type === "function" && element.type.name === "Button";
    const button = findElement(block, isButton);
    expect(button?.props.variant).toBe("outline");
    expect(button?.props.children).toBe("Try again");
    // The control: the walk finds nothing that is not there
    expect(findElement(block, (element) => element.type === "a")).toBeNull();
    const press = button?.props.onPress;
    expect(typeof press).toBe("function");
    expect(retries).toBe(0);
    if (typeof press === "function") press();
    expect(retries).toBe(1);
  });

  /** Each import of a part other than the mark, the panel and the empty block, by file. */
  function unplacedImports(files: Readonly<Record<string, string>>): string[] {
    return Object.entries(files).flatMap(([file, text]) =>
      [...text.matchAll(/["']([^"']*components\/whenture\/([\w-]+)(?:\.tsx?)?)["']/g)]
        .filter(([, , part]) => !["Mark", "Panel", "EmptyBlock"].includes(part ?? ""))
        .map(([, specifier]) => `${file}: ${specifier}`),
    );
  }

  test("only the mark, the panel and the empty block are placed in R2", () => {
    const sources: Record<string, string> = {};
    for (const dir of ["src/routes", "src/auth", "src/shell"]) {
      if (!existsSync(join(webRoot, dir))) continue;
      for (const file of readdirSync(join(webRoot, dir), { recursive: true, encoding: "utf8" }))
        if (/\.tsx?$/.test(file)) sources[`${dir}/${file}`] = read(join(webRoot, dir, file));
    }
    expect(Object.keys(sources).length).toBeGreaterThan(50);
    expect(unplacedImports(sources)).toEqual([]);
    expect(
      unplacedImports({
        "a.tsx": 'import { Hero } from "@/components/whenture/Hero.tsx";',
        "b.tsx": 'import { Panel } from "../../components/whenture/Panel.tsx";',
        "c.tsx": 'import { TripChip } from "../components/whenture/StatusChip";',
      }),
    ).toEqual([
      "a.tsx: @/components/whenture/Hero.tsx",
      "c.tsx: ../components/whenture/StatusChip",
    ]);
  });
});
