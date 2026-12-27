import { ListChecksIcon } from "@phosphor-icons/react";
import { useEffect, useRef } from "react";
import { EmptyBlock } from "../../components/whenture/EmptyBlock.tsx";
import { Panel } from "../../components/whenture/Panel.tsx";

/**
 * A trip's Prep, for any trip id: checking the trip would need a read.
 * Focus goes to its title when it opens, as on the trip screens.
 */
export function PrepLater() {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus({ preventScroll: true }), []);
  return (
    <main data-page="prep-later" className="flex flex-col gap-6">
      <h1
        ref={title}
        tabIndex={-1}
        className="text-[28px] leading-9 font-semibold tracking-tight outline-none"
      >
        Prep
      </h1>
      <Panel>
        <EmptyBlock
          icon={ListChecksIcon}
          title="Coming later"
          text="A checklist for this trip will be here."
        />
      </Panel>
    </main>
  );
}
