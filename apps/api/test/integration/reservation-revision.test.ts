import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { Client } from 'pg';
import { expect, it } from 'vitest';
import { withTemporaryPostgres } from '../../../../scripts/embedded-postgres.mjs';
import { withManagementHarness } from './helpers/management-harness.ts';

const migrationDirectory = new URL(
  '../../../../db/migrations/',
  import.meta.url,
);

it('does not backfill existing events and starts their revision on the next write', async () => {
  await withTemporaryPostgres(async ({ postgres }) => {
    const owner = postgres.getPgClient('postgres', '127.0.0.1');
    await owner.connect();
    try {
      const migrations = (await readdir(migrationDirectory))
        .filter((name) => name.endsWith('.sql'))
        .sort();
      const revisionMigration = migrations.find((name) =>
        name.endsWith('_event_reservation_revisions.sql'),
      );
      if (!revisionMigration) {
        throw new Error('revision migration not found');
      }
      for (const name of migrations.filter(
        (item) => item !== revisionMigration,
      )) {
        await owner.query(
          await readFile(new URL(name, migrationDirectory), 'utf8'),
        );
      }

      const tenantId = randomUUID();
      const eventId = randomUUID();
      await owner.query(
        'INSERT INTO tenants (id, slug, display_name) VALUES ($1, $2, $3)',
        [tenantId, 'revision-fixture', 'Revision fixture'],
      );
      await owner.query(
        'INSERT INTO events (id, tenant_id, slug, config, config_revision) VALUES ($1, $2, $3, $4, $5)',
        [eventId, tenantId, 'existing', '{}', 'before-migration'],
      );
      await owner.query(
        await readFile(new URL(revisionMigration, migrationDirectory), 'utf8'),
      );

      const missing = await owner.query<{ revision: string }>(
        'SELECT COALESCE((SELECT revision FROM event_reservation_revisions WHERE tenant_id = $1 AND event_id = $2), 0)::text AS revision',
        [tenantId, eventId],
      );
      expect(missing.rows[0]?.revision).toBe('0');

      await owner.query(
        "UPDATE events SET config_revision = 'after-migration' WHERE id = $1",
        [eventId],
      );
      const advanced = await owner.query<{ revision: string }>(
        'SELECT revision::text FROM event_reservation_revisions WHERE tenant_id = $1 AND event_id = $2',
        [tenantId, eventId],
      );
      expect(advanced.rows[0]?.revision).toBe('1');
    } finally {
      await owner.end();
    }
  });
}, 120_000);

it('increments exactly once per changed row and skips no-ops and rollbacks', async () => {
  await withManagementHarness(async (harness) => {
    const user = await harness.addUser('revision-admin', '91234801');
    const tenantId = await harness.seedTenant({
      slug: 'revision',
      admins: [user],
    });
    const event = await harness.createEvent(user, 'revision', 'event');
    const read = async () => {
      const result = await harness.owner.query<{ revision: string }>(
        'SELECT COALESCE((SELECT revision FROM event_reservation_revisions WHERE tenant_id = $1 AND event_id = $2), 0)::text AS revision',
        [tenantId, event.id],
      );
      return BigInt(result.rows[0]?.revision ?? '0');
    };
    const advance = async (name: string, mutation: () => Promise<unknown>) => {
      const before = await read();
      await mutation();
      const after = await read();
      expect(after, name).toBe(before + 1n);
    };

    expect(await read()).toBe(1n);
    let ticketId = '';
    let jobId = '';
    const probeMutations: Array<[string, () => Promise<unknown>]> = [
      [
        'issue ticket',
        async () => {
          ticketId = await harness.insertTicket(tenantId, event.id, 'waiting');
        },
      ],
      [
        'issue print job',
        async () => {
          jobId = await harness.insertPrintJob(
            tenantId,
            event.id,
            'front-desk',
            ticketId,
            'queued',
          );
        },
      ],
      ...(['called', 'served', 'waiting', 'cancelled', 'waiting'] as const).map(
        (status): [string, () => Promise<unknown>] => [
          `ticket state ${status}`,
          () =>
            harness.owner.query(
              "UPDATE tickets SET status = $1, cancel_reason = CASE WHEN $1 = 'cancelled' THEN 'staff' ELSE NULL END, updated_at = clock_timestamp() WHERE id = $2",
              [status, ticketId],
            ),
        ],
      ),
      ...(['failed', 'unknown', 'printed'] as const).map(
        (status): [string, () => Promise<unknown>] => [
          `print report/expiry ${status}`,
          () =>
            harness.owner.query(
              'UPDATE print_jobs SET status = $1, detail = $1, updated_at = clock_timestamp() WHERE id = $2',
              [status, jobId],
            ),
        ],
      ),
      [
        'reprint insert',
        () =>
          harness.insertPrintJob(
            tenantId,
            event.id,
            'front-desk',
            ticketId,
            'queued',
          ),
      ],
      [
        'printing claim fixture',
        () =>
          harness.insertPrintJob(
            tenantId,
            event.id,
            'front-desk',
            ticketId,
            'printing',
          ),
      ],
      ...(
        [
          [
            'schedule',
            "jsonb_set(config, '{schedule,0,lastStart}', '\"12:30\"')",
          ],
          [
            'equipment label',
            "jsonb_set(config, '{equipment,0,label}', '\"Updated station\"')",
          ],
          [
            'receipt copy',
            "jsonb_set(config, '{copy,receiptTitle}', '\"Updated receipt\"')",
          ],
          ['timeZone', "jsonb_set(config, '{timeZone}', '\"Europe/Paris\"')"],
        ] as const
      ).map(([name, expression]): [string, () => Promise<unknown>] => [
        `event config ${name}`,
        () =>
          harness.owner.query(
            `UPDATE events SET config = ${expression} WHERE id = $1`,
            [event.id],
          ),
      ]),
      [
        'assign legacy slot',
        () =>
          harness.owner.query(
            "UPDATE tickets SET slot_starts_at = '2027-03-06T09:00:00Z', equipment_id = 'station-a' WHERE id = $1",
            [ticketId],
          ),
      ],
      [
        'reschedule slot',
        () =>
          harness.owner.query(
            "UPDATE tickets SET previous_slot_starts_at = slot_starts_at, previous_equipment_id = equipment_id, slot_starts_at = '2027-03-06T09:30:00Z', slot_changed_at = now(), slot_change_comment = 'fixture' WHERE id = $1",
            [ticketId],
          ),
      ],
      [
        'guidance',
        () =>
          harness.owner.query(
            "UPDATE tickets SET status = 'served' WHERE id = $1",
            [ticketId],
          ),
      ],
      [
        'release',
        () =>
          harness.owner.query(
            'UPDATE tickets SET slot_released_at = now() WHERE id = $1',
            [ticketId],
          ),
      ],
      [
        'restore and undo guidance',
        () =>
          harness.owner.query(
            "UPDATE tickets SET slot_released_at = NULL, status = 'waiting' WHERE id = $1",
            [ticketId],
          ),
      ],
    ];

    expect(probeMutations).toHaveLength(21);
    for (const [name, mutation] of probeMutations) {
      await advance(name, mutation);
    }

    const unchanged = await read();
    await harness.owner.query(
      "UPDATE tickets SET status = 'waiting' WHERE id = $1",
      [ticketId],
    );
    expect(await read()).toBe(unchanged);
    await harness.owner.query(
      'UPDATE events SET config = config WHERE id = $1',
      [event.id],
    );
    expect(await read()).toBe(unchanged);

    await harness.owner.query('BEGIN');
    await harness.owner.query(
      "UPDATE tickets SET status = 'served' WHERE id = $1",
      [ticketId],
    );
    expect(await read()).toBe(unchanged);
    await harness.owner.query('ROLLBACK');
    expect(await read()).toBe(unchanged);

    const beforeJobDelete = await read();
    await harness.owner.query('DELETE FROM print_jobs WHERE id = $1', [jobId]);
    expect(await read()).toBeGreaterThan(beforeJobDelete);
    const beforeTicketDelete = await read();
    await harness.owner.query('DELETE FROM print_jobs WHERE ticket_id = $1', [
      ticketId,
    ]);
    await harness.owner.query('DELETE FROM tickets WHERE id = $1', [ticketId]);
    expect(await read()).toBeGreaterThan(beforeTicketDelete);
  });
}, 120_000);

it('preserves all committed increments with FOR SHARE across concurrent ticket writers', async () => {
  await withManagementHarness(async (harness) => {
    const user = await harness.addUser('revision-concurrent', '91234802');
    const tenantId = await harness.seedTenant({
      slug: 'revision-concurrent',
      admins: [user],
    });
    const event = await harness.createEvent(
      user,
      'revision-concurrent',
      'event',
    );
    const tickets: string[] = [];
    for (let worker = 0; worker < 4; worker += 1) {
      tickets.push(await harness.insertTicket(tenantId, event.id, 'waiting'));
    }
    const clients = await Promise.all(
      Array.from({ length: 4 }, async () => {
        const client = new Client({
          connectionString: harness.urlFor('postgres'),
        });
        await client.connect();
        return client;
      }),
    );
    const read = async () => {
      const result = await harness.owner.query<{ revision: string }>(
        'SELECT revision::text FROM event_reservation_revisions WHERE tenant_id = $1 AND event_id = $2',
        [tenantId, event.id],
      );
      const revision = result.rows[0]?.revision;
      if (revision === undefined) {
        throw new Error('revision counter row not found');
      }
      return BigInt(revision);
    };

    try {
      const before = await read();
      await Promise.all(
        clients.map(async (client, worker) => {
          let previous = before;
          for (let iteration = 0; iteration < 20; iteration += 1) {
            await client.query('BEGIN');
            await client.query(
              'SELECT id FROM events WHERE id = $1 FOR SHARE',
              [event.id],
            );
            await client.query(
              'UPDATE tickets SET updated_at = clock_timestamp() WHERE id = $1',
              [tickets[worker]],
            );
            await client.query('COMMIT');
            const currentResult = await client.query<{ revision: string }>(
              'SELECT revision::text FROM event_reservation_revisions WHERE tenant_id = $1 AND event_id = $2',
              [tenantId, event.id],
            );
            const currentRevision = currentResult.rows[0]?.revision;
            if (currentRevision === undefined) {
              throw new Error('revision counter row not found');
            }
            const current = BigInt(currentRevision);
            expect(current).toBeGreaterThan(previous);
            previous = current;
          }
        }),
      );
      expect((await read()) - before).toBe(80n);
    } finally {
      await Promise.all(clients.map((client) => client.end()));
    }
  });
}, 120_000);

it('limits runtime reads to the transaction tenant and event and denies counter writes', async () => {
  await withManagementHarness(async (harness) => {
    const user = await harness.addUser('revision-rls', '91234803');
    const firstTenant = await harness.seedTenant({
      slug: 'revision-first',
      admins: [user],
    });
    const secondTenant = await harness.seedTenant({
      slug: 'revision-second',
      admins: [user],
    });
    const firstEvent = await harness.createEvent(
      user,
      'revision-first',
      'first',
    );
    const secondEvent = await harness.createEvent(
      user,
      'revision-first',
      'second',
    );
    const otherTenantEvent = await harness.createEvent(
      user,
      'revision-second',
      'other',
    );
    const scoped = new Client({ connectionString: harness.urlFor('postgres') });
    await scoped.connect();

    const beginScoped = async (tenantId: string, eventId: string) => {
      await scoped.query('BEGIN');
      await scoped.query('SET LOCAL ROLE queue_pilot_runtime');
      await scoped.query(
        "SELECT set_config('app.tenant_id', $1, true), set_config('app.event_id', $2, true)",
        [tenantId, eventId],
      );
    };

    try {
      await beginScoped(firstTenant, firstEvent.id);
      const visible = await scoped.query<{
        tenant_id: string;
        event_id: string;
      }>(
        'SELECT tenant_id::text, event_id::text FROM event_reservation_revisions',
      );
      expect(visible.rows).toEqual([
        { tenant_id: firstTenant, event_id: firstEvent.id },
      ]);
      const hidden = await scoped.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM event_reservation_revisions WHERE (tenant_id, event_id) IN (($1, $2), ($3, $4))',
        [firstTenant, secondEvent.id, secondTenant, otherTenantEvent.id],
      );
      expect(hidden.rows[0]?.count).toBe('0');
      await scoped.query('ROLLBACK');

      for (const [statement, sqlstate] of [
        ['UPDATE event_reservation_revisions SET revision = 1', '42501'],
        [
          'INSERT INTO event_reservation_revisions (tenant_id, event_id, revision) VALUES ($1, $2, 1)',
          '42501',
        ],
        ['DELETE FROM event_reservation_revisions', '42501'],
        ['SELECT public.advance_event_reservation_revision()', '42501'],
      ]) {
        await beginScoped(firstTenant, firstEvent.id);
        const result = statement.startsWith('INSERT')
          ? scoped.query(statement, [firstTenant, firstEvent.id])
          : scoped.query(statement);
        await expect(result).rejects.toMatchObject({ code: sqlstate });
        await scoped.query('ROLLBACK');
      }
    } finally {
      await scoped.end();
    }
  });
}, 120_000);
