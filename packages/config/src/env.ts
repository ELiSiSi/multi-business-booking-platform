import {
  apiEnvSchema,
  envSchema,
  type ApiEnv,
  type Env,
} from './env.schema.js';

let cached: Env | null = null;
let cachedApi: ApiEnv | null = null;

export function loadEnv(): Env {
  if (cached) return cached;

  const parsed = envSchema.safeParse(process.env);

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');

    throw new Error(`Invalid environment variables:\n${issues}`);
  }

  cached = parsed.data;
  return cached;
}

export function loadApiEnv(): ApiEnv {
  if (cachedApi) return cachedApi;

  const parsed = apiEnvSchema.safeParse(process.env);

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');

    throw new Error(`Invalid API environment variables:\n${issues}`);
  }

  cachedApi = parsed.data;
  return cachedApi;
}