import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { sql } from 'drizzle-orm';
import { createApp } from './app.ts';
import { createConfigurationManagementService } from './application/configuration-management.ts';
import type { TokenGenerator } from './application/ports.ts';
import { createTenantRegistrationService } from './application/tenant-registration.ts';
import { loadConfig } from './config.ts';
import type { PublicToken } from './domain/ticket.ts';
import { createDrizzleAgentCredentialAdministration } from './infrastructure/auth/agent-credential-repository.ts';
import { startAuthRateLimitHousekeeping } from './infrastructure/auth/auth-rate-limit-housekeeping.ts';
import { createDrizzleAuthorizationRepository } from './infrastructure/auth/authorization-repository.ts';
import type { BetterAuthAdapter } from './infrastructure/auth/better-auth-adapter.ts';
import { createBetterAuthAdapter } from './infrastructure/auth/better-auth-adapter.ts';
import { createGitHubAccountResolver } from './infrastructure/auth/github-account-resolver.ts';
import { createGitHubActiveMembershipReader } from './infrastructure/auth/github-active-membership-reader.ts';
import { createTenantRegistrationRateLimiter } from './infrastructure/auth/tenant-registration-rate-limiter.ts';
import { createDrizzleDatabase } from './infrastructure/persistence/drizzle/client.ts';
import { assertConfigurationAuthority } from './infrastructure/persistence/drizzle/configuration-authority.ts';
import { createDrizzleConfigurationManagementStore } from './infrastructure/persistence/drizzle/configuration-management-store.ts';
import { createDrizzleReservationRevisionReader } from './infrastructure/persistence/drizzle/reservation-revision-reader.ts';
import { assertSharedRuntimeRole } from './infrastructure/persistence/drizzle/runtime-role-check.ts';
import { createDrizzleTenantRegistrationStore } from './infrastructure/persistence/drizzle/tenant-registration-store.ts';
import { createUnitOfWork } from './infrastructure/persistence/drizzle/tx.ts';
import { createRequestContextStorage } from './infrastructure/request-context.ts';
import { createReservationChangeNotifier } from './infrastructure/reservation-change-notifier.ts';
import { createManagementAuthPlugin } from './presentation/http/management-auth-plugin.ts';
import {
  createTenantManagementEndpoints,
  managementRateLimits,
} from './presentation/http/tenant-management-plugin.ts';
import { createTenantRegistrationPlugin } from './presentation/http/tenant-registration-plugin.ts';

const config = loadConfig();
const database = createDrizzleDatabase(config.databaseUrl);
if (config.sharedAuth !== undefined) {
  await assertSharedRuntimeRole(database.db);
}
await assertConfigurationAuthority(database.db, config.tenantConfigSource);
const requestContext = createRequestContextStorage();
const reservationChangeNotifier = createReservationChangeNotifier();
let authentication: BetterAuthAdapter | undefined;
if (config.sharedAuth !== undefined) {
  const registrationService = createTenantRegistrationService(
    config.sharedAuth.registration,
    createDrizzleTenantRegistrationStore(database.db),
    createGitHubActiveMembershipReader(),
    createTenantRegistrationRateLimiter(database.pool),
  );
  const registrationPlugin = createTenantRegistrationPlugin({
    service: registrationService,
    authentication: {
      resolveRegistrationIdentity: async (headers) => {
        if (authentication === undefined) {
          throw new Error('Authentication adapter is not initialized.');
        }
        return authentication.resolveRegistrationIdentity(headers);
      },
      getGitHubAccessToken: async (headers) => {
        if (authentication === undefined) {
          throw new Error('Authentication adapter is not initialized.');
        }
        return authentication.getGitHubAccessToken(headers);
      },
    },
  });
  authentication = await createBetterAuthAdapter(
    database.db,
    config.sharedAuth,
    [
      createManagementAuthPlugin({
        endpoints: createTenantManagementEndpoints({
          service: createConfigurationManagementService(
            createDrizzleConfigurationManagementStore(database.db),
            createGitHubAccountResolver(),
          ),
          authentication: {
            resolveIdentity: async (headers) => {
              if (authentication === undefined) {
                throw new Error('Authentication adapter is not initialized.');
              }
              return authentication.resolveIdentity(headers);
            },
            getGitHubAccessToken: async (headers) => {
              if (authentication === undefined) {
                throw new Error('Authentication adapter is not initialized.');
              }
              return authentication.getGitHubAccessToken(headers);
            },
          },
        }),
        rateLimit: managementRateLimits,
      }),
      registrationPlugin,
    ],
  );
}
let rateLimitHousekeeping:
  | Awaited<ReturnType<typeof startAuthRateLimitHousekeeping>>
  | undefined;
if (authentication !== undefined) {
  try {
    rateLimitHousekeeping = await startAuthRateLimitHousekeeping({
      intervalMs: authentication.rateLimitWindowMs,
      pruneExpiredRateLimits: authentication.pruneExpiredRateLimits,
    });
  } catch (error) {
    await database.close();
    throw error;
  }
}
const authorization =
  authentication === undefined
    ? undefined
    : createDrizzleAuthorizationRepository(database.db);
const agentCredentials =
  authorization === undefined
    ? undefined
    : createDrizzleAgentCredentialAdministration(database.db, requestContext);
const app = createApp({
  config,
  requestContext,
  unitOfWork: createUnitOfWork(database.db, requestContext, (scope) =>
    reservationChangeNotifier.notify(scope),
  ),
  reservationRevisionReader: createDrizzleReservationRevisionReader(
    database.db,
    requestContext,
  ),
  reservationChangeNotifier,
  clock: { now: () => new Date() },
  ...(authentication === undefined ? {} : { authentication }),
  ...(authorization === undefined ? {} : { authorization }),
  ...(agentCredentials === undefined ? {} : { agentCredentials }),
  tokens: {
    ticketId: randomUUID,
    printJobId: randomUUID,
    publicToken: () => randomBytes(16).toString('base64url') as PublicToken,
    leaseToken: randomUUID,
  } satisfies TokenGenerator,
  checkReadiness: async () => {
    if (rateLimitHousekeeping?.isHealthy() === false) return false;
    try {
      await database.db.execute(sql`select 1`);
      await assertConfigurationAuthority(
        database.db,
        config.tenantConfigSource,
      );
      return true;
    } catch {
      return false;
    }
  },
  staticRoot: fileURLToPath(new URL('../../web/dist/', import.meta.url)),
});

const server = serve({
  fetch: app.fetch,
  hostname: '0.0.0.0',
  port: 8787,
});

let shutdownPromise: Promise<void> | undefined;
const shutdown = () => {
  shutdownPromise ??= (async () => {
    reservationChangeNotifier.close();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error !== undefined) reject(error);
        else resolve();
      });
    });
    await rateLimitHousekeeping?.stop();
    await database.close();
  })();
  return shutdownPromise;
};

process.once('SIGTERM', () => {
  void shutdown();
});
process.once('SIGINT', () => {
  void shutdown();
});
