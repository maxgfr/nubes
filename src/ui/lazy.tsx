/** A dialog whose code is downloaded when it is first opened, not with the first screen. */
import { signal } from "@preact/signals";
import type { FunctionComponent } from "preact";
import { useEffect } from "preact/hooks";
import { toast } from "../state";

interface DialogProps {
  onClose: () => void;
}

export function lazyDialog<P extends DialogProps>(
  load: () => Promise<FunctionComponent<P>>,
): FunctionComponent<P> {
  const loaded = signal<FunctionComponent<P> | null>(null);
  return function LazyDialog(props: P) {
    useEffect(() => {
      if (loaded.value) return;
      load().then(
        (c) => {
          loaded.value = c;
        },
        () => {
          toast("This panel could not be loaded: check your connection.", "error");
          props.onClose();
        },
      );
    }, []);
    const C = loaded.value;
    return C ? <C {...props} /> : null;
  };
}
