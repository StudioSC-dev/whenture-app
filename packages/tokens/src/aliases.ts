import type { TokenName } from "./tokens.ts";

/** The token an alias stands for in each theme. */
export interface AliasDefinition {
  readonly light: TokenName;
  readonly dark: TokenName;
}

const same = (token: TokenName): AliasDefinition => ({ light: token, dark: token });

/**
 * The component library's colour names, each mapped onto a token. An alias adds no colour: it is
 * written to the stylesheet as a reference to its token.
 */
export const aliases = {
  background: same("page"),
  foreground: same("ink"),
  card: same("surface"),
  "card-foreground": same("ink"),
  popover: same("surface"),
  "popover-foreground": same("ink"),
  primary: same("ink"),
  "primary-foreground": { light: "surface", dark: "page" },
  secondary: same("surfaceSunken"),
  "secondary-foreground": same("ink"),
  muted: same("surfaceSunken"),
  // inkMuted on surfaceSunken is 4.34:1 in light, under the 4.5:1 text needs
  "muted-foreground": { light: "inkDim", dark: "inkMuted" },
  accent: same("surfaceHover"),
  "accent-foreground": same("ink"),
  destructive: same("bad"),
  // The token has the same name, so no variable is added
  border: same("border"),
  // The edge of a field, 3:1 or more on a card and on the page. For edges only, never a fill
  input: { light: "inkFaint", dark: "borderDashed" },
  ring: same("inkMuted"),
} as const satisfies Record<string, AliasDefinition>;

export type AliasName = keyof typeof aliases;

export const aliasNames = Object.keys(aliases) as AliasName[];

/** `muted-foreground` becomes `--color-muted-foreground`. */
export function toAliasCssName(name: AliasName): string {
  return `--color-${name}`;
}

/** Whether the alias is its token's own name, which the stylesheet already defines. */
export function isIdentityAlias(name: AliasName): boolean {
  const { light, dark }: AliasDefinition = aliases[name];
  return light === name && dark === name;
}
