import { UserCircleIcon } from "@phosphor-icons/react";
import { useEffect, useRef } from "react";
import { EmptyBlock } from "../../components/whenture/EmptyBlock.tsx";
import { Panel } from "../../components/whenture/Panel.tsx";

/**
 * You, in both builds, until a profile and travel settings are here.
 * Focus goes to its title when it opens, as on the trip screens.
 */
export function YouLater() {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus({ preventScroll: true }), []);
  return (
    <main data-page="you-later" className="flex flex-col gap-6">
      <h1
        ref={title}
        tabIndex={-1}
        className="text-[28px] leading-9 font-semibold tracking-tight outline-none"
      >
        You
      </h1>
      <Panel>
        <EmptyBlock
          icon={UserCircleIcon}
          title="Coming later"
          text="Your profile and travel settings will be here. The theme is in the account menu."
        />
      </Panel>
    </main>
  );
}
