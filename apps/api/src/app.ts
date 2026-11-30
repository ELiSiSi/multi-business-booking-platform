import Fastify, { type FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';

import { redis } from '@reservio/redis';

import registerAuth from './plugins/auth.js';
import registerCookie from './plugins/cookie.js';
import registerCors from './plugins/cors.js';
import registerErrorHandler from './plugins/error-handler.js';
import registerHealth from './plugins/health.js';
import registerSwagger from './plugins/swagger.js';
import { registerIdentityModule } from './modules/identity/index.js';
import { registerCatalogModule } from './modules/catalog/index.js';
import { registerAvailabilityModule } from './modules/availability/index.js';
import { registerBookingModule } from './modules/bookings/index.js';

interface BuildAppOptions {
  enableRateLimitInTests?: boolean;
  rateLimitNamespace?: string;
}

export async function buildApp(
  options: BuildAppOptions = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      process.env.VITEST === 'true'
        ? false
        : {
            level: process.env.NODE_ENV === 'development' ? 'info' : 'warn',
            transport:
              process.env.NODE_ENV === 'development'
                ? {
                    target: 'pino-pretty',
                    options: {
                      colorize: true,
                      translateTime: 'HH:MM:ss',
                      ignore: 'pid,hostname',
                    },
                  }
                : undefined,
          },
    trustProxy: false,
    ajv: {
      customOptions: {
        coerceTypes: false,
        removeAdditional: false,
        useDefaults: true,
        allErrors: false,
      },
    },
  });

  await registerCors(app);
  await registerCookie(app);
  await registerAuth(app);

  await app.register(rateLimit, {
    global: false,
    redis,
    hook: 'preHandler',
    keyGenerator: (request) => request.actor?.userId ?? request.ip,
    nameSpace:
      options.rateLimitNamespace ?? 'reservio:api:rate-limit:',
    skipOnError: false,
    allowList: () =>
      process.env.VITEST === 'true' &&
      options.enableRateLimitInTests !== true,
    errorResponseBuilder: (_request, context) => ({
      statusCode: 429,
      code: 'RATE_LIMIT_EXCEEDED',
      message: `Too many requests. Retry after ${context.after}.`,
      retryAfter: Math.max(1, Math.ceil(context.ttl / 1000)),
    }),
    onExceeded: (request) => {
      request.log.warn(
        {
          ip: request.ip,
          userId: request.actor?.userId,
          method: request.method,
          route: request.routeOptions.url,
        },
        'Rate limit exceeded',
      );
    },
  });

  await registerSwagger(app);
  await registerErrorHandler(app);
  await registerHealth(app);

  await registerIdentityModule(app);
  await registerCatalogModule(app);
  await registerAvailabilityModule(app);
  await registerBookingModule(app);

  return app;
}