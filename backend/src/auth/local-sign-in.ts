import type { ApiError, LocalSignInResult } from '@simplearchitecture/shared';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { errorBody } from '../errors.js';
import type { OAuthService } from '../mcp-auth/oauth-service.js';
import { rateLimit, RateLimiter } from '../rate-limit.js';
import { requireMediaType } from '../routes/body.js';
import { lockMinutes, maxFailedAttempts, type LocalUserService } from '../users/user-service.js';
import type { StartAgentSignIn, StartSession } from './auth.js';
import type { SsoService } from './sso-service.js';

/**
 * Sign-in with an email address and password the app keeps: local users. The web app shows the
 * form and posts it here as JSON; the session is the same server-side session as with a provider.
 */

/** Password tries per client address per minute, on top of the lock per account. */
export const localSignInsPerMinute = 10;
export const signInRefusedMessage = `The email address or password is not right. After ${String(maxFailedAttempts)} wrong passwords in a row, the account is locked for ${String(lockMinutes)} minutes.`;
export const tooManySignInsMessage =
  'Too many sign-in attempts from your network. Wait a minute and try again.';

// Generous bounds: the rules for a new password are checked in the service.
const signInSchema = z.strictObject({
  // Left out for the very first sign-in: the first Admin has no email address yet.
  email: z.string().max(1000).optional(),
  password: z.string().max(1000),
  setup: z
    .strictObject({
      newPassword: z.string().max(1000),
      name: z.string().max(1000).optional(),
      email: z.string().max(1000).optional(),
    })
    .optional(),
});

export const ssoOnMessage = 'People sign in with SSO now. Reload the page.';

export interface LocalSignInDependencies {
  sso: SsoService;
  users: LocalUserService;
  now: () => number;
  startSession: StartSession;
}

export function localSignInRoutes(deps: LocalSignInDependencies): FastifyPluginAsync {
  const { sso, users, now, startSession } = deps;
  const attempts = rateLimit(
    new RateLimiter(localSignInsPerMinute, 60_000, now),
    (request) => request.ip,
    { message: tooManySignInsMessage },
  );
  return async (auth) => {
    auth.post<{ Reply: LocalSignInResult | ApiError }>(
      '/auth/local/login',
      {
        config: { access: 'public' },
        bodyLimit: 4096,
        onRequest: [
          requireMediaType(['application/json'], 'Send the sign-in as application/json'),
          attempts,
        ],
      },
      async (request, reply) => {
        const body = signInSchema.safeParse(request.body);
        if (!body.success) {
          return reply
            .code(400)
            .send(
              errorBody(400, 'Reload the page and sign in with your email address and password.'),
            );
        }
        const { method, revision } = await sso.current();
        if (method !== 'local') return reply.code(409).send(errorBody(409, ssoOnMessage));
        const { email, password, setup } = body.data;
        const outcome = await users.signIn(email, password, setup);
        switch (outcome.kind) {
          case 'refused':
            // Never what was typed: someone may have typed their password into it.
            request.log.warn('local sign-in refused');
            return reply.code(401).send(errorBody(401, signInRefusedMessage));
          case 'change-required':
            return { result: 'password-change-required', profileRequired: outcome.profileRequired };
          case 'setup-refused':
            return reply.code(422).send(errorBody(422, outcome.message));
          case 'signed-in': {
            if (!(await startSession(request, reply, outcome.user, revision))) {
              return reply.code(409).send(errorBody(409, ssoOnMessage));
            }
            request.log.info(
              { userId: outcome.user.id, roles: outcome.user.roles, signIn: 'local' },
              'signed in',
            );
            return { result: 'signed-in' };
          }
        }
      },
    );
  };
}

/**
 * An AI agent the user has just allowed, with local users: no round trip through a provider. Once
 * the request is used up, the connection is made for the user as the app knows them now, and
 * their id is what the connection reads their role with later (LocalUserService.roleSource).
 */
export function localAgentSignIn(users: LocalUserService, oauth: OAuthService): StartAgentSignIn {
  return (_reply, pending) =>
    Promise.resolve({
      finish: async () => {
        const user = await users.sessionUser(pending.userId);
        return oauth.finishConsent(
          pending,
          user === undefined ? undefined : { user, refreshToken: user.id },
        );
      },
    });
}
