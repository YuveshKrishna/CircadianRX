/**
 * Stops calling an outside service after repeated failures, then tries again after a pause.
 * This is what keeps one outage from being rediscovered on every call.
 */
export function createBreaker({ threshold = 3, cooldownMs = 300000, now = Date.now } = {}) {
  const services = new Map();
  const get = name => services.get(name) ?? { failures: 0, openedAt: null };
  return {
    isOpen(name) {
      const { openedAt } = get(name);
      return openedAt !== null && now() - openedAt < cooldownMs;
    },
    record(name, ok) {
      if (ok) { services.delete(name); return; }
      const failures = get(name).failures + 1;
      services.set(name, { failures, openedAt: failures >= threshold ? now() : null });
    },
    open: () => [...services.keys()].filter(name => now() - (get(name).openedAt ?? -Infinity) < cooldownMs)
  };
}
