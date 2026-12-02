import fastifyJwt from '@fastify/jwt';
import fp from 'fastify-plugin';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { loadApiEnv } from '@reservio/config';
import { prisma } from '@reservio/database';

import {
  ForbiddenError,
  UnauthenticatedError,
} from '../modules/identity/use-cases/identity.errors.js';

import type { Actor, Role } from '../modules/identity/use-cases/_support.js';

declare module 'fastify' {
  interface FastifyInstance {
    authenticate: (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => Promise<void>;

    requireRole: (
      role: Role,
    ) => (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }

  interface FastifyRequest {
    actor: Actor;
  }
}

const env = loadApiEnv();

export default fp(
  async (app) => {
    await app.register(fastifyJwt, {
      secret: {
        private: env.ACCESS_TOKEN_PRIVATE_KEY,
        public: env.ACCESS_TOKEN_PUBLIC_KEY,
      },
      sign: {
        algorithm: 'EdDSA',
        iss: env.JWT_ISSUER,
        aud: env.JWT_AUDIENCE,
        expiresIn: '15m',
      },
      verify: {
        algorithms: ['EdDSA'],
        allowedIss: env.JWT_ISSUER,
        allowedAud: env.JWT_AUDIENCE,
      },
    });

    app.decorate(
      'authenticate',
      async (request: FastifyRequest, _reply: FastifyReply) => {
        let payload: { sub: string };

        // Step 1: Verify the JWT.
        // Only JWT verification errors are converted to 401.
        try {
          payload = await request.jwtVerify<{ sub: string }>();
        } catch {
          throw new UnauthenticatedError();
        }

        const userId = payload.sub;

        if (typeof userId !== 'string' || userId.length === 0) {
          throw new UnauthenticatedError();
        }

        // Step 2: Load the current account state from PostgreSQL.
        // Database errors intentionally propagate to the global 500 handler.
        const user = await prisma.user.findUnique({
          where: { id: userId },
          select: {
            role: true,
            status: true,
          },
        });

        // Step 3: Reject missing or suspended accounts.
        if (!user || user.status !== 'ACTIVE') {
          throw new UnauthenticatedError();
        }

        // Step 4: Use the current database role, not the stale JWT role.
        request.actor = {
          userId,
          role: user.role,
        };
      },
    );

    app.decorate(
      'requireRole',
      (role: Role) =>
        async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
          await app.authenticate(request, reply);

          if (request.actor.role !== role) {
            throw new ForbiddenError();
          }
        },
    );
  },
  { name: 'auth' },
);