import { CalendarDotsIcon } from "@phosphor-icons/react";
import { useEffect, useRef } from "react";
import { EmptyBlock } from "../../components/whenture/EmptyBlock.tsx";
import { Panel } from "../../components/whenture/Panel.tsx";

/**
 * The cloud build's When, until the best months to go are shown here.
 * Focus goes to its title when it opens, as on the trip screens.
 */
export function WhenLater() {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus({ preventScroll: true }), []);
  return (
    <main data-page="when-later" className="flex flex-col gap-6">
      <h1
        ref={title}
        tabIndex={-1}
        className="text-[28px] leading-9 font-semibold tracking-tight outline-none"
      >
        When
      </h1>
      <Panel>
        <EmptyBlock
          icon={CalendarDotsIcon}
          title="Coming later"
          text="The best months to go, from the prices Whenture collects, will show here."
        />
      </Panel>
    </main>
  );
}
