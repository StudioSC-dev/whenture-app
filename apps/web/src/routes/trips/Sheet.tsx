import type { ReactNode } from "react";
import { Dialog, Modal, ModalOverlay } from "react-aria-components";

/**
 * A dialog at the bottom of the screen, as wide as the phone. It holds focus, gives it back to the
 * button that opened it, and stays above the keyboard. A tap outside does nothing, so a slip can't
 * lose what was typed; Escape asks to leave.
 */
export function Sheet({ onEscape, children }: { onEscape: () => void; children: ReactNode }) {
  return (
    <ModalOverlay
      isOpen
      onOpenChange={(open) => {
        if (!open) onEscape();
      }}
      className="absolute top-0 left-0 z-20 h-(--page-height) w-full overflow-clip bg-banner/50 transition-opacity duration-200 data-entering:opacity-0 motion-reduce:transition-none dark:bg-page/70"
    >
      <Modal className="sticky top-0 left-0 flex h-(--visual-viewport-height) w-full items-end justify-center transition-transform duration-200 data-entering:translate-y-full motion-reduce:transition-none">
        <Dialog className="flex max-h-[92%] w-full max-w-lg flex-col rounded-t-3xl border border-border bg-surface outline-none">
          {children}
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
