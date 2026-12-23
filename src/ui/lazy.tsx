/** A dialog whose code is downloaded when it is first opened, not with the first screen. */
import { signal } from "@preact/signals";
import type { FunctionComponent } from "preact";
import { useEffect } from "preact/hooks";
import { toast } from "../state";

interface DialogProps {
  onClose: () => void;
}

export function lazyDialog(
  load: () => Promise<FunctionComponent<DialogProps>>,
): FunctionComponent<DialogProps> {
  const loaded = signal<FunctionComponent<DialogProps> | null>(null);
  return function LazyDialog({ onClose }: DialogProps) {
    useEffect(() => {
      if (loaded.value) return;
      load().then(
        (c) => {
          loaded.value = c;
        },
        () => {
          toast("This panel could not be loaded: check your connection.", "error");
          onClose();
        },
      );
    }, []);
    const C = loaded.value;
    return C ? <C onClose={onClose} /> : null;
  };
}
