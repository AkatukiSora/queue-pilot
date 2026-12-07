import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { serve } from '../apps/api/node_modules/@hono/node-server/dist/index.mjs';
import type { ScopedUnitOfWork } from '../apps/api/src/application/ports.ts';
import { parseManifestEvent } from '../apps/api/src/domain/tenant-manifest.ts';
import { createDrizzleAgentCredentialAdministration } from '../apps/api/src/infrastructure/auth/agent-credential-repository.ts';
import { createDrizzleAuthorizationRepository } from '../apps/api/src/infrastructure/auth/authorization-repository.ts';
import { createDrizzleDatabase } from '../apps/api/src/infrastructure/persistence/drizzle/client.ts';
import { createDrizzleReservationRevisionReader } from '../apps/api/src/infrastructure/persistence/drizzle/reservation-revision-reader.ts';
import { applyTenantManifest } from '../apps/api/src/infrastructure/persistence/drizzle/tenant-config-store.ts';
import { createUnitOfWork } from '../apps/api/src/infrastructure/persistence/drizzle/tx.ts';
import { createRequestContextStorage } from '../apps/api/src/infrastructure/request-context.ts';
import { createReservationChangeNotifier } from '../apps/api/src/infrastructure/reservation-change-notifier.ts';
import { createHttpApp } from '../apps/api/src/presentation/http/routes.ts';
import { withFreshMigratedPostgres } from '../apps/api/test/integration/helpers/fresh-postgres.ts';
import { passesWarmP95 } from './reservations-longpoll-performance-criteria.ts';

const tenantId = '40000000-0000-4000-8000-000000000001';
const eventId = '40000000-0000-4000-8000-000000000002';
const issuer = 'https://id.example.invalid';
const origin = 'http://localhost';
const clockNow = new Date('2026-12-01T00:00:00.000Z');
const slotCount = 200;
const ticketCount = 35;
const sampleCount = 50;
const roundCount = 4;
const waitCounts = [16, 8] as const;
const waitMs = 25_000;
const args = process.argv.slice(2);
assert.ok(
  args.length === 0 ||
    (args.length === 2 &&
      args[0] === '--repeat' &&
      /^\d+$/.test(args[1] ?? '')),
  'Usage: node scripts/reservations-longpoll-performance.ts [--repeat N]',
);
const repeatCount = args.length === 2 ? Number(args[1]) : 2;
assert.ok(
  Number.isSafeInteger(repeatCount) && repeatCount >= 1 && repeatCount <= 10,
  '--repeat must be an integer from 1 to 10',
);
const stageWindowMs = 150_000;
const conditionWindowMs = stageWindowMs;
const outputPath = process.env.OUTPUT ? resolve(process.env.OUTPUT) : undefined;

if (outputPath !== undefined) {
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, '', { flag: 'wx' });
}

async function emit(record: Record<string, unknown>): Promise<void> {
  const line = `${JSON.stringify(record)}\n`;
  if (outputPath !== undefined) await appendFile(outputPath, line);
  process.stdout.write(line);
}

function p95(values: readonly number[]): number {
  assert.ok(values.length > 0, 'p95 requires at least one sample');
  const result = [...values].sort((left, right) => left - right)[
    Math.ceil(values.length * 0.95) - 1
  ];
  assert.ok(result !== undefined);
  return result;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function waitUntil(target: number): Promise<void> {
  const delay = target - performance.now();
  if (delay > 0) await sleep(delay);
}

function syntheticEvent() {
  const parsed = parseManifestEvent({
    id: eventId,
    slug: 'main',
    title: 'Synthetic long-poll benchmark',
    timeZone: 'Asia/Tokyo',
    startsAt: '2026-12-31T00:00:00.000Z',
    endsAt: '2028-01-01T00:00:00.000Z',
    numberScope: 'event',
    equipment: [{ id: 'device', label: 'Device' }],
    schedule: Array.from({ length: slotCount / 50 }, (_, index) => ({
      date: new Date(Date.UTC(2027, 0, index + 1)).toISOString().slice(0, 10),
      firstStart: '08:00',
      lastStart: '16:10',
      intervalMinutes: 10,
      experienceMinutes: 8,
      turnoverMinutes: 2,
    })),
    copy: { receiptTitle: 'Synthetic ticket', arrivalGuidance: 'Check in.' },
    defaultPrinterId: 'printer',
    printers: [{ id: 'printer', label: 'Printer' }],
  });
  if (!parsed.ok) throw new Error('Synthetic benchmark event is invalid.');
  return parsed.value;
}

const runStartedAt = performance.now();
const head = execFileSync('git', ['rev-parse', 'HEAD']).toString().trim();
const dirty =
  execFileSync('git', ['status', '--porcelain']).toString().trim() !== '';
await emit({
  kind: 'benchmark',
  protocol_version: 2,
  head,
  worktree_dirty: dirty,
  node: process.version,
  slots: slotCount,
  tickets: ticketCount,
  wait_counts: waitCounts,
  rounds: roundCount,
  samples_per_round: sampleCount,
  warmup_samples_per_stage: sampleCount,
  stage_window_seconds: stageWindowMs / 1_000,
  repeat_measurement_window_seconds:
    (stageWindowMs * (waitCounts.length + 1)) / 1_000,
  aggregation: 'pooled-nearest-rank-p95-per-repeat-and-condition',
  repeats: repeatCount,
  started_at: new Date().toISOString(),
  started_monotonic_ms: runStartedAt,
});

await withFreshMigratedPostgres(async ({ owner, urlFor }) => {
  await applyTenantManifest(
    urlFor('postgres'),
    {
      schemaVersion: 1 as const,
      tenants: [
        {
          id: tenantId,
          slug: 'bench',
          displayName: 'Synthetic long-poll tenant',
          members: [
            {
              issuer,
              subject: 'bench-admin',
              role: 'admin' as const,
              disabled: false,
            },
          ],
          events: [syntheticEvent()],
        },
      ],
    },
    undefined,
  );
  const user = await owner.query<{ id: string }>(
    'SELECT id::text FROM app_users WHERE issuer = $1 AND subject = $2',
    [issuer, 'bench-admin'],
  );
  const userId = user.rows[0]?.id;
  if (userId === undefined) throw new Error('Benchmark member is missing.');

  const roleName = `longpoll_perf_${randomBytes(8).toString('hex')}`;
  const password = randomBytes(24).toString('base64url');
  await owner.query(
    `CREATE ROLE ${roleName} LOGIN INHERIT NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB PASSWORD '${password}'`,
  );
  await owner.query(`GRANT queue_pilot_runtime TO ${roleName}`);
  const runtimeUrl = new URL(urlFor('postgres'));
  runtimeUrl.username = roleName;
  runtimeUrl.password = password;

  const runtime = createDrizzleDatabase(runtimeUrl.toString(), 10);
  const requestContext = createRequestContextStorage();
  const notifier = createReservationChangeNotifier();
  const unitOfWork: ScopedUnitOfWork = createUnitOfWork(
    runtime.db,
    requestContext,
    (scope) => notifier.notify(scope),
  );
  const authorization = createDrizzleAuthorizationRepository(runtime.db);
  const app = createHttpApp({
    unitOfWork,
    clock: { now: () => new Date(clockNow) },
    tokens: {
      ticketId: randomUUID,
      printJobId: randomUUID,
      publicToken: () => randomBytes(16).toString('base64url') as never,
      leaseToken: randomUUID,
    },
    authMode: 'oidc/shared',
    requestContext,
    publicBaseURL: `${origin}/`,
    authentication: {
      handle: async () => new Response(null, { status: 404 }),
      resolveSession: async (headers) => ({
        userId,
        issuer,
        subject: 'bench-admin',
        sessionId: headers.get('x-bench-session') ?? 'api',
      }),
      revokeMemberSessions: async () => {},
    },
    authorization,
    reservationRevisionReader: createDrizzleReservationRevisionReader(
      runtime.db,
      requestContext,
    ),
    reservationChangeNotifier: notifier,
    agentCredentials: createDrizzleAgentCredentialAdministration(
      runtime.db,
      requestContext,
    ),
    checkReadiness: async () => true,
  });
  const server = serve({
    fetch: (request) => app.fetch(request),
    port: 0,
    hostname: '127.0.0.1',
  });
  await new Promise<void>((done) => server.once('listening', () => done()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const base = `${url}/api/v3/t/bench/e/main`;
  const close = async () => {
    notifier.close();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await runtime.close();
  };

  try {
    const csrf = await fetch(`${url}/api/v3/csrf`);
    const csrfToken = ((await csrf.json()) as { token: string }).token;
    const csrfCookie = csrf.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    assert.notEqual(csrfCookie, '', 'CSRF cookie was not issued');

    const snapshot = async () => {
      const response = await fetch(`${base}/reservations`);
      const text = await response.text();
      assert.equal(response.status, 200, text.slice(0, 200));
      return JSON.parse(text) as {
        revision: string;
        slots: Array<{
          startsAt: string;
          equipment: string;
          ticket: unknown | null;
        }>;
      };
    };
    const issue = async (slot: { startsAt: string; equipment: string }) => {
      const response = await fetch(`${base}/tickets`, {
        method: 'POST',
        headers: {
          Cookie: csrfCookie,
          Origin: origin,
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
          'Idempotency-Key': randomUUID(),
        },
        body: JSON.stringify({
          slotStartsAt: slot.startsAt,
          equipment: slot.equipment,
        }),
      });
      const text = await response.text();
      assert.equal(response.status, 201, text.slice(0, 200));
    };
    type ApiSample = {
      elapsedMs: number;
      sampledAtUtc: string;
      sampledMonotonicMs: number;
    };
    const apiSample = async (): Promise<ApiSample> => {
      const startedAt = performance.now();
      const response = await fetch(`${base}/reservations`);
      const text = await response.text();
      const elapsedMs = performance.now() - startedAt;
      const sampledAtUtc = new Date().toISOString();
      const sampledMonotonicMs = performance.now();
      assert.equal(response.status, 200, text.slice(0, 200));
      const body = JSON.parse(text) as {
        slots: Array<{ ticket: unknown | null }>;
      };
      assert.equal(body.slots.length, slotCount);
      assert.equal(
        body.slots.filter(({ ticket }) => ticket !== null).length,
        ticketCount,
      );
      return {
        elapsedMs,
        sampledAtUtc,
        sampledMonotonicMs,
      };
    };
    const apiSamples = async (count: number): Promise<ApiSample[]> => {
      const samples: ApiSample[] = [];
      for (let index = 0; index < count; index += 1) {
        samples.push(await apiSample());
      }
      return samples;
    };
    const watch = (
      sinceRevision: string,
      session: string,
      signal: AbortSignal,
    ) =>
      fetch(
        `${base}/reservation-changes?sinceRevision=${sinceRevision}&waitMs=${waitMs}`,
        { headers: { 'x-bench-session': session }, signal },
      );
    const waitForNoChange = async (
      initialRevision: string,
      session: string,
      signal: AbortSignal,
    ): Promise<void> => {
      let sinceRevision = initialRevision;
      while (!signal.aborted) {
        try {
          const response = await watch(sinceRevision, session, signal);
          if (response.status === 204) {
            await response.text();
            continue;
          }
          const text = await response.text();
          assert.equal(response.status, 200, text.slice(0, 200));
          sinceRevision = (JSON.parse(text) as { revision: string }).revision;
        } catch (error) {
          if (signal.aborted) return;
          throw error;
        }
      }
    };

    const initial = await snapshot();
    assert.equal(initial.slots.length, slotCount);
    const freeSlots = initial.slots.filter(({ ticket }) => ticket === null);
    assert.ok(freeSlots.length >= ticketCount);
    for (const slot of freeSlots.slice(0, ticketCount)) await issue(slot);
    const seeded = await snapshot();
    assert.equal(
      seeded.slots.filter(({ ticket }) => ticket !== null).length,
      ticketCount,
    );

    const runWaiterCondition = async (
      repeat: number,
      count: (typeof waitCounts)[number],
      baselineP95: number,
    ) => {
      const revision = (await snapshot()).revision;
      const controllers = Array.from(
        { length: count },
        () => new AbortController(),
      );
      let waiterFailure: unknown;
      const waiterTasks = controllers.map((controller, index) =>
        waitForNoChange(
          revision,
          `bench-session-${Math.floor(index / 4)}`,
          controller.signal,
        ).catch((error: unknown) => {
          waiterFailure ??= error;
        }),
      );
      const assertWaitersHealthy = () => {
        if (waiterFailure !== undefined) {
          throw new Error('A long-poll waiter failed.', {
            cause: waiterFailure,
          });
        }
      };
      const entryDeadline = performance.now() + 5_000;
      while (notifier.stats().activeWaiters !== count) {
        assertWaitersHealthy();
        assert.ok(
          performance.now() < entryDeadline,
          `${count} waiters did not enter`,
        );
        await sleep(10);
      }

      await apiSamples(sampleCount);
      const startedAt = performance.now();
      const startedAtUtc = new Date().toISOString();
      const endAt = startedAt + conditionWindowMs;
      const loadedSamples: number[] = [];
      const roundP95: number[] = [];
      let windowEndedAt: number | undefined;
      let windowEndedAtUtc: string | undefined;
      try {
        for (let round = 0; round < roundCount; round += 1) {
          await waitUntil(startedAt + (conditionWindowMs * round) / roundCount);
          assertWaitersHealthy();
          const roundStartedAt = performance.now();
          const roundStartedAtUtc = new Date().toISOString();
          const samples = await apiSamples(sampleCount);
          const values = samples.map(({ elapsedMs }) => elapsedMs);
          loadedSamples.push(...values);
          const roundResult = p95(values);
          roundP95.push(roundResult);
          const roundEndedAt = performance.now();
          const roundEndedAtUtc = new Date().toISOString();
          await emit({
            kind: 'loaded_round',
            repeat,
            waiters: count,
            round: round + 1,
            round_offset_ms: (conditionWindowMs * round) / roundCount,
            samples: samples.length,
            round_started_at_utc: roundStartedAtUtc,
            round_started_monotonic_ms: roundStartedAt,
            round_ended_at_utc: roundEndedAtUtc,
            round_ended_monotonic_ms: roundEndedAt,
            sample_details: samples.map(
              ({ elapsedMs, sampledAtUtc, sampledMonotonicMs }) => ({
                elapsed_ms: elapsedMs,
                sampled_at_utc: sampledAtUtc,
                sampled_monotonic_ms: sampledMonotonicMs,
              }),
            ),
            baseline_p95_ms: baselineP95,
            loaded_p95_ms: roundResult,
          });
        }
        await waitUntil(endAt);
        assertWaitersHealthy();
        windowEndedAt = performance.now();
        windowEndedAtUtc = new Date().toISOString();
      } finally {
        for (const controller of controllers) controller.abort();
        await Promise.all(waiterTasks);
        const releaseDeadline = performance.now() + 2_000;
        while (notifier.stats().activeWaiters > 0) {
          assert.ok(
            performance.now() < releaseDeadline,
            'waiters did not release',
          );
          await sleep(10);
        }
        assert.deepEqual(notifier.stats(), {
          activeWaiters: 0,
          eventScopes: 0,
          timers: 0,
        });
      }

      const loadedP95 = p95(loadedSamples);
      assert.ok(windowEndedAt !== undefined);
      assert.ok(windowEndedAtUtc !== undefined);
      const deltaMs = loadedP95 - baselineP95;
      const increaseRatio = deltaMs / baselineP95;
      const relativeAllowancePassed = increaseRatio <= 0.25;
      const absoluteAllowancePassed = deltaMs <= 15;
      const loadedP95UnderLimit = loadedP95 < 500;
      const passed = passesWarmP95(baselineP95, loadedP95);
      const elapsedMs = windowEndedAt - startedAt;
      await emit({
        kind: 'waiter_condition',
        repeat,
        waiters: count,
        wait_window_seconds: Math.round(elapsedMs / 1_000),
        warmup_samples: sampleCount,
        window_started_at_utc: startedAtUtc,
        window_started_monotonic_ms: startedAt,
        window_ended_at_utc: windowEndedAtUtc,
        window_ended_monotonic_ms: windowEndedAt,
        samples: loadedSamples.length,
        rounds: roundP95.length,
        round_p95_ms: roundP95,
        aggregation: 'pooled-nearest-rank-p95',
        baseline_p95_ms: baselineP95,
        loaded_p95_ms: loadedP95,
        delta_ms: deltaMs,
        increase_ratio: increaseRatio,
        max_ms: Math.max(...loadedSamples),
        relative_allowance_passed: relativeAllowancePassed,
        absolute_allowance_passed: absoluteAllowancePassed,
        absolute_increase_limit_ms: 15,
        loaded_p95_under_500ms: loadedP95UnderLimit,
        passed,
      });
      assert.equal(roundP95.length, roundCount);
      assert.equal(loadedSamples.length, roundCount * sampleCount);
      assert.ok(
        passed,
        `waiters=${count} warm API p95=${loadedP95}ms, baseline=${baselineP95}ms, delta=${deltaMs}ms, increase=${(increaseRatio * 100).toFixed(1)}%`,
      );
    };

    for (let repeat = 1; repeat <= repeatCount; repeat += 1) {
      await apiSamples(sampleCount);
      const baselineStartedAt = performance.now();
      const baselineStartedAtUtc = new Date().toISOString();
      const baselineEndsAt = baselineStartedAt + stageWindowMs;
      const baselineSamples: ApiSample[] = [];
      const baselineRoundP95: number[] = [];
      for (let round = 0; round < roundCount; round += 1) {
        await waitUntil(
          baselineStartedAt + (stageWindowMs * round) / roundCount,
        );
        const roundStartedAt = performance.now();
        const roundStartedAtUtc = new Date().toISOString();
        const samples = await apiSamples(sampleCount);
        baselineSamples.push(...samples);
        const baselineRound = p95(samples.map(({ elapsedMs }) => elapsedMs));
        baselineRoundP95.push(baselineRound);
        const roundEndedAt = performance.now();
        const roundEndedAtUtc = new Date().toISOString();
        await emit({
          kind: 'baseline_round',
          repeat,
          round: round + 1,
          round_offset_ms: (stageWindowMs * round) / roundCount,
          samples: samples.length,
          round_started_at_utc: roundStartedAtUtc,
          round_started_monotonic_ms: roundStartedAt,
          round_ended_at_utc: roundEndedAtUtc,
          round_ended_monotonic_ms: roundEndedAt,
          sample_details: samples.map(
            ({ elapsedMs, sampledAtUtc, sampledMonotonicMs }) => ({
              elapsed_ms: elapsedMs,
              sampled_at_utc: sampledAtUtc,
              sampled_monotonic_ms: sampledMonotonicMs,
            }),
          ),
          p95_ms: baselineRound,
        });
      }
      await waitUntil(baselineEndsAt);
      const baselineEndedAt = performance.now();
      const baselineEndedAtUtc = new Date().toISOString();
      const baselineP95 = p95(
        baselineSamples.map(({ elapsedMs }) => elapsedMs),
      );
      await emit({
        kind: 'baseline',
        repeat,
        warmup_samples: sampleCount,
        samples: baselineSamples.length,
        rounds: baselineRoundP95.length,
        window_started_at_utc: baselineStartedAtUtc,
        window_started_monotonic_ms: baselineStartedAt,
        window_ended_at_utc: baselineEndedAtUtc,
        window_ended_monotonic_ms: baselineEndedAt,
        aggregation: 'pooled-nearest-rank-p95',
        p95_ms: baselineP95,
        limit_ms: 500,
        passed: baselineP95 < 500,
      });
      assert.ok(baselineP95 < 500, `warm API baseline p95=${baselineP95}ms`);

      for (const count of waitCounts) {
        await runWaiterCondition(repeat, count, baselineP95);
      }
      await emit({ kind: 'repeat_finished', repeat, passed: true });
    }
  } finally {
    await close();
  }
});

await emit({ kind: 'finished', postgres_stopped: true, passed: true });
