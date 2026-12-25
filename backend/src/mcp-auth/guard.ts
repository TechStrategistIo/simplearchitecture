import { spacesForRoles } from '@simplearchitecture/shared';
import type { FastifyReply, FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import { RateLimiter } from '../rate-limit.js';
import type { AgentService, AgentTokenCheck } from './agent-service.js';
import type { AccessTokenCheck, OAuthService } from './oauth-service.js';
import { isSecretOf } from './rules.js';

/**
 * Unrecognised tokens per client address per minute; past it, 429. A token the app issued that
 * has expired doesn't count: agents send those every hour before refreshing.
 */
export const refusedTokensPerMinute = 300;

/**
 * The access check on the MCP endpoint: bearer tokens only (`Authorization: Bearer`), never the
 * session cookie. The app's own access tokens first; any other token is checked as an autonomous
 * agent's Entra ID token when `agents` accepts them (see agent-service.ts). No token, or one that
 * is unknown, expired, revoked or for another address, or whose connection ended because the
 * user's access changed, or an agent disabled or deleted in Entra: 401 with the challenge that
 * points the client to the protected resource metadata (RFC 9728). A token whose roles don't open
 * Viewing, or an agent an Admin blocked: 403. The access can't be checked at the sign-in provider
 * (or Microsoft Graph) and the last check is too old: 503.
 */
export function mcpTokenGuard(
  service: OAuthService,
  now: () => number,
  agents?: AgentService,
): onRequestAsyncHookHandler {
  const refusals = new RateLimiter(refusedTokensPerMinute, 60_000, now);
  const metadata = service.addresses.resourceMetadata;

  const challenge = (reply: FastifyReply, error?: string): FastifyReply =>
    reply
      .code(401)
      .header(
        'www-authenticate',
        error === undefined
          ? `Bearer resource_metadata="${metadata}"`
          : `Bearer error="${error}", resource_metadata="${metadata}"`,
      )
      .send({
        error: error ?? 'unauthorized',
        error_description:
          error === undefined ? 'Sign in required.' : 'The access token is not valid.',
      });

  return async function mcpGuard(request: FastifyRequest, reply: FastifyReply) {
    const header = request.headers.authorization;
    if (header === undefined) return challenge(reply);
    const match = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(header);
    const token = match?.[1];
    let check: AccessTokenCheck | AgentTokenCheck =
      token === undefined ? { kind: 'unknown' } : await service.checkAccessToken(token);
    if (
      check.kind === 'unknown' &&
      token !== undefined &&
      agents !== undefined &&
      !isSecretOf('access', token) &&
      (await agents.enabled())
    ) {
      check = await agents.check(token);
    }
    if (check.kind === 'blocked') {
      request.log.info('mcp access refused: the agent is blocked');
      return reply.code(403).send({
        error: 'forbidden',
        error_description: 'This agent is blocked in SimpleArchitecture. Ask an Admin.',
      });
    }
    if (check.kind === 'unavailable') {
      // Fail closed: the user's access can't be checked at the sign-in provider just now.
      request.log.warn(
        'reason' in check ? { reason: check.reason } : {},
        'mcp access refused: roles not checked, the sign-in provider is unavailable',
      );
      return reply.code(503).header('retry-after', '60').send({
        error: 'temporarily_unavailable',
        error_description: "Your access can't be checked just now. Try again in a minute.",
      });
    }
    if (check.kind === 'ended') {
      request.log.info('mcp access token expired');
      return challenge(reply, 'invalid_token');
    }
    if (check.kind === 'unknown') {
      if (!refusals.allow(request.ip)) {
        request.log.warn('mcp token refusals over the limit');
        return reply.code(429).header('retry-after', '60').send({
          error: 'too_many_requests',
          error_description: 'Too many refused tokens. Wait a minute.',
        });
      }
      request.log.info('mcp access token refused');
      return challenge(reply, 'invalid_token');
    }
    const auth = check.auth;
    if (!spacesForRoles(auth.roles).includes('viewing')) {
      request.log.info({ userId: auth.userId }, 'mcp access refused: no role');
      return reply.code(403).send({
        error: 'forbidden',
        error_description:
          auth.agentId === undefined
            ? 'You need the Viewer role or higher.'
            : 'The agent needs the Viewer or Modeller app role on SimpleArchitecture.',
      });
    }
    request.mcpAuth = auth;
  };
}
