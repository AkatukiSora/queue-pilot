import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type {
  Repositories,
  ScopedUnitOfWork,
} from '../../src/application/ports.ts';
import type { Result } from '../../src/domain/result.ts';
import type { PublicToken } from '../../src/domain/ticket.ts';
import { createDrizzleAgentCredentialAdministration } from '../../src/infrastructure/auth/agent-credential-repository.ts';
import { createDrizzleAuthorizationRepository } from '../../src/infrastructure/auth/authorization-repository.ts';
import { createDrizzleReservationRevisionReader } from '../../src/infrastructure/persistence/drizzle/reservation-revision-reader.ts';
import { createReservationChangeNotifier } from '../../src/infrastructure/reservation-change-notifier.ts';
import { createUnitOfWork } from '../../src/infrastructure/persistence/drizzle/tx.ts';
import { createRequestContextStorage } from '../../src/infrastructure/request-context.ts';
import { createHttpApp } from '../../src/presentation/http/routes.ts';
import {
  baseURL,
  withManagementHarness,
} from './helpers/management-harness.ts';

it('returns a revision-fenced snapshot with exact revision and clock metadata', async () => {
  await withManagementHarness(async (harness) => {
    const user = await harness.addUser('snapshot-admin', '91234801');
    const tenantId = await harness.seedTenant({
      slug: 'snapshot',
      admins: [user],
    });
    const event = await harness.createEvent(user, 'snapshot', 'fair');
    const replacementEvent = await harness.createEvent(
      user,
      'snapshot',
      'replacement',
    );
    const requestContext = createRequestContextStorage();
    const baseAuthorization = createDrizzleAuthorizationRepository(
      harness.runtime,
    );
    const beforeScope = new Map<number, () => Promise<void>>();
    const afterScope = new Map<number, () => Promise<void>>();
    const beforeSession = new Map<number, () => Promise<void>>();
    let memberScopeCalls = 0;
    let sessionResolveCalls = 0;
    const runHook = async (
      hooks: Map<number, () => Promise<void>>,
      call: number,
    ) => {
      const hook = hooks.get(call);
      hooks.delete(call);
      await hook?.();
    };
    const authorization = {
      ...baseAuthorization,
      resolveMemberScope: async (
        ...args: Parameters<typeof baseAuthorization.resolveMemberScope>
      ) => {
        const call = ++memberScopeCalls;
        await runHook(beforeScope, call);
        const scope = await baseAuthorization.resolveMemberScope(...args);
        await runHook(afterScope, call);
        return scope;
      },
    };
    const baseUnitOfWork = createUnitOfWork(harness.runtime, requestContext);
    let afterTicketsSelect: (() => Promise<void>) | undefined;
    let afterJobsSelect: (() => Promise<void>) | undefined;
    const scopeTimeZones: string[] = [];
    const unitOfWork: ScopedUnitOfWork = {
      run: <T, E>(
        operation: (repositories: Repositories) => Promise<Result<T, E>>,
      ) =>
        baseUnitOfWork.run<T, E>((repositories) =>
          operation({
            tickets: {
              ...repositories.tickets,
              listTickets: async () => {
                scopeTimeZones.push(
                  requestContext.current()?.event?.timeZone ?? '',
                );
                const tickets = await repositories.tickets.listTickets();
                const hook = afterTicketsSelect;
                afterTicketsSelect = undefined;
                await hook?.();
                return tickets;
              },
            },
            printJobs: {
              ...repositories.printJobs,
              listPrintJobs: async () => {
                const jobs = await repositories.printJobs.listPrintJobs();
                const hook = afterJobsSelect;
                afterJobsSelect = undefined;
                await hook?.();
                return jobs;
              },
            },
          }),
        ),
    };
    const authentication = {
      ...harness.authentication,
      resolveSession: async (headers: Headers) => {
        const call = ++sessionResolveCalls;
        await runHook(beforeSession, call);
        return harness.authentication.resolveSession(headers);
      },
    };
    let revisionReads = 0;
    const baseRevisionReader = createDrizzleReservationRevisionReader(
      harness.runtime,
      requestContext,
    );
    const reservationRevisionReader = {
      read: async (...args: Parameters<typeof baseRevisionReader.read>) => {
        revisionReads += 1;
        return baseRevisionReader.read(...args);
      },
    };
    const clockTime = new Date('2027-03-06T09:00:00.000Z');
    let now = clockTime;
    const app = createHttpApp({
      unitOfWork,
      clock: { now: () => new Date(now) },
      tokens: {
        ticketId: randomUUID,
        printJobId: randomUUID,
        publicToken: () => randomBytes(16).toString('base64url') as PublicToken,
        leaseToken: randomUUID,
      },
      authMode: 'oidc/shared',
      requestContext,
      publicBaseURL: baseURL,
      authentication,
      authorization,
      reservationRevisionReader,
      reservationChangeNotifier: createReservationChangeNotifier(),
      agentCredentials: createDrizzleAgentCredentialAdministration(
        harness.runtime,
        requestContext,
      ),
      checkReadiness: async () => true,
    });
    const readSnapshot = async () => {
      const response = await app.request(
        '/api/v3/t/snapshot/e/fair/reservations',
        { headers: { Cookie: user.cookie } },
      );
      return {
        status: response.status,
        headers: response.headers,
        body: (await response.json()) as {
          revision?: string;
          serverTime?: string;
          refreshAt?: string | null;
          timeZone?: string;
          slots: Array<{
            startsAt: string;
            endsAt: string;
            equipment: string;
            bookable: boolean;
            ticket: { id: string } | null;
          }>;
          legacyTickets: Array<{ id: string }>;
          printNeedsAttention: Array<{
            ticket: { id: string };
            job: { status: string };
          }>;
        },
      };
    };

    const resetInstrumentation = () => {
      memberScopeCalls = 0;
      sessionResolveCalls = 0;
      revisionReads = 0;
      beforeScope.clear();
      afterScope.clear();
      beforeSession.clear();
      afterTicketsSelect = undefined;
      afterJobsSelect = undefined;
      scopeTimeZones.length = 0;
    };
    const currentRevision = async () => {
      const result = await harness.owner.query<{ revision: string }>(
        'SELECT revision::text FROM event_reservation_revisions WHERE tenant_id = $1 AND event_id = $2',
        [tenantId, event.id],
      );
      return result.rows[0]?.revision ?? '0';
    };

    await harness.owner.query(
      'DELETE FROM event_reservation_revisions WHERE tenant_id = $1 AND event_id = $2',
      [tenantId, event.id],
    );
    const missingRevision = await readSnapshot();
    expect(missingRevision.status).toBe(200);
    expect(missingRevision.body.revision).toBe('0');
    expect(missingRevision.body.serverTime).toBe(clockTime.toISOString());
    const firstSlot = missingRevision.body.slots[0];
    expect(firstSlot?.bookable).toBe(true);
    expect(missingRevision.body.refreshAt).toBe(firstSlot?.endsAt);

    await harness.owner.query(
      `INSERT INTO event_reservation_revisions (tenant_id, event_id, revision)
       VALUES ($1, $2, 9007199254740993)
       ON CONFLICT (tenant_id, event_id) DO UPDATE SET revision = EXCLUDED.revision`,
      [tenantId, event.id],
    );
    const exactRevision = await readSnapshot();
    expect(exactRevision.body.revision).toBe('9007199254740993');

    now = new Date(new Date(firstSlot?.endsAt ?? clockTime).getTime() - 1);
    const beforeBoundary = await readSnapshot();
    expect(beforeBoundary.body.slots[0]?.bookable).toBe(true);
    expect(beforeBoundary.body.refreshAt).toBe(firstSlot?.endsAt);

    now = new Date(firstSlot?.endsAt ?? clockTime);
    const atBoundary = await readSnapshot();
    expect(atBoundary.body.slots[0]?.bookable).toBe(false);
    expect(atBoundary.body.refreshAt).toBe(atBoundary.body.slots[2]?.endsAt);

    now = new Date(now.getTime() + 1);
    const afterBoundary = await readSnapshot();
    expect(afterBoundary.body.slots[0]?.bookable).toBe(false);
    expect(afterBoundary.body.refreshAt).toBe(
      afterBoundary.body.slots[2]?.endsAt,
    );

    now = clockTime;
    const csrf = await app.request('/api/v3/csrf', {
      headers: { Cookie: user.cookie },
    });
    expect(csrf.status).toBe(200);
    const csrfBody = (await csrf.json()) as { token: string };
    const csrfCookie = csrf.headers.get('Set-Cookie')?.split(';', 1)[0];
    if (csrfCookie === undefined)
      throw new Error('CSRF cookie was not issued.');
    const issueSlot = async (slot: { startsAt: string; equipment: string }) => {
      const response = await app.request('/api/v3/t/snapshot/e/fair/tickets', {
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
      expect(response.status, await response.text()).toBe(201);
    };
    const firstTwoEquipmentSlots = missingRevision.body.slots.filter(
      (slot) => slot.startsAt === firstSlot?.startsAt,
    );
    expect(firstTwoEquipmentSlots).toHaveLength(2);
    const firstEquipmentSlot = firstTwoEquipmentSlots[0];
    const secondEquipmentSlot = firstTwoEquipmentSlots[1];
    if (firstEquipmentSlot === undefined || secondEquipmentSlot === undefined) {
      throw new Error(
        'The first slot must include both configured equipment items.',
      );
    }
    await issueSlot(firstEquipmentSlot);
    await issueSlot(secondEquipmentSlot);
    const occupied = await readSnapshot();
    expect(occupied.body.slots[0]?.ticket).not.toBeNull();
    expect(occupied.body.slots[1]?.ticket).not.toBeNull();
    expect(occupied.body.slots[0]?.bookable).toBe(false);
    expect(occupied.body.refreshAt).toBe(occupied.body.slots[2]?.endsAt);

    now = new Date('2027-03-06T13:00:00.000Z');
    const allPast = await readSnapshot();
    expect(allPast.body.slots.every((slot) => !slot.bookable)).toBe(true);
    expect(allPast.body.refreshAt).toBeNull();
    now = clockTime;

    await harness.owner.query(
      `UPDATE events SET config = jsonb_set(config, '{timeZone}', '"UTC"'::jsonb)
       WHERE tenant_id = $1 AND id = $2`,
      [tenantId, event.id],
    );
    const changedConfiguration = await readSnapshot();
    expect(changedConfiguration.body.timeZone).toBe('UTC');
    expect(changedConfiguration.body.slots[0]?.startsAt).toBe(
      '2027-03-06T10:00:00.000Z',
    );

    resetInstrumentation();
    afterScope.set(1, async () => {
      await harness.owner.query(
        `UPDATE events SET config = jsonb_set(config, '{timeZone}', '"Europe/Paris"'::jsonb)
         WHERE tenant_id = $1 AND id = $2`,
        [tenantId, event.id],
      );
    });
    const configChangedBetweenAuthAndR0 = await readSnapshot();
    expect(configChangedBetweenAuthAndR0.body.timeZone).toBe('Europe/Paris');
    expect(scopeTimeZones).toContain('Europe/Paris');
    expect(configChangedBetweenAuthAndR0.body.revision).toBe(
      await currentRevision(),
    );

    resetInstrumentation();
    afterScope.set(1, async () => {
      await harness.owner.query(
        "UPDATE events SET slug = 'retired' WHERE tenant_id = $1 AND id = $2",
        [tenantId, event.id],
      );
      await harness.owner.query(
        "UPDATE events SET slug = 'fair' WHERE tenant_id = $1 AND id = $2",
        [tenantId, replacementEvent.id],
      );
    });
    const replacedScope = await readSnapshot();
    expect(replacedScope.status).toBe(404);
    expect(Object.hasOwn(replacedScope.body, 'slots')).toBe(false);
    await harness.owner.query(
      "UPDATE events SET slug = 'replacement' WHERE tenant_id = $1 AND id = $2",
      [tenantId, replacementEvent.id],
    );
    await harness.owner.query(
      "UPDATE events SET slug = 'fair' WHERE tenant_id = $1 AND id = $2",
      [tenantId, event.id],
    );

    const existingJobTicket = await harness.insertTicket(
      tenantId,
      event.id,
      'waiting',
    );
    const jobId = await harness.insertPrintJob(
      tenantId,
      event.id,
      'front-desk',
      existingJobTicket,
      'queued',
    );
    resetInstrumentation();
    let ticketCommittedBetweenReads = '';
    afterTicketsSelect = async () => {
      ticketCommittedBetweenReads = await harness.insertTicket(
        tenantId,
        event.id,
        'waiting',
      );
    };
    afterJobsSelect = async () => {
      await harness.owner.query(
        "UPDATE print_jobs SET status = 'failed', updated_at = now() WHERE id = $1",
        [jobId],
      );
    };
    const changedBetweenSelects = await readSnapshot();
    expect(
      changedBetweenSelects.body.legacyTickets.map(({ id }) => id),
    ).toContain(ticketCommittedBetweenReads);
    expect(changedBetweenSelects.body.printNeedsAttention).toContainEqual(
      expect.objectContaining({
        ticket: expect.objectContaining({ id: existingJobTicket }),
        job: expect.objectContaining({ status: 'failed' }),
      }),
    );
    expect(changedBetweenSelects.body.revision).toBe(await currentRevision());
    expect(revisionReads).toBe(4);

    resetInstrumentation();
    let ticketCommittedAfterBody = '';
    afterScope.set(3, async () => {
      ticketCommittedAfterBody = await harness.insertTicket(
        tenantId,
        event.id,
        'waiting',
      );
    });
    const changedAfterBody = await readSnapshot();
    expect(changedAfterBody.body.legacyTickets.map(({ id }) => id)).toContain(
      ticketCommittedAfterBody,
    );
    expect(changedAfterBody.body.revision).toBe(await currentRevision());
    expect(revisionReads).toBe(4);

    resetInstrumentation();
    for (const finalScopeCall of [3, 5, 7]) {
      afterScope.set(finalScopeCall, async () => {
        await harness.insertTicket(tenantId, event.id, 'waiting');
      });
    }
    const busy = await readSnapshot();
    expect(busy.status).toBe(503);
    expect(busy.headers.get('Retry-After')).toBe('1');
    expect(Object.hasOwn(busy.body, 'slots')).toBe(false);
    expect(revisionReads).toBe(6);

    resetInstrumentation();
    beforeSession.set(2, async () => {
      await harness.owner.query(
        'UPDATE "session" SET id = $1 WHERE token = $2',
        [randomUUID(), user.sessionToken],
      );
    });
    const sessionMismatch = await readSnapshot();
    expect(sessionMismatch.status).toBe(401);
    expect(Object.hasOwn(sessionMismatch.body, 'slots')).toBe(false);

    const otherUser = await harness.addUser('snapshot-other', '91234802');
    resetInstrumentation();
    beforeSession.set(2, async () => {
      await harness.owner.query(
        'UPDATE "session" SET "userId" = $1 WHERE token = $2',
        [otherUser.authUserId, user.sessionToken],
      );
    });
    const userMismatch = await readSnapshot();
    expect(userMismatch.status).toBe(401);
    expect(Object.hasOwn(userMismatch.body, 'slots')).toBe(false);
    await harness.owner.query(
      'UPDATE "session" SET "userId" = $1 WHERE token = $2',
      [user.authUserId, user.sessionToken],
    );

    resetInstrumentation();
    beforeScope.set(3, async () => {
      await harness.owner.query(
        'DELETE FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2',
        [tenantId, user.appUserId],
      );
    });
    const finalScopeRevoked = await readSnapshot();
    expect(finalScopeRevoked.status).toBe(404);
    expect(Object.hasOwn(finalScopeRevoked.body, 'slots')).toBe(false);
    await harness.owner.query(
      'INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES ($1, $2, $3)',
      [tenantId, user.appUserId, 'admin'],
    );

    resetInstrumentation();
    beforeSession.set(3, async () => {
      await harness.owner.query('DELETE FROM "session" WHERE token = $1', [
        user.sessionToken,
      ]);
    });
    const sessionExpiredAfterSnapshot = await readSnapshot();
    expect(sessionExpiredAfterSnapshot.status).toBe(401);
    expect(Object.hasOwn(sessionExpiredAfterSnapshot.body, 'slots')).toBe(
      false,
    );
  });
});
