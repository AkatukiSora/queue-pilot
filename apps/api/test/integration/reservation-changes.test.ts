import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type {
  ReservationChangeNotifier,
  TenantEventScope,
} from '../../src/application/ports.ts';
import type { PublicToken } from '../../src/domain/ticket.ts';
import { createDrizzleAgentCredentialAdministration } from '../../src/infrastructure/auth/agent-credential-repository.ts';
import { createDrizzleAuthorizationRepository } from '../../src/infrastructure/auth/authorization-repository.ts';
import { createDrizzleReservationRevisionReader } from '../../src/infrastructure/persistence/drizzle/reservation-revision-reader.ts';
import { createReservationChangeNotifier } from '../../src/infrastructure/reservation-change-notifier.ts';
import { createUnitOfWork } from '../../src/infrastructure/persistence/drizzle/tx.ts';
import { createRequestContextStorage } from '../../src/infrastructure/request-context.ts';
import { createHttpApp } from '../../src/presentation/http/routes.ts';
import { baseURL, withManagementHarness } from './helpers/management-harness.ts';

const scopeOf = (tenantId: string, eventId: string): TenantEventScope =>
  ({ tenantId, eventId }) as TenantEventScope;

it(
  'long-polls real Better Auth scopes and releases wait resources',
  async () => {
    await withManagementHarness(async (harness) => {
      const user = await harness.addUser('watch-admin', '91234901');
      const tenantId = await harness.seedTenant({ slug: 'watch', admins: [user] });
      const event = await harness.createEvent(user, 'watch', 'fair');
      const otherEvent = await harness.createEvent(user, 'watch', 'other');
      const scope = scopeOf(tenantId, event.id);
      const currentRevision = async (eventId = event.id, tenant = tenantId) => {
        const result = await harness.owner.query<{ revision: string }>(
          'SELECT revision::text FROM event_reservation_revisions WHERE tenant_id = $1 AND event_id = $2',
          [tenant, eventId],
        );
        return result.rows[0]?.revision ?? '0';
      };
      const makeApp = (
        notifier: ReservationChangeNotifier & {
          stats?: () => { activeWaiters: number; eventScopes: number; timers: number };
        },
        options: {
          onRevisionRead?: (count: number) => Promise<void>;
          onScopeResolve?: (count: number) => Promise<void>;
          denyRole?: boolean;
          failRevisionRead?: boolean;
        } = {},
      ) => {
        const requestContext = createRequestContextStorage();
        const baseAuthorization = createDrizzleAuthorizationRepository(
          harness.runtime,
        );
        const roles: string[] = [];
        let scopeReads = 0;
        const authorization = {
          ...baseAuthorization,
          resolveMemberScope: async (
            ...args: Parameters<typeof baseAuthorization.resolveMemberScope>
          ) => {
            scopeReads += 1;
            await options.onScopeResolve?.(scopeReads);
            const result = await baseAuthorization.resolveMemberScope(...args);
            if (result === null) return null;
            roles.push(String(result.role));
            return options.denyRole
              ? { ...result, role: 'viewer' as never }
              : result;
          },
        };
        const baseReader = createDrizzleReservationRevisionReader(
          harness.runtime,
          requestContext,
        );
        let reads = 0;
        const reservationRevisionReader = {
          read: async (...args: Parameters<typeof baseReader.read>) => {
            reads += 1;
            await options.onRevisionRead?.(reads);
            if (options.failRevisionRead) throw new Error('fixture revision failure');
            return baseReader.read(...args);
          },
        };
        const unitOfWork = createUnitOfWork(
          harness.runtime,
          requestContext,
          (committedScope) => notifier.notify(committedScope),
        );
        return {
          app: createHttpApp({
            unitOfWork,
            clock: { now: () => new Date('2027-03-06T09:00:00.000Z') },
            tokens: {
              ticketId: randomUUID,
              printJobId: randomUUID,
              publicToken: () => randomBytes(16).toString('base64url') as PublicToken,
              leaseToken: randomUUID,
            },
            authMode: 'oidc/shared',
            requestContext,
            publicBaseURL: baseURL,
            authentication: harness.authentication,
            authorization,
            reservationRevisionReader,
            reservationChangeNotifier: notifier,
            agentCredentials: createDrizzleAgentCredentialAdministration(
              harness.runtime,
              requestContext,
            ),
            checkReadiness: async () => true,
          }),
          roles,
          scopeReads: () => scopeReads,
        };
      };
      const notifierA = createReservationChangeNotifier();
      const { app, roles } = makeApp(notifierA);
      const watch = (
        targetApp: ReturnType<typeof createHttpApp>,
        targetUser: { cookie: string } | null,
        tenantSlug = 'watch',
        eventSlug = 'fair',
        sinceRevision = '0',
        waitMs = 0,
        signal?: AbortSignal,
      ) => {
        const url = new URL(
          `/api/v3/t/${tenantSlug}/e/${eventSlug}/reservation-changes`,
          baseURL,
        );
        url.searchParams.set('sinceRevision', sinceRevision);
        url.searchParams.set('waitMs', String(waitMs));
        return targetApp.request(url, {
          headers: targetUser === null ? {} : { Cookie: targetUser.cookie },
          ...(signal === undefined ? {} : { signal }),
        });
      };
      const waitForWaiters = async (
        target: ReturnType<typeof createReservationChangeNotifier>,
        count: number,
      ) => {
        const deadline = performance.now() + 1_000;
        while (performance.now() < deadline) {
          if (target.stats().activeWaiters === count) return;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        throw new Error(`Expected ${count} active long-poll waiter(s).`);
      };
      const waitForScopeReads = async (
        targetApp: ReturnType<typeof makeApp>,
        count: number,
      ) => {
        const deadline = performance.now() + 1_400;
        while (performance.now() < deadline) {
          if (targetApp.scopeReads() >= count) return;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        throw new Error(`Expected ${count} authorization scope read(s).`);
      };
      const expectNoStore = (response: Response) => {
        expect(response.headers.get('Cache-Control')).toBe('no-store');
      };
      const readBody = (response: Response) => response.text();

      {
        const initialRevision = await currentRevision();
        for (const query of [
          '',
          '?sinceRevision=00&waitMs=0',
          '?sinceRevision=9223372036854775808&waitMs=0',
          `?sinceRevision=${initialRevision}&waitMs=25001`,
          `?sinceRevision=${initialRevision}&waitMs=1.5`,
        ]) {
          const response = await app.request(
            `/api/v3/t/watch/e/fair/reservation-changes${query}`,
            { headers: { Cookie: user.cookie } },
          );
          expect(response.status).toBe(400);
          expectNoStore(response);
        }

        const unauthenticated = await watch(app, null, 'watch', 'fair', '0', 0);
        expect(unauthenticated.status).toBe(401);
        expectNoStore(unauthenticated);

        const future = await watch(app, user, 'watch', 'fair', '9223372036854775807', 0);
        expect(future.status).toBe(200);
        expect(await future.json()).toEqual({ revision: initialRevision });
        expectNoStore(future);

        const immediateTimeout = await watch(
          app,
          user,
          'watch',
          'fair',
          initialRevision,
          0,
        );
        expect(immediateTimeout.status).toBe(204);
        expect(await readBody(immediateTimeout)).toBe('');
        expectNoStore(immediateTimeout);

        const missingEvent = await watch(
          app,
          user,
          'watch',
          'missing',
          initialRevision,
          0,
        );
        expect(missingEvent.status).toBe(404);
        expectNoStore(missingEvent);

        const forbiddenApp = makeApp(createReservationChangeNotifier(), {
          denyRole: true,
        }).app;
        const forbidden = await watch(
          forbiddenApp,
          user,
          'watch',
          'fair',
          initialRevision,
          0,
        );
        expect(forbidden.status).toBe(403);
        expectNoStore(forbidden);

        const failedReadApp = makeApp(createReservationChangeNotifier(), {
          failRevisionRead: true,
        }).app;
        const failedRead = await watch(
          failedReadApp,
          user,
          'watch',
          'fair',
          initialRevision,
          0,
        );
        expect(failedRead.status).toBe(500);
        expectNoStore(failedRead);

        const unavailableNotifier: ReservationChangeNotifier = {
          subscribe: () => ({
            wait: async () => ({ kind: 'unavailable' }),
            release: () => {},
          }),
          notify: () => {},
          close: () => {},
        };
        const unavailableApp = makeApp(unavailableNotifier).app;
        const unavailable = await watch(
          unavailableApp,
          user,
          'watch',
          'fair',
          initialRevision,
          1_000,
        );
        expect(unavailable.status).toBe(503);
        expectNoStore(unavailable);

        const session = await harness.authentication.resolveSession(
          new Headers({ Cookie: user.cookie }),
        );
        if (session === null) throw new Error('Fixture session did not resolve.');
        const reservations = Array.from({ length: 4 }, () =>
          notifierA.subscribe(scope, session.sessionId, async () => initialRevision),
        );
        expect(reservations.every((reservation) => reservation !== null)).toBe(true);
        const capacity = await watch(
          app,
          user,
          'watch',
          'fair',
          initialRevision,
          1_000,
        );
        expect(capacity.status).toBe(429);
        expect(capacity.headers.get('Retry-After')).toBe('3');
        expect(await capacity.json()).toMatchObject({
          error: { code: 'long_poll_capacity' },
        });
        expectNoStore(capacity);
        for (const reservation of reservations) reservation?.release();
        expect(notifierA.stats().activeWaiters).toBe(0);

        const timeoutStarted = performance.now();
        const fullTimeout = await watch(
          app,
          user,
          'watch',
          'fair',
          initialRevision,
          25_000,
        );
        expect(performance.now() - timeoutStarted).toBeGreaterThanOrEqual(24_500);
        expect(fullTimeout.status).toBe(204);
        expect(await readBody(fullTimeout)).toBe('');
        expectNoStore(fullTimeout);
        expect(notifierA.stats()).toEqual({ activeWaiters: 0, eventScopes: 0, timers: 0 });

        const spuriousStarted = performance.now();
        const spurious = watch(
          app,
          user,
          'watch',
          'fair',
          initialRevision,
          1_500,
        );
        await waitForWaiters(notifierA, 1);
        const poolIdleDeadline = performance.now() + 500;
        while (
          harness.runtimePool.totalCount !== harness.runtimePool.idleCount &&
          performance.now() < poolIdleDeadline
        ) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        expect(
          harness.runtimePool.totalCount - harness.runtimePool.idleCount,
        ).toBe(0);
        // Re-authorization sections are short; a sleeping waiter must never
        // keep a transaction open across the wait.
        const longTransactions = async () =>
          (
            await harness.owner.query<{ detail: string }>(
              `SELECT state || ': ' || left(query, 80) AS detail FROM pg_stat_activity
               WHERE usename LIKE 'management_runtime_%'
                 AND xact_start < now() - interval '300 milliseconds'`,
            )
          ).rows.map(({ detail }) => detail);
        for (let sample = 0; sample < 14; sample += 1) {
          expect(await longTransactions()).toEqual([]);
          expect(
            harness.runtimePool.totalCount - harness.runtimePool.idleCount,
          ).toBe(0);
          expect(harness.runtimePool.waitingCount).toBe(0);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        notifierA.notify(scope);
        const spuriousResponse = await spurious;
        expect(performance.now() - spuriousStarted).toBeGreaterThanOrEqual(1_400);
        expect(spuriousResponse.status).toBe(204);
        expectNoStore(spuriousResponse);

        const abortController = new AbortController();
        const abortWait = watch(
          app,
          user,
          'watch',
          'fair',
          initialRevision,
          25_000,
          abortController.signal,
        );
        await waitForWaiters(notifierA, 1);
        abortController.abort();
        const aborted = await abortWait;
        expect(aborted.status).toBe(204);
        expectNoStore(aborted);
        expect(notifierA.stats()).toEqual({ activeWaiters: 0, eventScopes: 0, timers: 0 });

        const csrf = await app.request('/api/v3/csrf', {
          headers: { Cookie: user.cookie },
        });
        const csrfBody = (await csrf.json()) as { token: string };
        const csrfCookie = csrf.headers.get('Set-Cookie')?.split(';', 1)[0];
        if (csrfCookie === undefined) throw new Error('CSRF cookie missing.');
        const createTicket = async () => {
          const listing = await app.request('/api/v3/t/watch/e/fair/reservations', {
            headers: { Cookie: user.cookie },
          });
          const { slots } = (await listing.json()) as {
            slots: Array<{ startsAt: string; equipment: string; ticket: unknown }>;
          };
          const slot = slots.find(({ ticket }) => ticket === null);
          if (slot === undefined) throw new Error('No free fixture slot.');
          return app.request('/api/v3/t/watch/e/fair/tickets', {
            method: 'POST',
            headers: {
              Cookie: `${user.cookie}; ${csrfCookie}`,
              Origin: new URL(baseURL).origin,
              'Content-Type': 'application/json',
              'X-CSRF-Token': csrfBody.token,
              'Idempotency-Key': randomUUID(),
            },
            body: JSON.stringify({
              slotStartsAt: slot.startsAt,
              equipment: slot.equipment,
            }),
          });
        };

        const beforeCommit = await currentRevision();
        const localWait = watch(app, user, 'watch', 'fair', beforeCommit, 25_000);
        await waitForWaiters(notifierA, 1);
        const localChangeStarted = performance.now();
        const issue = await createTicket();
        expect(issue.status, await issue.clone().text()).toBe(201);
        const localChange = await localWait;
        expect(localChange.status).toBe(200);
        expect(performance.now() - localChangeStarted).toBeLessThan(500);
        expect((await localChange.json()).revision).toBe(await currentRevision());

        const afterTicketRevision = await currentRevision();
        const noOpWait = watch(app, user, 'watch', 'fair', afterTicketRevision, 250);
        await waitForWaiters(notifierA, 1);
        const harmlessRead = await app.request(
          '/api/v3/t/watch/e/fair/reservations',
          { headers: { Cookie: user.cookie } },
        );
        expect(harmlessRead.status).toBe(200);
        const noOpResponse = await noOpWait;
        expect(noOpResponse.status).toBe(204);
        expect(notifierA.stats()).toEqual({ activeWaiters: 0, eventScopes: 0, timers: 0 });

        const notifierB = createReservationChangeNotifier();
        const appB = makeApp(notifierB).app;
        const crossPodWait = watch(
          appB,
          user,
          'watch',
          'fair',
          afterTicketRevision,
          25_000,
        );
        await waitForWaiters(notifierB, 1);
        const crossPodChangeStarted = performance.now();
        await harness.insertTicket(tenantId, event.id, 'waiting');
        const crossPodChange = await crossPodWait;
        expect(crossPodChange.status).toBe(200);
        expect(performance.now() - crossPodChangeStarted).toBeLessThan(1_500);
        notifierB.close();

        const lostWakeNotifier = createReservationChangeNotifier();
        let injectLostWake = true;
        const lostWakeApp = makeApp(lostWakeNotifier, {
          onRevisionRead: async (count) => {
            if (injectLostWake && count === 2) {
              injectLostWake = false;
              await harness.insertTicket(tenantId, event.id, 'waiting');
            }
          },
        }).app;
        const beforeLostWake = await currentRevision();
        const lostWake = await watch(
          lostWakeApp,
          user,
          'watch',
          'fair',
          beforeLostWake,
          25_000,
        );
        expect(lostWake.status).toBe(200);
        expect((await lostWake.json()).revision).toBe(await currentRevision());
        expect(lostWakeNotifier.stats()).toEqual({ activeWaiters: 0, eventScopes: 0, timers: 0 });
        lostWakeNotifier.close();

        let fixtureCount = 0;
        const createFixture = async (suffix: string) => {
          fixtureCount += 1;
          const fixtureUser = await harness.addUser(
            `watch-${suffix}`,
            String(91_235_000 + fixtureCount),
          );
          const fixtureTenantSlug = `watch-${suffix}`;
          const fixtureTenantId = await harness.seedTenant({
            slug: fixtureTenantSlug,
            admins: [fixtureUser],
          });
          const fixtureEvent = await harness.createEvent(
            fixtureUser,
            fixtureTenantSlug,
            'fair',
          );
          return { fixtureUser, fixtureTenantSlug, fixtureTenantId, fixtureEvent };
        };
        const assertRevocation = async (
          suffix: string,
          status: number | number[],
          revoke: (fixture: Awaited<ReturnType<typeof createFixture>>) => Promise<void>,
        ) => {
          const fixture = await createFixture(suffix);
          const revision = await currentRevision(fixture.fixtureEvent.id, fixture.fixtureTenantId);
          const started = performance.now();
          const pending = watch(
            app,
            fixture.fixtureUser,
            fixture.fixtureTenantSlug,
            'fair',
            revision,
            25_000,
          );
          await waitForWaiters(notifierA, 1);
          await revoke(fixture);
          const response = await pending;
          expect([status].flat()).toContain(response.status);
          expect(performance.now() - started).toBeLessThan(1_500);
          expectNoStore(response);
          expect(await readBody(response)).not.toContain('revision');
          expect(notifierA.stats()).toEqual({ activeWaiters: 0, eventScopes: 0, timers: 0 });
        };

        await assertRevocation('session', 401, async ({ fixtureUser }) => {
          await harness.owner.query('DELETE FROM "session" WHERE token = $1', [
            fixtureUser.sessionToken,
          ]);
        });
        await assertRevocation('member', 404, async ({ fixtureUser, fixtureTenantId }) => {
          await harness.owner.query(
            'DELETE FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2',
            [fixtureTenantId, fixtureUser.appUserId],
          );
        });
        await assertRevocation('event', 404, async ({ fixtureTenantId, fixtureEvent }) => {
          await harness.owner.query(
            'UPDATE events SET disabled_at = now() WHERE tenant_id = $1 AND id = $2',
            [fixtureTenantId, fixtureEvent.id],
          );
        });
        await assertRevocation('tenant', 404, async ({ fixtureTenantId }) => {
          await harness.owner.query(
            'UPDATE tenants SET disabled_at = now() WHERE id = $1',
            [fixtureTenantId],
          );
        });
        await assertRevocation('user', [401, 404], async ({ fixtureUser }) => {
          await harness.owner.query(
            'UPDATE app_users SET disabled_at = now() WHERE id = $1',
            [fixtureUser.appUserId],
          );
        });
        await assertRevocation('session-repeat', 401, async ({ fixtureUser }) => {
          await harness.owner.query('DELETE FROM "session" WHERE token = $1', [
            fixtureUser.sessionToken,
          ]);
        });
        await assertRevocation('member-repeat', 404, async ({ fixtureUser, fixtureTenantId }) => {
          await harness.owner.query(
            'DELETE FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2',
            [fixtureTenantId, fixtureUser.appUserId],
          );
        });
        await assertRevocation('event-repeat', 404, async ({ fixtureTenantId, fixtureEvent }) => {
          await harness.owner.query(
            'UPDATE events SET disabled_at = now() WHERE tenant_id = $1 AND id = $2',
            [fixtureTenantId, fixtureEvent.id],
          );
        });
        await assertRevocation('tenant-repeat', 404, async ({ fixtureTenantId }) => {
          await harness.owner.query(
            'UPDATE tenants SET disabled_at = now() WHERE id = $1',
            [fixtureTenantId],
          );
        });
        await assertRevocation('user-repeat', [401, 404], async ({ fixtureUser }) => {
          await harness.owner.query(
            'UPDATE app_users SET disabled_at = now() WHERE id = $1',
            [fixtureUser.appUserId],
          );
        });

        const roleFixture = await createFixture('role');
        const roleRevision = await currentRevision(
          roleFixture.fixtureEvent.id,
          roleFixture.fixtureTenantId,
        );
        const roleWait = watch(
          app,
          roleFixture.fixtureUser,
          roleFixture.fixtureTenantSlug,
          'fair',
          roleRevision,
          200,
        );
        await waitForWaiters(notifierA, 1);
        await harness.owner.query(
          "UPDATE tenant_memberships SET role = 'staff' WHERE tenant_id = $1 AND user_id = $2",
          [roleFixture.fixtureTenantId, roleFixture.fixtureUser.appUserId],
        );
        notifierA.notify(scopeOf(roleFixture.fixtureTenantId, roleFixture.fixtureEvent.id));
        const roleResponse = await roleWait;
        expect(roleResponse.status).toBe(204);
        expect(roles).toContain('staff');
        expect(notifierA.stats()).toEqual({ activeWaiters: 0, eventScopes: 0, timers: 0 });

        const pairedUser = await harness.addUser('watch-paired-staff', '91234977');
        await harness.owner.query(
          "INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES ($1, $2, 'staff')",
          [tenantId, pairedUser.appUserId],
        );
        const pairedRevision = await currentRevision();
        const firstSessionWait = watch(app, user, 'watch', 'fair', pairedRevision, 25_000);
        const secondSessionWait = watch(app, pairedUser, 'watch', 'fair', pairedRevision, 25_000);
        await waitForWaiters(notifierA, 2);
        await harness.owner.query('DELETE FROM "session" WHERE token = $1', [user.sessionToken]);
        notifierA.notify(scope);
        const firstSessionResponse = await firstSessionWait;
        expect(firstSessionResponse.status).toBe(401);
        let secondFinished = false;
        void Promise.resolve(secondSessionWait).then(() => {
          secondFinished = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(secondFinished).toBe(false);
        await harness.insertTicket(tenantId, event.id, 'waiting');
        const secondSessionResponse = await secondSessionWait;
        expect(secondSessionResponse.status).toBe(200);
        expect(notifierA.stats()).toEqual({ activeWaiters: 0, eventScopes: 0, timers: 0 });

        const otherScopeWaitStart = performance.now();
        const isolated = watch(app, pairedUser, 'watch', 'fair', await currentRevision(), 200);
        await waitForWaiters(notifierA, 1);
        notifierA.notify(scopeOf(tenantId, otherEvent.id));
        const isolatedResponse = await isolated;
        expect(isolatedResponse.status).toBe(204);
        expect(performance.now() - otherScopeWaitStart).toBeGreaterThanOrEqual(150);
        expect(notifierA.stats()).toEqual({ activeWaiters: 0, eventScopes: 0, timers: 0 });

        const capacityNotifier = createReservationChangeNotifier();
        const capacityApp = makeApp(capacityNotifier).app;
        const heldWaiters = Array.from({ length: 16 }, (_, index) =>
          capacityNotifier.subscribe(
            scopeOf(tenantId, `capacity-event-${Math.floor(index / 4)}`),
            `capacity-session-${index}`,
            async () => afterTicketRevision,
          ),
        );
        expect(heldWaiters.every((waiter) => waiter !== null)).toBe(true);
        const seventeenth = await watch(
          capacityApp,
          pairedUser,
          'watch',
          'fair',
          await currentRevision(),
          1_000,
        );
        expect(seventeenth.status).toBe(429);
        expect(seventeenth.headers.get('Retry-After')).toBe('3');
        expectNoStore(seventeenth);
        for (const waiter of heldWaiters) waiter?.release();
        expect(capacityNotifier.stats()).toEqual({ activeWaiters: 0, eventScopes: 0, timers: 0 });
        capacityNotifier.close();

        let blockScopeReadAt: number | undefined;
        let announceBlockedScopeRead = () => {};
        const blockedScopeRead = new Promise<void>((resolve) => {
          announceBlockedScopeRead = resolve;
        });
        let releaseBlockedScopeRead = () => {};
        const scopeReadGate = new Promise<void>((resolve) => {
          releaseBlockedScopeRead = resolve;
        });
        const singleFlightNotifier = createReservationChangeNotifier();
        const singleFlightApp = makeApp(singleFlightNotifier, {
          onScopeResolve: async (count) => {
            if (count === blockScopeReadAt) {
              announceBlockedScopeRead();
              await scopeReadGate;
            }
          },
        });
        const initialScopeReads = singleFlightApp.scopeReads();
        const firstSharedWait = watch(
          singleFlightApp.app,
          pairedUser,
          'watch',
          'fair',
          await currentRevision(),
          25_000,
        );
        const secondSharedWait = watch(
          singleFlightApp.app,
          pairedUser,
          'watch',
          'fair',
          await currentRevision(),
          25_000,
        );
        await waitForWaiters(singleFlightNotifier, 2);
        await waitForScopeReads(singleFlightApp, initialScopeReads + 6);
        blockScopeReadAt = initialScopeReads + 7;
        await blockedScopeRead;
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(singleFlightApp.scopeReads()).toBe(initialScopeReads + 7);
        releaseBlockedScopeRead();
        await waitForScopeReads(singleFlightApp, initialScopeReads + 8);
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(singleFlightApp.scopeReads()).toBe(initialScopeReads + 8);
        await harness.insertTicket(tenantId, event.id, 'waiting');
        const sharedResponses = await Promise.all([firstSharedWait, secondSharedWait]);
        expect(sharedResponses.map((response) => response.status)).toEqual([200, 200]);
        expect(singleFlightNotifier.stats()).toEqual({ activeWaiters: 0, eventScopes: 0, timers: 0 });
        singleFlightNotifier.close();
      }
    });
  },
  120_000,
);
