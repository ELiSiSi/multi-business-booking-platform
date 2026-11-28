import cors from '@fastify/cors';
import fp from 'fastify-plugin';

import { loadEnv } from '@reservio/config';

const env = loadEnv();

const DEV_DEFAULTS = [
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:5173',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
  'http://127.0.0.1:5173',
];

const allowedOrigins: string[] =
  env.CORS_ORIGINS.length > 0
    ? env.CORS_ORIGINS
    : env.NODE_ENV === 'development'
      ? DEV_DEFAULTS
      : [];

export default fp(
  async (app) => {
    if (
      env.NODE_ENV === 'production' &&
      allowedOrigins.length === 0
    ) {
      app.log.warn(
        'CORS_ORIGINS is empty in production — all cross-origin requests will be rejected',
      );
    }

    await app.register(cors, {
      origin: (origin, cb) => {
        // Non-browser clients such as curl and server-to-server requests
        // normally do not send an Origin header.
        if (!origin) {
          return cb(null, true);
        }

        if (allowedOrigins.includes(origin)) {
          return cb(null, true);
        }

        return cb(null, false);
      },
      credentials: true,
      methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'Idempotency-Key',
      ],
      exposedHeaders: ['X-Request-Id'],
      maxAge: 86_400,
    });
  },
  { name: 'cors' },
);
