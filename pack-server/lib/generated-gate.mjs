import { HttpError } from './util.mjs';

// Захват синхронный: между проверкой и регистрацией заявки нет await.
export function generatedGate() {
  let exclusive = false;
  const leases = new Set();
  return {
    enter(label) {
      if (exclusive) throw new HttpError(503, 'Generated storage: окно обслуживания');
      const lease = { label };
      leases.add(lease);
      return () => leases.delete(lease);
    },
    async exclusive(fn) {
      if (exclusive || leases.size)
        throw new HttpError(409, 'Generated storage занят', { leases: [...leases].map((l) => l.label) });
      exclusive = true;
      try {
        return await fn();
      } finally {
        exclusive = false;
      }
    },
    state: () => ({ exclusive, leases: [...leases].map((l) => l.label) }),
  };
}
