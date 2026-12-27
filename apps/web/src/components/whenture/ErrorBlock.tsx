import { WifiSlashIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { EmptyBlock } from "./EmptyBlock.tsx";

/** A read that failed: what could not load, and a way to try again. */
export function ErrorBlock({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <EmptyBlock
      icon={WifiSlashIcon}
      title={`Couldn't load ${what}`}
      text="Check your connection and try again. Nothing you entered is lost."
    >
      <Button variant="outline" onPress={onRetry}>
        Try again
      </Button>
    </EmptyBlock>
  );
}
