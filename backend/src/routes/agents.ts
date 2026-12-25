import type {
  AdminConnectedAppList,
  AdminDisconnectResult,
  AgentDecisionResult,
  AgentRequest,
  ApiError,
  AutonomousAgent,
  AutonomousAgentList,
  ConnectedAppList,
} from '@simplearchitecture/shared';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { StartAgentSignIn } from '../auth/auth.js';
import { errorBody } from '../errors.js';
import type { AgentService } from '../mcp-auth/agent-service.js';
import type { StoredAgent } from '../mcp-auth/agent-store.js';
import type { OAuthService } from '../mcp-auth/oauth-service.js';
import type { ConnectionListing } from '../mcp-auth/oauth-store.js';
import { rateLimit, RateLimiter } from '../rate-limit.js';
import { requireMediaType } from './body.js';

/**
 * The web app's side of connecting AI agents: the consent page reads a held authorize request and
 * posts the user's decision; the Connected apps page lists the user's own connections and
 * disconnects one. Any signed-in user may call these (someone who lost their role can still
 * disconnect); only someone with a role can allow. Allow sends the browser through the sign-in
 * provider once more (see auth/auth.ts). The rules are in mcp-auth/oauth-service.ts.
 * Admin → Connected apps also lists the autonomous agents and blocks or unblocks one (see
 * mcp-auth/agent-service.ts).
 */

const signedIn = { access: 'authenticated' } as const;
const admin = { access: { space: 'admin' } } as const;
export const requestNotValidMessage = 'This request is not valid. Connect again from your agent.';
const decisionSchema = z.strictObject({ allow: z.boolean() });

/**
 * Reads of a held authorize request and decisions on one, per signed-in user per minute, both
 * together. The consent page needs one of each per agent connection.
 */
export const agentRequestsPerMinute = 30;
export const tooManyAgentRequestsMessage = 'Too many requests. Wait a minute and try again.';
const blockSchema = z.strictObject({ blocked: z.boolean() });

interface IdParams {
  id: string;
}

function userOf(request: FastifyRequest) {
  const user = request.session?.user;
  if (!user) throw new Error('agents route reached without a session');
  return user;
}

function isLoopback(redirectUri: string): boolean {
  return new URL(redirectUri).protocol === 'http:';
}

function appOf(connection: ConnectionListing) {
  return {
    id: connection.id,
    clientName: connection.clientName === '' ? null : connection.clientName,
    redirectHost: new URL(connection.redirectUri).host,
    loopback: isLoopback(connection.redirectUri),
    connectedAt: new Date(connection.connectedAt).toISOString(),
    lastUsedAt: isoOrNull(connection.lastUsedAt),
    rolesCheckedAt: isoOrNull(connection.rolesCheckedAt),
    idleEndsAt: isoOrNull(connection.idleEndsAt),
    expiresAt: isoOrNull(connection.fixedEndsAt),
  };
}

function isoOrNull(time: number | null): string | null {
  return time === null ? null : new Date(time).toISOString();
}

function autonomousAgentOf(agent: StoredAgent): AutonomousAgent {
  return {
    id: agent.id,
    displayName: agent.displayName,
    objectId: agent.objectId,
    appId: agent.appId,
    roles: agent.roles,
    state: agent.state,
    firstUsedAt: new Date(agent.firstUsedAt).toISOString(),
    lastUsedAt: new Date(agent.lastUsedAt).toISOString(),
    checkedAt: new Date(agent.checkedAt).toISOString(),
    blockedAt: isoOrNull(agent.blockedAt),
    blockedByName: agent.blockedBy?.name ?? null,
  };
}

export function agentRoutes(
  service: OAuthService,
  startAgentSignIn: StartAgentSignIn,
  agents: AgentService,
  now: () => number,
): FastifyPluginAsync {
  const requestLimit = rateLimit(
    new RateLimiter(agentRequestsPerMinute, 60_000, now),
    (request) => request.session?.user.id,
    { message: tooManyAgentRequestsMessage },
  );
  const consent = { ...signedIn, rateLimit: requestLimit };
  return async (app) => {
    app.get<{ Params: IdParams; Reply: AgentRequest | ApiError }>(
      '/api/agents/requests/:id',
      { config: consent },
      async (request, reply) => {
        const held = await service.heldAuthorization(request.params.id, userOf(request).id);
        if (held === undefined) return reply.code(404).send(errorBody(404, requestNotValidMessage));
        return {
          clientName: held.clientName,
          redirectHost: held.redirectHost,
          loopback: held.loopback,
        };
      },
    );

    app.post<{ Params: IdParams; Reply: AgentDecisionResult | ApiError }>(
      '/api/agents/requests/:id',
      {
        config: consent,
        bodyLimit: 1024,
        onRequest: requireMediaType(['application/json'], 'Send the decision as application/json'),
      },
      async (request, reply) => {
        const decision = decisionSchema.safeParse(request.body);
        if (!decision.success) {
          return reply.code(400).send(errorBody(400, 'Send {"allow": true} or {"allow": false}.'));
        }
        const user = userOf(request);
        const provider = { failed: false };
        let result: Awaited<ReturnType<OAuthService['decide']>>;
        try {
          result = await service.decide(
            request.params.id,
            user,
            decision.data.allow,
            async (pending) => {
              try {
                return await startAgentSignIn(reply, pending);
              } catch (error) {
                provider.failed = true;
                throw error;
              }
            },
          );
        } catch (error) {
          if (!provider.failed) throw error;
          // The request stays: Allow can be tried again.
          request.log.error(
            {
              reason: error instanceof Error ? { name: error.name, message: error.message } : null,
            },
            'agent sign-in unavailable',
          );
          return reply.code(502).send(errorBody(502, 'Sign-in is unavailable. Try again later.'));
        }
        if (result === undefined) {
          return reply.code(404).send(errorBody(404, requestNotValidMessage));
        }
        if (result.kind === 'not-allowed') {
          return reply
            .code(403)
            .send(
              errorBody(403, 'You need the Viewer, Modeller or Admin role to connect an agent.'),
            );
        }
        return { location: result.location };
      },
    );

    app.get<{ Reply: ConnectedAppList }>('/api/agents', { config: signedIn }, async (request) => ({
      apps: (await service.listConnections(userOf(request).id)).map(appOf),
    }));

    app.delete<{ Params: IdParams }>(
      '/api/agents/:id',
      { config: signedIn },
      async (request, reply) => {
        const ended = await service.disconnect(userOf(request).id, request.params.id);
        if (!ended) return reply.code(404).send(errorBody(404, 'No such connection.'));
        return reply.code(204).send();
      },
    );

    // Admin → Connected apps: every user's connections. Each disconnect is audited.
    app.get<{ Reply: AdminConnectedAppList }>('/api/admin/agents', { config: admin }, async () => ({
      apps: (await service.listAllConnections()).map((connection) => ({
        ...appOf(connection),
        userId: connection.userId,
        userName: connection.userName,
      })),
    }));

    app.delete<{ Params: IdParams }>(
      '/api/admin/agents/:id',
      { config: admin },
      async (request, reply) => {
        const ended = await service.disconnectAny(userOf(request), request.params.id);
        if (!ended) return reply.code(404).send(errorBody(404, 'No such connection.'));
        return reply.code(204).send();
      },
    );

    app.delete<{ Params: { userId: string }; Reply: AdminDisconnectResult }>(
      '/api/admin/agents/users/:userId',
      { config: admin },
      async (request) => ({
        disconnected: await service.disconnectAllForUser(userOf(request), request.params.userId),
      }),
    );

    app.delete<{ Reply: AdminDisconnectResult }>(
      '/api/admin/agents',
      { config: admin },
      async (request) => ({ disconnected: await service.disconnectAll(userOf(request)) }),
    );

    // Admin → Connected apps: autonomous agents. Blocking and unblocking are audited.
    app.get<{ Reply: AutonomousAgentList }>(
      '/api/admin/autonomous-agents',
      { config: admin },
      async () => ({
        enabled: await agents.enabled(),
        agents: (await agents.list()).map(autonomousAgentOf),
      }),
    );

    app.post<{ Params: IdParams; Reply: AutonomousAgent | ApiError }>(
      '/api/admin/autonomous-agents/:id',
      {
        config: admin,
        bodyLimit: 1024,
        onRequest: requireMediaType(['application/json'], 'Send the change as application/json'),
      },
      async (request, reply) => {
        const change = blockSchema.safeParse(request.body);
        if (!change.success) {
          return reply
            .code(400)
            .send(errorBody(400, 'Send {"blocked": true} or {"blocked": false}.'));
        }
        const agent = await agents.setBlocked(
          userOf(request),
          request.params.id,
          change.data.blocked,
        );
        if (agent === undefined) return reply.code(404).send(errorBody(404, 'No such agent.'));
        return autonomousAgentOf(agent);
      },
    );
  };
}
