import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/*
 * The names app.css adds to Tailwind's scales, so tailwind-merge sorts them into their groups and
 * does not read them as colours: "ctl" is the 44px control size (h-ctl, size-ctl), "hero" a text
 * size, "e1", "e3" and "glow" the elevations, and "out-soft" an easing.
 */
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      spacing: ["ctl"],
      text: ["hero"],
      shadow: ["e1", "e3", "glow"],
      ease: ["out-soft"],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
