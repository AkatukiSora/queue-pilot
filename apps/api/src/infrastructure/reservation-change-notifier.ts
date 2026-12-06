import type {
  ReservationChangeNotifier,
  ReservationChangeSubscription,
  ReservationChangeWake,
  TenantEventScope,
} from '../application/ports.ts';

const TICK_MS = 1_000;
const MAX_WAITERS = 16;
const MAX_EVENT_WAITERS = 16;
const MAX_SESSION_WAITERS = 4;

type Waiter = {
  sessionId: string;
  readTickRevision: () => Promise<string>;
  wake?: (reason: ReservationChangeWake) => void;
  pending?: ReservationChangeWake;
  released: boolean;
};

type EventWaiters = {
  waiters: Set<Waiter>;
  timer: ReturnType<typeof setInterval>;
  tickInFlight: boolean;
  lastRevision?: string;
  dirty: boolean;
};

export function createReservationChangeNotifier(): ReservationChangeNotifier & {
  stats(): { activeWaiters: number; eventScopes: number; timers: number };
} {
  const events = new Map<string, EventWaiters>();
  const sessionCounts = new Map<string, number>();
  let activeWaiters = 0;
  let closed = false;
  const keyFor = ({ tenantId, eventId }: TenantEventScope) =>
    `${tenantId}\u0000${eventId}`;
  const wake = (entry: EventWaiters, reason: ReservationChangeWake) => {
    for (const waiter of entry.waiters) {
      if (waiter.wake === undefined) waiter.pending = reason;
      else waiter.wake(reason);
    }
  };
  const check = (key: string, entry: EventWaiters, onlyIfChanged: boolean) => {
    if (closed || entry.waiters.size === 0) return;
    if (entry.tickInFlight) {
      if (onlyIfChanged) entry.dirty = true;
      return;
    }
    const reader = entry.waiters.values().next().value;
    if (reader === undefined) return;
    entry.tickInFlight = true;
    void reader
      .readTickRevision()
      .then(
        (revision) => {
          if (events.get(key) !== entry) return;
          const changed =
            entry.lastRevision !== undefined && entry.lastRevision !== revision;
          entry.lastRevision = revision;
          if (!onlyIfChanged || changed)
            wake(entry, { kind: 'tick', revision });
        },
        () => {
          if (events.get(key) === entry) wake(entry, { kind: 'unavailable' });
        },
      )
      .finally(() => {
        entry.tickInFlight = false;
        if (entry.dirty) {
          entry.dirty = false;
          check(key, entry, true);
        }
      });
  };
  const remove = (key: string, entry: EventWaiters, waiter: Waiter) => {
    if (waiter.released) return;
    waiter.released = true;
    entry.waiters.delete(waiter);
    activeWaiters -= 1;
    const sessionCount = sessionCounts.get(waiter.sessionId) ?? 0;
    if (sessionCount <= 1) sessionCounts.delete(waiter.sessionId);
    else sessionCounts.set(waiter.sessionId, sessionCount - 1);
    if (entry.waiters.size === 0) {
      clearInterval(entry.timer);
      if (events.get(key) === entry) events.delete(key);
    }
  };

  return {
    subscribe(scope, sessionId, readTickRevision, observedRevision) {
      if (closed || activeWaiters >= MAX_WAITERS) return null;
      const key = keyFor(scope);
      let entry = events.get(key);
      if (entry !== undefined && entry.waiters.size >= MAX_EVENT_WAITERS) {
        return null;
      }
      if ((sessionCounts.get(sessionId) ?? 0) >= MAX_SESSION_WAITERS) {
        return null;
      }
      if (entry === undefined) {
        entry = {
          waiters: new Set(),
          timer: setInterval(() => {}, TICK_MS),
          tickInFlight: false,
          lastRevision: observedRevision,
          dirty: false,
        };
        clearInterval(entry.timer);
        events.set(key, entry);
        const currentEntry = entry;
        currentEntry.timer = setInterval(() => {
          check(key, currentEntry, false);
        }, TICK_MS);
      }

      const waiter: Waiter = {
        sessionId,
        readTickRevision,
        released: false,
      };
      entry.waiters.add(waiter);
      activeWaiters += 1;
      sessionCounts.set(sessionId, (sessionCounts.get(sessionId) ?? 0) + 1);
      const subscription: ReservationChangeSubscription = {
        wait(timeoutMs, signal) {
          if (waiter.released || closed) {
            return Promise.resolve({ kind: 'shutdown' });
          }
          if (signal.aborted) return Promise.resolve({ kind: 'aborted' });
          if (waiter.pending !== undefined) {
            const pending = waiter.pending;
            waiter.pending = undefined;
            return Promise.resolve(pending);
          }
          return new Promise((resolve) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const finish = (reason: ReservationChangeWake) => {
              if (waiter.wake !== finish) return;
              waiter.wake = undefined;
              if (timer !== undefined) clearTimeout(timer);
              signal.removeEventListener('abort', abort);
              resolve(reason);
            };
            const abort = () => finish({ kind: 'aborted' });
            waiter.wake = finish;
            timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs);
            signal.addEventListener('abort', abort, { once: true });
            if (closed) finish({ kind: 'shutdown' });
            else if (waiter.pending !== undefined) {
              const pending = waiter.pending;
              waiter.pending = undefined;
              finish(pending);
            }
          });
        },
        release: () => remove(key, entry, waiter),
      };
      return subscription;
    },
    notify(scope) {
      const key = keyFor(scope);
      const entry = events.get(key);
      if (entry !== undefined) check(key, entry, true);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const entry of events.values()) {
        clearInterval(entry.timer);
        wake(entry, { kind: 'shutdown' });
      }
    },
    stats() {
      return {
        activeWaiters,
        eventScopes: events.size,
        timers: closed ? 0 : events.size,
      };
    },
  };
}
