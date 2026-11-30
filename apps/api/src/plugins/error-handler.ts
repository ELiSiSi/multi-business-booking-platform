import fp from 'fastify-plugin';
import { isAppError } from '@reservio/shared';

import { isRedisUnavailableError } from './rate-limit-errors.js';

export default fp(
  async (app) => {
    app.setErrorHandler((error, request, reply) => {
      if (isAppError(error)) {
        const logLevel = error.httpStatus >= 500 ? 'error' : 'warn';

        request.log[logLevel](
          {
            code: error.code,
            httpStatus: error.httpStatus,
            details: error.details,
            err: error,
          },
          error.message,
        );

        return reply.code(error.httpStatus).send({
          error: {
            code: error.code,
            message: error.message,
            ...(error.details !== undefined && {
              details: error.details,
            }),
          },
        });
      }

      const fastifyError = error as Error & {
        validation?: unknown;
        statusCode?: number;
        code?: string;
        retryAfter?: number;
      };

      const hasRateLimitConfig =
        request.routeOptions.config.rateLimit !== undefined &&
        request.routeOptions.config.rateLimit !== false;

      if (hasRateLimitConfig && isRedisUnavailableError(error)) {
        request.log.error(
          {
            code: 'RATE_LIMIT_STORE_UNAVAILABLE',
            httpStatus: 503,
            route: request.routeOptions.url,
            err: error,
          },
          'Rate limit Redis store unavailable',
        );

        return reply.code(503).send({
          error: {
            code: 'RATE_LIMIT_STORE_UNAVAILABLE',
            message:
              'Request rate limiting is temporarily unavailable. Please retry shortly.',
          },
        });
      }

      if (
        fastifyError.statusCode === 429 &&
        fastifyError.code === 'RATE_LIMIT_EXCEEDED'
      ) {
        const retryAfter = fastifyError.retryAfter;

        if (typeof retryAfter === 'number') {
          reply.header('Retry-After', String(retryAfter));
        }

        request.log.warn(
          {
            code: fastifyError.code,
            httpStatus: 429,
            retryAfter,
            ip: request.ip,
            userId: request.actor?.userId,
            method: request.method,
            route: request.routeOptions.url,
          },
          'Rate limit exceeded',
        );

        return reply.code(429).send({
          error: {
            code: 'RATE_LIMIT_EXCEEDED',
            message: fastifyError.message,
            retryAfter,
          },
        });
      }

      if (fastifyError.validation) {
        request.log.warn(
          { err: fastifyError, validation: fastifyError.validation },
          'Request validation failed',
        );

        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: fastifyError.message,
            details: fastifyError.validation as Record<string, unknown>,
          },
        });
      }

      if (
        fastifyError.statusCode !== undefined &&
        fastifyError.statusCode >= 400 &&
        fastifyError.statusCode < 500
      ) {
        request.log.warn({ err: fastifyError }, fastifyError.message);

        return reply.code(fastifyError.statusCode).send({
          error: {
            code: 'CLIENT_ERROR',
            message: fastifyError.message,
          },
        });
      }

      request.log.error({ err: fastifyError }, 'Unhandled error');

      return reply.code(500).send({
        error: {
          code: 'INTERNAL_ERROR',
          message: 'An unexpected error occurred.',
        },
      });
    });

    app.setNotFoundHandler((request, reply) => {
      request.log.warn(
        { method: request.method, url: request.url },
        'Route not found',
      );

      return reply.code(404).send({
        error: {
          code: 'NOT_FOUND',
          message: `Route ${request.method} ${request.url} not found.`,
        },
      });
    });
  },
  { name: 'error-handler' },
);
