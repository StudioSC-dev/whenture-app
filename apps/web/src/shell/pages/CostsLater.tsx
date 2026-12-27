import { WalletIcon } from "@phosphor-icons/react";
import { useEffect, useRef } from "react";
import { EmptyBlock } from "../../components/whenture/EmptyBlock.tsx";
import { Panel } from "../../components/whenture/Panel.tsx";

/**
 * A trip's Costs, for any trip id: checking the trip would need a read.
 * Focus goes to its title when it opens, as on the trip screens.
 */
export function CostsLater() {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus({ preventScroll: true }), []);
  return (
    <main data-page="costs-later" className="flex flex-col gap-6">
      <h1
        ref={title}
        tabIndex={-1}
        className="text-[28px] leading-9 font-semibold tracking-tight outline-none"
      >
        Costs
      </h1>
      <Panel>
        <EmptyBlock
          icon={WalletIcon}
          title="Coming later"
          text="What this trip costs will be here."
        />
      </Panel>
    </main>
  );
}
