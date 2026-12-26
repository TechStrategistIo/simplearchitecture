import type { ApiError, SsoOnResult, SsoSettings, SsoTestResult } from '@simplearchitecture/shared';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { ClearSession, StartSession, StartSsoTest } from '../auth/auth.js';
import { SsoRequestError, type SsoService } from '../auth/sso-service.js';
import { errorBody } from '../errors.js';
import { rateLimit, RateLimiter } from '../rate-limit.js';
import { requireMediaType } from './body.js';

/**
 * Admin → Users & SSO, the SSO part. The rules are in SsoService; these routes only translate. A
 * test sign-in ends at /auth/callback (see auth/auth.ts) and changes nothing for anyone;
 * /api/sso/on then puts the tested settings in use.
 */

const admin = { access: { space: 'admin' } } as const;
const jsonOnly = requireMediaType(
  ['application/json'],
  'Send the SSO settings as application/json',
);
const bodyLimit = 16 * 1024;
/** Tests, turning on and turning off, all together, per Admin per minute. */
export const ssoChangesPerMinute = 10;

function refused(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof SsoRequestError) {
    return reply.code(error.statusCode).send(errorBody(error.statusCode, error.message));
  }
  throw error;
}

function userOf(request: FastifyRequest) {
  const user = request.session?.user;
  if (!user) throw new Error('SSO route reached without a session');
  return user;
}

export function ssoRoutes(
  sso: SsoService,
  auth: { startSession: StartSession; clearSession: ClearSession; startSsoTest: StartSsoTest },
  now: () => number,
): FastifyPluginAsync {
  const changes = rateLimit(
    new RateLimiter(ssoChangesPerMinute, 60_000, now),
    (request) => request.session?.user.id,
    { message: 'Too many tries. Wait a minute and try again.' },
  );
  return async (app) => {
    app.get<{ Reply: SsoSettings }>('/api/sso', { config: admin }, async () => sso.settings());

    app.post<{ Reply: SsoTestResult | ApiError }>(
      '/api/sso/test',
      { config: admin, bodyLimit, onRequest: [jsonOnly, changes] },
      async (request, reply) => {
        try {
          return { location: await auth.startSsoTest(request, reply, request.body) };
        } catch (error) {
          return refused(reply, error);
        }
      },
    );

    app.post<{ Reply: SsoOnResult | ApiError }>(
      '/api/sso/on',
      { config: admin, bodyLimit, onRequest: [jsonOnly, changes] },
      async (request, reply) => {
        try {
          const signedOut = await sso.turnOn(request.body, userOf(request));
          if (signedOut) auth.clearSession(reply);
          return { signedOut };
        } catch (error) {
          return refused(reply, error);
        }
      },
    );

    // The answer signs the Admin in as the local user they gave: everyone else signs in again.
    app.post(
      '/api/sso/off',
      { config: admin, bodyLimit, onRequest: [jsonOnly, changes] },
      async (request, reply) => {
        try {
          const user = await sso.turnOff(request.body, userOf(request));
          const { revision } = await sso.current();
          await auth.startSession(request, reply, user, revision);
          return await reply.code(204).send();
        } catch (error) {
          return refused(reply, error);
        }
      },
    );
  };
}
