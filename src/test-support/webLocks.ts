/** Test support: a deterministic in-process Web Locks implementation with
    REAL mutex semantics — requests for a held lock are QUEUED, so
    concurrently launched mutations genuinely serialize, exactly like two
    tabs contending for the same lock in a real browser. jsdom provides no
    navigator.locks, and the lab's write path now FAILS CLOSED without one —
    lab tests install this in beforeEach. Returns the request log so tests
    can assert the lock was actually taken. */
export function installFakeLocks(): { log: string[] } {
  const log: string[] = [];
  const held = new Set<string>();
  const queues = new Map<string, (() => void)[]>();
  const drain = (name: string) => {
    const q = queues.get(name);
    if (q && q.length > 0) {
      const next = q.shift()!;
      next();
    } else {
      held.delete(name);
    }
  };
  (navigator as unknown as { locks: unknown }).locks = {
    request: (name: string, cb: () => Promise<unknown>) =>
      new Promise((resolve, reject) => {
        log.push(`request:${name}`);
        const start = () => {
          held.add(name);
          Promise.resolve()
            .then(cb)
            .then(resolve, reject)
            .finally(() => drain(name));
        };
        if (held.has(name)) {
          queues.set(name, [...(queues.get(name) ?? []), start]);
        } else {
          start();
        }
      }),
  };
  return { log };
}

export function uninstallFakeLocks(): void {
  delete (navigator as unknown as { locks?: unknown }).locks;
}
