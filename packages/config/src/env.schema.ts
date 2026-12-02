import { z } from 'zod';

const corsOriginSchema = z
  .string()
  .url()
  .refine((value) => {
    const parsed = new URL(value);

    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.pathname === '/' &&
      parsed.search === '' &&
      parsed.hash === '' &&
      parsed.username === '' &&
      parsed.password === ''
    );
  }, {
    message:
      'CORS_ORIGINS entries must be HTTP(S) origins without paths, query strings, or credentials',
  })
  .transform((value) => new URL(value).origin);

export const envSchema = z.object({
  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development'),

  CORS_ORIGINS: z
    .string()
    .optional()
    .default('')
    .transform((value) =>
      value
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
    )
    .pipe(z.array(corsOriginSchema))
    .transform((origins) => [...new Set(origins)]),

  API_PORT: z.coerce.number().int().positive().default(3000),
  API_HOST: z.string().default('0.0.0.0'),

  DATABASE_URL: z
    .string()
    .url()
    .refine(
      (v) =>
        v.startsWith('postgresql://') ||
        v.startsWith('postgres://'),
      {
        message:
          'DATABASE_URL must be a PostgreSQL connection string',
      },
    ),

  REDIS_URL: z
    .string()
    .url()
    .refine(
      (v) => v.startsWith('redis://') || v.startsWith('rediss://'),
      {
        message:
          'REDIS_URL must be a Redis connection string',
      },
    ),

  ACCESS_TOKEN_PRIVATE_KEY: z.string().min(1).optional(),
  ACCESS_TOKEN_PUBLIC_KEY: z.string().min(1).optional(),
  JWT_ISSUER: z.string().default('reservio'),
  JWT_AUDIENCE: z.string().default('reservio-api'),

  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(5),
});

export const apiEnvSchema = envSchema.extend({
  ACCESS_TOKEN_PRIVATE_KEY: z.string().min(1),
  ACCESS_TOKEN_PUBLIC_KEY: z.string().min(1),
});

export type Env = z.infer<typeof envSchema>;
export type ApiEnv = z.infer<typeof apiEnvSchema>;
