import {
  CaretDownIcon,
  CircleHalfIcon,
  type Icon,
  MoonIcon,
  PaintBrushIcon,
  SignOutIcon,
  SunIcon,
  UserCircleIcon,
} from "@phosphor-icons/react";
import { useNavigate } from "@tanstack/react-router";
import type { Selection } from "react-aria-components";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { setTheme, type Theme, useTheme } from "./theme.ts";

const THEMES: readonly { id: Theme; name: string; icon: Icon }[] = [
  { id: "light", name: "Light", icon: SunIcon },
  { id: "dark", name: "Dark", icon: MoonIcon },
  { id: "system", name: "Match system", icon: CircleHalfIcon },
];

const ITEM = "min-h-ctl px-2.5";

/*
 * A mouse or touch open puts focus on the menu itself, and Chrome can match that script focus as
 * :focus-visible (on a page with no earlier click), so the library's outline for an empty menu
 * would ring the whole menu. Every open by keyboard focuses an item, which shows its own inset
 * ring, and this menu is never empty, so the menu's own outline is turned off here.
 */
const MENU = "w-60 p-1.5 [&_[role=menu]:focus-visible]:outline-none";

/**
 * The account button and its menu: the theme, Settings and Sign out. The shell places one in the
 * top bar and one in the account row; CSS shows one of them at each width. Escape, or picking an
 * item, closes the menu and puts focus back on the button (React Aria's `MenuTrigger`). Sign out is
 * the shell's, so it carries on with the menu closed; while it waits, the item is disabled.
 */
export function AccountMenu({
  bar,
  signingOut,
  onSignOut,
  className,
}: {
  /** The top bar's button is drawn on the banner; the account row's on the page. */
  bar: "top" | "row";
  signingOut: boolean;
  onSignOut: () => void;
  className?: string;
}) {
  const theme = useTheme();
  const navigate = useNavigate();

  const pick = (keys: Selection) => {
    if (keys === "all") return;
    const [key] = keys;
    if (key === "light" || key === "dark" || key === "system") setTheme(key);
  };

  return (
    <DropdownMenuTrigger>
      <Button
        variant="ghost"
        aria-label="Account and settings"
        className={cn(
          "h-ctl gap-1.5 rounded-full px-1.5 transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid",
          bar === "top"
            ? "text-banner-ink hover:bg-banner-ink/10 focus-visible:outline-banner-ink dark:hover:bg-banner-ink/10"
            : "focus-visible:outline-ring",
          className,
        )}
      >
        <span
          data-slot="account-circle"
          className={cn(
            "flex size-8 items-center justify-center rounded-full",
            bar === "top" ? "bg-banner-ink/14 text-banner-ink" : "bg-info-tint text-info",
          )}
        >
          <UserCircleIcon aria-hidden className="size-5" />
        </span>
        <CaretDownIcon aria-hidden className="size-4 opacity-80" />
      </Button>
      <DropdownMenu placement="bottom end" className={MENU}>
        <DropdownMenuGroup
          selectionMode="single"
          disallowEmptySelection
          selectedKeys={[theme]}
          onSelectionChange={pick}
        >
          <DropdownMenuLabel className="px-2.5 py-1.5">Theme</DropdownMenuLabel>
          {THEMES.map(({ id, name, icon: ItemIcon }) => (
            <DropdownMenuItem key={id} id={id} textValue={name} className={ITEM}>
              <ItemIcon aria-hidden />
              {name}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          textValue="Settings"
          className={ITEM}
          onAction={() => void navigate({ to: "/you" })}
        >
          <PaintBrushIcon aria-hidden />
          Settings
        </DropdownMenuItem>
        <DropdownMenuItem
          textValue="Sign out"
          className={ITEM}
          isDisabled={signingOut}
          onAction={onSignOut}
        >
          <SignOutIcon aria-hidden />
          Sign out
        </DropdownMenuItem>
      </DropdownMenu>
    </DropdownMenuTrigger>
  );
}
