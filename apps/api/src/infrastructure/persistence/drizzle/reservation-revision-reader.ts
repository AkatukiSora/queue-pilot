import { and, eq, sql } from 'drizzle-orm';
import type { ReservationRevisionReader } from '../../../application/ports.ts';
import type {
  RequestContextStorage,
  TenantEventScope,
} from '../../../application/security-ports.ts';
import type { DrizzleDatabase } from './client.ts';
import { eventReservationRevisions } from './schema.ts';

export function createDrizzleReservationRevisionReader(
  database: DrizzleDatabase,
  requestContext: RequestContextStorage,
): ReservationRevisionReader {
  return {
    read: async (scope: TenantEventScope) => {
      const context = requestContext.current();
      if (
        context === undefined ||
        context.tenantId !== scope.tenantId ||
        context.eventId !== scope.eventId
      ) {
        throw new Error(
          'Reservation revision scope must match the request context.',
        );
      }
      return database.transaction(async (transaction) => {
        await transaction.execute(sql`
          SELECT set_config('app.tenant_id', ${scope.tenantId}, true),
                 set_config('app.event_id', ${scope.eventId}, true)
        `);
        const [row] = await transaction
          .select({ revision: eventReservationRevisions.revision })
          .from(eventReservationRevisions)
          .where(
            and(
              eq(eventReservationRevisions.tenantId, scope.tenantId),
              eq(eventReservationRevisions.eventId, scope.eventId),
            ),
          )
          .limit(1);
        return row?.revision.toString() ?? '0';
      });
    },
  };
}
