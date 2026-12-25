import type { ApiError, LocalSignInResult } from '@simplearchitecture/shared';
import type { FastifyPluginAsync, onRequestAsyncHookHandler } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import { errorBody } from '../errors.js';
import type { OAuthService } from '../mcp-auth/oauth-service.js';
import { rateLimit, RateLimiter } from '../rate-limit.js';
import { requireMediaType } from '../routes/body.js';
import { lockMinutes, maxFailedAttempts, type LocalUserService } from '../users/user-service.js';
import type { StartAgentSignIn } from './auth.js';
import { safeReturnPath } from './return-to.js';
import type { SessionStore } from './sessions.js';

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

export interface LocalSignInDependencies {
  config: Config;
  users: LocalUserService;
  sessions: SessionStore;
  now: () => number;
  sessionCookie: string;
  cookieOptions: { httpOnly: true; sameSite: 'lax'; secure: boolean; path: '/' };
  /** The per-address limit on GET /auth/login, as with a provider. */
  signInLimit: onRequestAsyncHookHandler;
}

export function localSignInRoutes(deps: LocalSignInDependencies): FastifyPluginAsync {
  const { config, users, sessions, now, sessionCookie, cookieOptions } = deps;
  const attempts = rateLimit(
    new RateLimiter(localSignInsPerMinute, 60_000, now),
    (request) => request.ip,
    { message: tooManySignInsMessage },
  );
  return async (auth) => {
    // A sign-out form posts an empty urlencoded body. Accept and ignore it, here only.
    auth.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 1024 },
      (_request, _body, done) => {
        done(null, undefined);
      },
    );

    // The form is the web app's own page: a link to /auth/login goes back to where it pointed,
    // and the page asks for the email address and password there.
    auth.get<{ Querystring: { returnTo?: unknown } }>(
      '/auth/login',
      { config: { access: 'public', rateLimit: deps.signInLimit } },
      async (request, reply) =>
        reply.redirect(`${config.WEB_ORIGIN}${safeReturnPath(request.query.returnTo)}`, 302),
    );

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
            // Session fixation defence: drop any session the browser brought, then a fresh id.
            const previous = request.cookies[sessionCookie];
            if (previous !== undefined) await sessions.destroy(previous);
            const session = await sessions.create(outcome.user);
            reply.setCookie(sessionCookie, session.id, {
              ...cookieOptions,
              maxAge: Math.floor(sessions.timeouts.absoluteMs / 1000),
            });
            request.log.info(
              { userId: outcome.user.id, roles: outcome.user.roles, signIn: 'local' },
              'signed in',
            );
            return { result: 'signed-in' };
          }
        }
      },
    );

    auth.post('/auth/logout', { config: { access: 'public' } }, async (request, reply) => {
      const id = request.cookies[sessionCookie];
      const ended = id === undefined ? undefined : await sessions.destroy(id);
      reply.clearCookie(sessionCookie, cookieOptions);
      if (ended) request.log.info({ userId: ended.user.id }, 'signed out');
      return reply.redirect(`${config.WEB_ORIGIN}/`, 303);
    });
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
