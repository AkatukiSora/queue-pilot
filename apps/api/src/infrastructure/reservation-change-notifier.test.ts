import { afterEach, expect, it, vi } from 'vitest';
import { createReservationChangeNotifier } from './reservation-change-notifier.ts';

const scope = (eventId: string) => ({
  tenantId: '00000000-0000-4000-8000-000000000001' as never,
  eventId: eventId as never,
});

function subscribe(
  notifier: ReturnType<typeof createReservationChangeNotifier>,
  eventId: string,
  sessionId: string = crypto.randomUUID(),
) {
  return notifier.subscribe(scope(eventId), sessionId, async () => '7', '7');
}

afterEach(() => {
  vi.useRealTimers();
});

it('coalesces each event tick and removes its timer and entry after release', async () => {
  vi.useFakeTimers();
  const notifier = createReservationChangeNotifier();
  let reads = 0;
  const readRevision = async () => {
    reads += 1;
    return '7';
  };
  const first = notifier.subscribe(
    scope('event-a'),
    'session-a',
    readRevision,
    '7',
  );
  const second = notifier.subscribe(
    scope('event-a'),
    'session-b',
    readRevision,
    '7',
  );
  if (first === null || second === null)
    throw new Error('Capacity unavailable.');

  const firstWake = first.wait(5_000, new AbortController().signal);
  const secondWake = second.wait(5_000, new AbortController().signal);
  await vi.advanceTimersByTimeAsync(1_000);

  await expect(firstWake).resolves.toEqual({ kind: 'tick', revision: '7' });
  await expect(secondWake).resolves.toEqual({ kind: 'tick', revision: '7' });
  expect(reads).toBe(1);
  expect(notifier.stats()).toEqual({
    activeWaiters: 2,
    eventScopes: 1,
    timers: 1,
  });

  first.release();
  second.release();
  expect(notifier.stats()).toEqual({
    activeWaiters: 0,
    eventScopes: 0,
    timers: 0,
  });
  expect(vi.getTimerCount()).toBe(0);
  notifier.close();
});

it('wakes immediately on the first changed notification after the initial read', async () => {
  vi.useFakeTimers();
  const notifier = createReservationChangeNotifier();
  let revision = '7';
  const readRevision = async () => revision;
  const observedRevision = await readRevision();
  expect(observedRevision).toBe('7');
  const subscription = notifier.subscribe(
    scope('event-cold-hint'),
    'session-cold-hint',
    readRevision,
    observedRevision,
  );
  if (subscription === null) throw new Error('Capacity unavailable.');

  const pending = subscription.wait(500, new AbortController().signal);
  let firstWake: { kind: string; revision?: string } | undefined;
  void pending.then((wake) => {
    firstWake = wake;
  });
  notifier.notify(scope('event-cold-hint'));
  await vi.advanceTimersByTimeAsync(0);
  expect(firstWake).toBeUndefined();

  revision = '8';
  notifier.notify(scope('event-cold-hint'));
  await vi.advanceTimersByTimeAsync(0);
  await expect(pending).resolves.toEqual({ kind: 'tick', revision: '8' });

  subscription.release();
  notifier.close();
  expect(notifier.stats()).toEqual({
    activeWaiters: 0,
    eventScopes: 0,
    timers: 0,
  });
  expect(vi.getTimerCount()).toBe(0);
});

it('suppresses unchanged notifications while every tick wakes subscribers', async () => {
  vi.useFakeTimers();
  const notifier = createReservationChangeNotifier();
  let revision = '7';
  const subscription = notifier.subscribe(
    scope('event-gate'),
    'session-gate',
    async () => revision,
    '7',
  );
  if (subscription === null) throw new Error('Capacity unavailable.');

  const initial = subscription.wait(5_000, new AbortController().signal);
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(initial).resolves.toEqual({ kind: 'tick', revision: '7' });

  let unchangedWake: { kind: string } | undefined;
  const unchanged = subscription
    .wait(5_000, new AbortController().signal)
    .then((wake) => {
      unchangedWake = wake;
      return wake;
    });
  notifier.notify(scope('event-gate'));
  await vi.advanceTimersByTimeAsync(0);
  expect(unchangedWake).toBeUndefined();

  revision = '8';
  notifier.notify(scope('event-gate'));
  await vi.advanceTimersByTimeAsync(0);
  await expect(unchanged).resolves.toEqual({ kind: 'tick', revision: '8' });

  const nextTick = subscription.wait(5_000, new AbortController().signal);
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(nextTick).resolves.toEqual({ kind: 'tick', revision: '8' });

  subscription.release();
  notifier.close();
  expect(notifier.stats()).toEqual({
    activeWaiters: 0,
    eventScopes: 0,
    timers: 0,
  });
  expect(vi.getTimerCount()).toBe(0);
});

it('enforces process, event, and session capacity and releases every slot', () => {
  const notifier = createReservationChangeNotifier();
  const sessions = Array.from({ length: 16 }, (_, index) => `session-${index}`);
  const admitted = sessions.map((sessionId) =>
    subscribe(notifier, 'event-0', sessionId),
  );
  expect(admitted.every((item) => item !== null)).toBe(true);
  expect(subscribe(notifier, 'event-1', 'session-16')).toBeNull();
  expect(subscribe(notifier, 'event-0', 'session-0')).toBeNull();

  for (const item of admitted) item?.release();
  expect(notifier.stats()).toEqual({
    activeWaiters: 0,
    eventScopes: 0,
    timers: 0,
  });

  const perSession = Array.from({ length: 5 }, (_, index) =>
    subscribe(notifier, `other-event-${index}`, 'same-session'),
  );
  expect(perSession.slice(0, 4).every((item) => item !== null)).toBe(true);
  expect(perSession[4]).toBeNull();
  for (const item of perSession) item?.release();
  expect(notifier.stats()).toEqual({
    activeWaiters: 0,
    eventScopes: 0,
    timers: 0,
  });
  notifier.close();
});

it('wakes subscribers on changed commit hints, abort, and shutdown without retaining resources', async () => {
  vi.useFakeTimers();
  const notifier = createReservationChangeNotifier();
  let revision = '7';
  const one = notifier.subscribe(
    scope('event-one'),
    'session-one',
    async () => revision,
    '7',
  );
  if (one === null) throw new Error('Capacity unavailable.');
  const initial = one.wait(5_000, new AbortController().signal);
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(initial).resolves.toEqual({ kind: 'tick', revision: '7' });

  const hinted = one.wait(5_000, new AbortController().signal);
  revision = '8';
  notifier.notify(scope('event-one'));
  await vi.advanceTimersByTimeAsync(0);
  await expect(hinted).resolves.toEqual({ kind: 'tick', revision: '8' });

  const controller = new AbortController();
  const aborted = one.wait(5_000, controller.signal);
  controller.abort();
  await expect(aborted).resolves.toEqual({ kind: 'aborted' });
  const timedOut = one.wait(50, new AbortController().signal);
  await vi.advanceTimersByTimeAsync(50);
  await expect(timedOut).resolves.toEqual({ kind: 'timeout' });
  const stopped = one.wait(5_000, new AbortController().signal);
  notifier.close();
  await expect(stopped).resolves.toEqual({ kind: 'shutdown' });
  one.release();
  expect(notifier.stats()).toEqual({
    activeWaiters: 0,
    eventScopes: 0,
    timers: 0,
  });
});

it('preserves the first subscriber baseline when a later subscriber joins', async () => {
  vi.useFakeTimers();
  const notifier = createReservationChangeNotifier();
  let revision = '7';
  const readRevision = async () => revision;
  const first = notifier.subscribe(
    scope('event-late-subscriber'),
    'session-first',
    readRevision,
    '7',
  );
  if (first === null) throw new Error('Capacity unavailable.');

  revision = '8';
  const later = notifier.subscribe(
    scope('event-late-subscriber'),
    'session-later',
    readRevision,
    '8',
  );
  if (later === null) throw new Error('Capacity unavailable.');
  const firstWake = first.wait(500, new AbortController().signal);
  const laterWake = later.wait(500, new AbortController().signal);
  notifier.notify(scope('event-late-subscriber'));
  await vi.advanceTimersByTimeAsync(0);

  await expect(firstWake).resolves.toEqual({ kind: 'tick', revision: '8' });
  await expect(laterWake).resolves.toEqual({ kind: 'tick', revision: '8' });
  first.release();
  later.release();
  notifier.close();
  expect(notifier.stats()).toEqual({
    activeWaiters: 0,
    eventScopes: 0,
    timers: 0,
  });
  expect(vi.getTimerCount()).toBe(0);
});
