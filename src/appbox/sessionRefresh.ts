export type SessionRefreshReason = 'poll' | 'work' | 'source' | 'confirmed-work' | 'confirmed-catalog';

export function createSessionRefresh(check: (reasons: ReadonlySet<SessionRefreshReason>) => Promise<void>) {
  let pending = new Set<SessionRefreshReason>();
  let running: Promise<void> | undefined;

  async function drain() {
    try {
      while (pending.size) {
        const batch = pending;
        pending = new Set();
        await check(batch);
      }
    } finally {
      running = undefined;
    }
  }

  return (reason: SessionRefreshReason) => {
    pending.add(reason);
    return running ??= Promise.resolve().then(drain);
  };
}
