import type { ReservationChangeNotifier, TenantEventScope } from './ports.ts';

export type ReservationChangeAuthorization =
  | { kind: 'authorized'; readRevision: () => Promise<string> }
  | { kind: 'unauthorized' | 'forbidden' | 'not_found' };

export type ReservationChangesResult =
  | { kind: 'changed'; revision: string }
  | { kind: 'timeout' }
  | { kind: 'capacity' }
  | { kind: 'aborted' }
  | { kind: 'shutdown' }
  | { kind: 'unavailable' }
  | { kind: 'unauthorized' | 'forbidden' | 'not_found' };

export async function waitForReservationChanges(input: {
  scope: TenantEventScope;
  sessionId: string;
  sinceRevision: string;
  waitMs: number;
  signal: AbortSignal;
  notifier: ReservationChangeNotifier;
  reauthorize: (
    phase: 'start' | 'wake' | 'final',
  ) => Promise<ReservationChangeAuthorization>;
  now: () => number;
}): Promise<ReservationChangesResult> {
  const deadline = input.now() + input.waitMs;
  const finish = async (): Promise<ReservationChangesResult> => {
    const authorization = await input.reauthorize('final');
    if (authorization.kind !== 'authorized') return authorization;
    const revision = await authorization.readRevision();
    return revision === input.sinceRevision
      ? { kind: 'timeout' }
      : { kind: 'changed', revision };
  };
  const initial = await input.reauthorize('start');
  if (initial.kind !== 'authorized') return initial;
  const observedRevision = await initial.readRevision();
  if (observedRevision !== input.sinceRevision) return finish();
  if (input.waitMs === 0) return finish();

  const subscription = input.notifier.subscribe(
    input.scope,
    input.sessionId,
    initial.readRevision,
    observedRevision,
  );
  if (subscription === null) return { kind: 'capacity' };
  try {
    const afterSubscribe = await input.reauthorize('start');
    if (afterSubscribe.kind !== 'authorized') return afterSubscribe;
    if ((await afterSubscribe.readRevision()) !== input.sinceRevision) {
      return finish();
    }

    while (input.now() < deadline) {
      const wake = await subscription.wait(
        Math.max(0, deadline - input.now()),
        input.signal,
      );
      if (wake.kind === 'aborted') return { kind: 'aborted' };
      if (wake.kind === 'shutdown') return { kind: 'shutdown' };
      if (wake.kind === 'unavailable') return { kind: 'unavailable' };
      if (wake.kind === 'timeout') return finish();

      const authorization = await input.reauthorize('wake');
      if (authorization.kind !== 'authorized') return authorization;
      const revision =
        wake.kind === 'tick'
          ? wake.revision
          : await authorization.readRevision();
      if (revision !== input.sinceRevision) return finish();
      if (input.now() >= deadline) return finish();
    }
    return finish();
  } finally {
    subscription.release();
  }
}
