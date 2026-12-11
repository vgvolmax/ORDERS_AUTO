import { useLayoutEffect, useRef, useState } from 'react';

/** Immediate editing feedback; the workspace remains the committed business state. */
export function useDurableDraft<T>(
  value: T,
  identity: string,
  write: (next: T) => Promise<void>,
): [T, (next: T, persist?: (next: T) => Promise<void>) => Promise<void>] {
  const [draft, setDraft] = useState<{ identity: string; value: T }>();
  const owner = useRef({ pending: 0, sequence: 0 });
  useLayoutEffect(() => {
    owner.current = { pending: 0, sequence: 0 };
    setDraft(undefined);
  }, [identity]);
  function change(next: T, persist = write) {
    const generation = owner.current;
    const revision = ++generation.sequence;
    generation.pending++;
    setDraft({ identity, value: next });
    const finish = (failed: boolean) => {
      if (generation !== owner.current) return;
      generation.pending--;
      if (generation.pending === 0 || (failed && revision === generation.sequence)) setDraft(undefined);
    };
    let operation: Promise<void>;
    try {
      operation = persist(next);
    } catch (error) {
      operation = Promise.reject(error);
    }
    // Keep ignored event-handler calls safe, while allowing fields that own
    // their local text draft to observe the original save failure as well.
    void operation.then(
      () => finish(false),
      () => finish(true),
    );
    return operation;
  }
  return [draft?.identity === identity ? draft.value : value, change];
}
