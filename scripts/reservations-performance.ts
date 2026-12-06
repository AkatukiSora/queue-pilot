import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { eventRequestSettings } from '../apps/api/src/application/event-request-settings.ts';
import {
  type ManifestEvent,
  parseManifestEvent,
} from '../apps/api/src/domain/tenant-manifest.ts';
import { createDrizzleAgentCredentialAdministration } from '../apps/api/src/infrastructure/auth/agent-credential-repository.ts';
import { createDrizzleAuthorizationRepository } from '../apps/api/src/infrastructure/auth/authorization-repository.ts';
import { createDrizzleDatabase } from '../apps/api/src/infrastructure/persistence/drizzle/client.ts';
import { applyTenantManifest } from '../apps/api/src/infrastructure/persistence/drizzle/tenant-config-store.ts';
import { createUnitOfWork } from '../apps/api/src/infrastructure/persistence/drizzle/tx.ts';
import { createRequestContextStorage } from '../apps/api/src/infrastructure/request-context.ts';
import { createHttpApp } from '../apps/api/src/presentation/http/routes.ts';
import { withFreshMigratedPostgres } from '../apps/api/test/integration/helpers/fresh-postgres.ts';

const tenantId = '30000000-0000-4000-8000-000000000001';
const eventId = '30000000-0000-4000-8000-000000000002';
const issuer = 'https://id.example.invalid';
const clockNow = new Date('2026-12-01T00:00:00.000Z');
const outputPath = process.env.OUTPUT ? resolve(process.env.OUTPUT) : undefined;
const stats = new AsyncLocalStorage<{
  requestContextReads: number;
  scheduleExpansions: number;
}>();
setFlagsFromString('--expose-gc');
// Force V8 collection so the probe excludes transient allocation noise.
const collectGarbage = () => runInNewContext('gc()');

if (outputPath !== undefined) {
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, '', { flag: 'wx' });
}

async function emit(record: Record<string, unknown>): Promise<void> {
  const line = `${JSON.stringify(record)}\n`;
  if (outputPath !== undefined) await appendFile(outputPath, line);
  process.stdout.write(line);
}

function syntheticEvent(slotCount: number) {
  assert.equal(slotCount % 50, 0);
  const schedule = Array.from({ length: slotCount / 50 }, (_, index) => ({
    date: new Date(Date.UTC(2027, 0, index + 1)).toISOString().slice(0, 10),
    firstStart: '08:00',
    lastStart: '16:10',
    intervalMinutes: 10,
    experienceMinutes: 8,
    turnoverMinutes: 2,
  }));
  const parsed = parseManifestEvent({
    id: eventId,
    slug: 'benchmark',
    title: 'Synthetic benchmark',
    timeZone: 'Asia/Tokyo',
    startsAt: '2026-12-31T00:00:00.000Z',
    endsAt: '2028-01-01T00:00:00.000Z',
    numberScope: 'event',
    equipment: [{ id: 'device', label: 'Device' }],
    schedule,
    copy: { receiptTitle: 'Synthetic ticket', arrivalGuidance: 'Check in.' },
    defaultPrinterId: 'printer',
    printers: [{ id: 'printer', label: 'Printer' }],
  });
  if (!parsed.ok) throw new Error('Synthetic benchmark event is invalid.');
  return parsed.value;
}

function deterministicUUID(value: number): string {
  return `00000000-0000-4000-8000-${value.toString(16).padStart(12, '0')}`;
}

await emit({
  kind: 'benchmark',
  seed: 'queue-pilot-reservations-v1',
  clock: clockNow.toISOString(),
  timezone: 'Asia/Tokyo',
  output: outputPath ?? 'stdout',
});

await withFreshMigratedPostgres(async ({ owner, urlFor }) => {
  const initialEvent = syntheticEvent(50);
  const tenantManifest = {
    schemaVersion: 1 as const,
    tenants: [
      {
        id: tenantId,
        slug: 'benchmark',
        displayName: 'Synthetic benchmark tenant',
        members: [
          {
            issuer,
            subject: 'benchmark-admin',
            role: 'admin' as const,
            disabled: false,
          },
        ],
        events: [initialEvent],
      },
    ],
  };
  await applyTenantManifest(urlFor('postgres'), tenantManifest, undefined);
  const user = await owner.query<{ id: string }>(
    'SELECT id::text FROM app_users WHERE issuer = $1 AND subject = $2',
    [issuer, 'benchmark-admin'],
  );
  const userId = user.rows[0]?.id;
  if (userId === undefined)
    throw new Error('Benchmark member was not created.');

  const roleName = `reservations_perf_${randomBytes(8).toString('hex')}`;
  const password = randomBytes(24).toString('base64url');
  await owner.query(
    `CREATE ROLE ${roleName} LOGIN INHERIT NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB PASSWORD '${password}'`,
  );
  await owner.query(`GRANT queue_pilot_runtime TO ${roleName}`);
  const runtimeUrl = new URL(urlFor('postgres'));
  runtimeUrl.username = roleName;
  runtimeUrl.password = password;
  const runtime = createDrizzleDatabase(runtimeUrl.toString(), 10);
  const storage = createRequestContextStorage();
  const requestContext = {
    current: () => {
      const metrics = stats.getStore();
      if (metrics !== undefined) metrics.requestContextReads += 1;
      return storage.current();
    },
    run: (
      context: Parameters<typeof storage.run>[0],
      operation: () => Promise<unknown>,
    ) => storage.run(context, operation),
  };
  const authorization = createDrizzleAuthorizationRepository(runtime.db);
  const eventProxies = new WeakMap<ManifestEvent, ManifestEvent>();
  const measuredAuthorization = {
    ...authorization,
    resolveMemberScope: async (
      ...args: Parameters<typeof authorization.resolveMemberScope>
    ) => {
      const scope = await authorization.resolveMemberScope(...args);
      if (scope === null) return null;
      let event = eventProxies.get(scope.event);
      if (event === undefined) {
        event = new Proxy(scope.event, {
          get(target, property, receiver) {
            if (property === 'schedule') {
              const metrics = stats.getStore();
              if (metrics !== undefined) metrics.scheduleExpansions += 1;
            }
            return Reflect.get(target, property, receiver);
          },
        });
        eventProxies.set(scope.event, event);
      }
      return { ...scope, event };
    },
  };
  const principal = {
    userId,
    issuer,
    subject: 'benchmark-admin',
    sessionId: 'fixed-benchmark-session',
  };
  const app = createHttpApp({
    unitOfWork: createUnitOfWork(runtime.db, requestContext),
    clock: { now: () => new Date(clockNow) },
    tokens: {
      ticketId: randomUUID,
      printJobId: randomUUID,
      publicToken: () => Buffer.alloc(16, 1).toString('base64url'),
      leaseToken: randomUUID,
    },
    authMode: 'oidc/shared',
    requestContext,
    publicBaseURL: 'http://localhost/',
    authentication: {
      handle: async () => new Response(null, { status: 404 }),
      resolveSession: async () => principal,
      revokeMemberSessions: async () => {},
    },
    authorization: measuredAuthorization,
    agentCredentials: createDrizzleAgentCredentialAdministration(
      runtime.db,
      requestContext,
    ),
    checkReadiness: async () => true,
  });

  try {
    const printer = await owner.query<{ id: string }>(
      'SELECT id::text FROM printers WHERE tenant_id = $1 AND event_id = $2',
      [tenantId, eventId],
    );
    const printerId = printer.rows[0]?.id;
    if (printerId === undefined)
      throw new Error('Benchmark printer was not created.');
    const cases = [
      [50, 0, 1],
      [50, 10, 1],
      [200, 0, 1],
      [200, 10, 1],
      [500, 0, 1],
      [500, 10, 1],
      [500, 100, 1],
      [5000, 0, 1],
      [5000, 10, 1],
      [200, 35, 1],
      [200, 35, 2],
      [200, 35, 4],
    ] as const;
    let lastConfig: string | undefined;

    const request = async (slotCount: number, ticketCount: number) =>
      stats.run({ requestContextReads: 0, scheduleExpansions: 0 }, async () => {
        const startedAt = performance.now();
        const response = await app.request(
          '/api/v3/t/benchmark/e/benchmark/reservations',
        );
        const responseText = await response.text();
        const elapsedMs = performance.now() - startedAt;
        assert.equal(response.status, 200, responseText.slice(0, 200));
        const body = JSON.parse(responseText) as {
          slots: Array<{ ticket: unknown | null }>;
        };
        assert.equal(body.slots.length, slotCount);
        assert.equal(
          body.slots.filter(({ ticket }) => ticket !== null).length,
          ticketCount,
        );
        const metrics = stats.getStore();
        assert.ok(metrics);
        assert.equal(
          metrics.requestContextReads,
          2,
          'reservation serialization must reuse its scoped schedule',
        );
        return {
          total_ms: elapsedMs,
          response_bytes: Buffer.byteLength(responseText),
          request_context_reads: metrics.requestContextReads,
          schedule_expansions: metrics.scheduleExpansions,
        };
      });

    for (const [slotCount, ticketCount, concurrency] of cases) {
      const event = syntheticEvent(slotCount);
      const { id: _id, slug: _slug, ...config } = event;
      const serializedConfig = JSON.stringify(config);
      const configChanged = serializedConfig !== lastConfig;
      if (configChanged) {
        await owner.query(
          'UPDATE events SET config = $1::jsonb WHERE id = $2',
          [serializedConfig, eventId],
        );
        lastConfig = serializedConfig;
      }
      await owner.query(
        'DELETE FROM print_jobs WHERE tenant_id = $1 AND event_id = $2',
        [tenantId, eventId],
      );
      await owner.query(
        'DELETE FROM tickets WHERE tenant_id = $1 AND event_id = $2',
        [tenantId, eventId],
      );
      const settings = eventRequestSettings(event, 'http://localhost/');
      for (let index = 0; index < ticketCount; index += 1) {
        const slot = settings.slotSchedule[index % slotCount];
        if (slot === undefined) throw new Error('Benchmark slot is missing.');
        const ticketId = deterministicUUID(index + 1);
        const token = Buffer.alloc(16, index + 1).toString('base64url');
        await owner.query(
          `INSERT INTO tickets (id, tenant_id, event_id, counter_key, number, party_size, public_token, idempotency_key, request_hash, status, issued_at, updated_at, slot_starts_at, equipment, equipment_id)
           VALUES ($1, $2, $3, 'event', $4, 1, $5, $6, $7, 'waiting', $8, $8, $9, $10, 'device')`,
          [
            ticketId,
            tenantId,
            eventId,
            index + 1,
            token,
            `benchmark-${index + 1}`,
            '0'.repeat(64),
            clockNow,
            slot.slotStartsAt,
            slot.equipment,
          ],
        );
        await owner.query(
          `INSERT INTO print_jobs (id, tenant_id, event_id, ticket_id, printer_id, status, created_at, updated_at, attempt, payload)
           VALUES ($1, $2, $3, $4, $5, 'queued', $6, $6, 0, $7::jsonb)`,
          [
            deterministicUUID(index + 100_001),
            tenantId,
            eventId,
            ticketId,
            printerId,
            clockNow,
            JSON.stringify({
              kind: 'slot',
              ticketNumber: index + 1,
              slotStartsAt: slot.slotStartsAt,
              publicToken: token,
              issuedAt: clockNow.toISOString(),
            }),
          ],
        );
      }

      const first = await request(slotCount, ticketCount);
      assert.equal(first.schedule_expansions, configChanged ? 1 : 0);
      if (configChanged) {
        await emit({
          kind: 'cold_request',
          slots: slotCount,
          tickets: ticketCount,
          ...first,
        });
      }
      if (slotCount === 5000 && ticketCount === 0 && configChanged) {
        assert.ok(
          first.total_ms <= 3250,
          `5000-slot cold request took ${first.total_ms.toFixed(1)}ms; baseline allowance is 3250ms`,
        );
      }
      const warmup = await Promise.all(
        Array.from({ length: 5 }, () => request(slotCount, ticketCount)),
      );
      const samples: Array<Awaited<ReturnType<typeof request>>> = [];
      while (samples.length < 30) {
        const batchSize = Math.min(concurrency, 30 - samples.length);
        samples.push(
          ...(await Promise.all(
            Array.from({ length: batchSize }, () =>
              request(slotCount, ticketCount),
            ),
          )),
        );
      }
      for (const sample of samples) {
        assert.equal(sample.schedule_expansions, 0);
      }
      const latencies = samples
        .map(({ total_ms }) => total_ms)
        .sort((left, right) => left - right);
      const p95 = latencies[Math.ceil(latencies.length * 0.95) - 1];
      assert.ok(
        p95 !== undefined && p95 < 500,
        `${slotCount} slots / ${ticketCount} tickets / concurrency ${concurrency} p95=${p95}ms`,
      );
      await emit({
        kind: 'warm_case',
        slots: slotCount,
        tickets: ticketCount,
        jobs: ticketCount,
        concurrency,
        warmup_requests: warmup.length,
        measured_requests: samples.length,
        p95_ms: p95,
        min_ms: latencies[0],
        max_ms: latencies.at(-1),
        schedule_expansions: 0,
        request_context_reads_max: Math.max(
          ...samples.map(({ request_context_reads }) => request_context_reads),
        ),
        response_bytes_max: Math.max(
          ...samples.map(({ response_bytes }) => response_bytes),
        ),
        pool_total: runtime.pool.totalCount,
        pool_waiting: runtime.pool.waitingCount,
      });
    }

    collectGarbage();
    const heapStart = process.memoryUsage().heapUsed;
    const retainedEvents = [];
    const retainedSchedules = [];
    for (let index = 0; index < 8; index += 1) {
      const parsed = parseManifestEvent({
        ...syntheticEvent(5000),
        id: deterministicUUID(index + 200_001),
        slug: `heap-${index}`,
      });
      if (!parsed.ok) throw new Error('Heap benchmark event is invalid.');
      retainedEvents.push(parsed.value);
      retainedSchedules.push(
        eventRequestSettings(parsed.value, 'http://localhost/').slotSchedule,
      );
    }
    assert.equal(
      retainedSchedules.reduce((count, schedule) => count + schedule.length, 0),
      40_000,
    );
    collectGarbage();
    const heapDelta = process.memoryUsage().heapUsed - heapStart;
    assert.ok(
      heapDelta <= 32 * 1024 * 1024,
      `40,000 cached slots retained ${heapDelta} heap bytes`,
    );
    await emit({
      kind: 'heap',
      cached_events: retainedEvents.length,
      cached_slots: 40_000,
      heap_delta_bytes: heapDelta,
      target_bytes: 32 * 1024 * 1024,
    });

    const client = await runtime.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT set_config('app.tenant_id', $1, true), set_config('app.event_id', $2, true), set_config('app.user_id', $3, true)",
        [tenantId, eventId, userId],
      );
      for (const [name, query] of Object.entries({
        tickets:
          'SELECT * FROM tickets WHERE tenant_id = $1 AND event_id = $2 ORDER BY counter_key, number',
        print_jobs:
          'SELECT * FROM print_jobs WHERE tenant_id = $1 AND event_id = $2 ORDER BY created_at, id',
      })) {
        const result = await client.query(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`,
          [tenantId, eventId],
        );
        await emit({
          kind: 'explain_analyze',
          name,
          plan: result.rows[0]?.['QUERY PLAN'],
        });
      }
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  } finally {
    await runtime.close();
  }
});

await emit({ kind: 'finished', postgres_stopped: true });
