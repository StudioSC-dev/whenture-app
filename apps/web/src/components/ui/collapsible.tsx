import {
  type ButtonProps,
  DisclosurePanel as CollapsibleContentPrimitive,
  Disclosure as CollapsiblePrimitive,
  Button as CollapsibleTriggerPrimitive,
  composeRenderProps,
  type DisclosurePanelProps,
  type DisclosureProps,
} from "react-aria-components";
import { cn } from "@/lib/utils";

function Collapsible({ ...props }: DisclosureProps) {
  return <CollapsiblePrimitive data-slot="collapsible" {...props} />;
}

function CollapsibleTrigger({ className, ...props }: ButtonProps) {
  return (
    <CollapsibleTriggerPrimitive
      slot="trigger"
      data-slot="collapsible-trigger"
      className={composeRenderProps(className, (className) =>
        cn("focus-visible:outline-2 focus-visible:outline-ring", className),
      )}
      {...props}
    />
  );
}

function CollapsibleContent({ ...props }: DisclosurePanelProps) {
  return <CollapsibleContentPrimitive data-slot="collapsible-content" {...props} />;
}

export { Collapsible, CollapsibleContent, CollapsibleTrigger };
