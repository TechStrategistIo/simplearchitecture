import type {
  ApiError,
  FirstPasswordResult,
  LocalUserList,
  LocalUserResult,
  NewLocalUserResult,
} from '@simplearchitecture/shared';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { errorBody } from '../errors.js';
import { rateLimit, RateLimiter } from '../rate-limit.js';
import { UserRequestError, type LocalUserService } from '../users/user-service.js';
import { requireMediaType } from './body.js';

/**
 * Local users (without a provider only): Admin → Users, and a signed-in user's own password. The
 * rules are in LocalUserService; these routes only translate. With a provider, none of these
 * routes exist.
 */

const admin = { access: { space: 'admin' } } as const;
const signedIn = { access: 'authenticated' } as const;
const jsonOnly = requireMediaType(['application/json'], 'Send the user as application/json');
const bodyLimit = 4096;
/** A signed-in user's password changes per minute: each one checks the current password. */
export const passwordChangesPerMinute = 5;

interface IdParams {
  id: string;
}

function actorOf(request: FastifyRequest): { id: string; sessionId: string } {
  const session = request.session;
  if (!session) throw new Error('users route reached without a session');
  return { id: session.user.id, sessionId: session.id };
}

function refused(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof UserRequestError) {
    return reply.code(error.statusCode).send(errorBody(error.statusCode, error.message));
  }
  throw error;
}

/** Ids and the action only: names and emails are personal data. */
function audit(request: FastifyRequest, action: string, targetUserId?: string): void {
  request.log.info(
    { audit: action, userId: actorOf(request).id, ...(targetUserId ? { targetUserId } : {}) },
    action.replaceAll('-', ' '),
  );
}

export function userRoutes(users: LocalUserService, now: () => number): FastifyPluginAsync {
  const passwordChanges = rateLimit(
    new RateLimiter(passwordChangesPerMinute, 60_000, now),
    (request) => request.session?.user.id,
    { message: 'Too many password changes. Wait a minute and try again.' },
  );
  return async (app) => {
    app.get<{ Reply: LocalUserList }>('/api/users', { config: admin }, async () => ({
      users: await users.list(),
    }));

    // The answer holds the first password, this once: never logged, and no-store like all of /api.
    app.post<{ Reply: NewLocalUserResult | ApiError }>(
      '/api/users',
      { config: admin, bodyLimit, onRequest: jsonOnly },
      async (request, reply) => {
        try {
          const { user, password } = await users.create(request.body);
          audit(request, 'user-added', user.id);
          return await reply.code(201).send({ user, password });
        } catch (error) {
          return refused(reply, error);
        }
      },
    );

    app.patch<{ Params: IdParams; Reply: LocalUserResult | ApiError }>(
      '/api/users/:id',
      { config: admin, bodyLimit, onRequest: jsonOnly },
      async (request, reply) => {
        try {
          const user = await users.update(request.params.id, request.body, actorOf(request).id);
          audit(request, 'user-changed', user.id);
          return { user };
        } catch (error) {
          return refused(reply, error);
        }
      },
    );

    // No fields: the app makes the new first password, and gives it in the answer, this once.
    app.post<{ Params: IdParams; Reply: FirstPasswordResult | ApiError }>(
      '/api/users/:id/password',
      { config: admin, bodyLimit },
      async (request, reply) => {
        try {
          const password = await users.resetPassword(
            request.params.id,
            request.body,
            actorOf(request).id,
          );
          audit(request, 'user-password-reset', request.params.id);
          return { password };
        } catch (error) {
          return refused(reply, error);
        }
      },
    );

    app.delete<{ Params: IdParams }>(
      '/api/users/:id',
      { config: admin },
      async (request, reply) => {
        try {
          await users.remove(request.params.id, actorOf(request).id);
          audit(request, 'user-removed', request.params.id);
          return await reply.code(204).send();
        } catch (error) {
          return refused(reply, error);
        }
      },
    );

    app.post(
      '/api/me/password',
      { config: signedIn, bodyLimit, onRequest: [jsonOnly, passwordChanges] },
      async (request, reply) => {
        const actor = actorOf(request);
        try {
          await users.changeOwnPassword(actor.id, request.body, actor.sessionId);
          audit(request, 'password-changed');
          return await reply.code(204).send();
        } catch (error) {
          return refused(reply, error);
        }
      },
    );
  };
}
