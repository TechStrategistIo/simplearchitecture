import { spacesForRoles, type ApiError, type Role, type Space } from '@simplearchitecture/shared';
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  onRequestAsyncHookHandler,
} from 'fastify';
import type { Session } from './sessions.js';

/**
 * Who may call a route. Every route must declare one (deny by default):
 * - 'public': anyone, signed in or not (health, the /auth endpoints)
 * - 'authenticated': any signed-in user, whatever their roles
 * - { space }: signed-in users whose roles open that space, or any one of several
 * - 'oauth': the OAuth endpoints for AI agents (see mcp-auth/). Agents call them without a
 *   browser, so there is no Origin to check; an Origin that is sent must be the app's own. The
 *   session is loaded when there is one (the browser's sign-in on the authorize page), never
 *   required. Each route checks what it needs.
 * - 'mcp': the MCP endpoint. Only bearer tokens (`Authorization: Bearer`): the app's own access
 *   tokens, or an autonomous agent's Entra ID token (see mcp-auth/agent-service.ts). Never the
 *   session cookie; an Origin that is sent must be the app's own.
 */
export type Access =
  'public' | 'authenticated' | { space: Space | readonly Space[] } | 'oauth' | 'mcp';

/**
 * Who an MCP request is for, from its access token: the user and roles of their sign-in, or an
 * autonomous agent (`agentId` set; see mcp-auth/agent-service.ts).
 */
export interface McpAuth {
  /** The user's id, or `agent:<object id>` for an autonomous agent: never a person's id. */
  userId: string;
  /**
   * The user's display name at sign-in, or the agent's name marked as an agent: the actor of the
   * changes made through MCP.
   */
  userName: string;
  roles: Role[];
  /** The agent's OAuth client id, or an autonomous agent's application (client) id. */
  clientId: string;
  /** The connection, or the autonomous agent's id in the app (Admin → Connected apps). */
  connectionId: string;
  /** Set for an autonomous agent only: its object id in Entra ID. */
  agentId?: string;
}

declare module 'fastify' {
  interface FastifyContextConfig {
    access?: Access;
    /**
     * The route's rate limit (see rate-limit.ts), if it has one. It runs right after the access
     * guard and before the route's own hooks, so a refused request costs little.
     */
    rateLimit?: onRequestAsyncHookHandler;
  }
  interface FastifyRequest {
    /** The live session on non-public routes, or `null` when signed out. Always `null` on public routes. */
    session: Session | null;
    /** On the MCP endpoint only: whom its access token is for. `null` everywhere else. */
    mcpAuth: McpAuth | null;
  }
}

const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

function refuse(reply: FastifyReply, statusCode: 401 | 403, message: string): FastifyReply {
  const body: ApiError = {
    statusCode,
    error: statusCode === 401 ? 'Unauthorized' : 'Forbidden',
    message,
  };
  return reply.code(statusCode).send(body);
}

/** Route guard: 401 when signed out, 403 when the user's roles don't allow the route. */
export function requireAccess(access: Exclude<Access, 'oauth' | 'mcp'>): onRequestAsyncHookHandler {
  return async function accessGuard(request: FastifyRequest, reply: FastifyReply) {
    if (access === 'public') return;
    const session = request.session;
    if (!session) return refuse(reply, 401, 'Sign in required');
    if (access === 'authenticated') return;
    const allowed = spacesForRoles(session.user.roles);
    if ([access.space].flat().some((space) => allowed.includes(space))) return;
    return refuse(reply, 403, 'You do not have access to this resource');
  };
}

/**
 * CSRF defence for state-changing requests: the Origin header must be the web app's origin.
 * SameSite=Lax already keeps the cookie off cross-site POSTs; this also stops other same-site
 * origins (e.g. another localhost port) and requests without an Origin.
 */
export function requireSameOrigin(webOrigin: string): onRequestAsyncHookHandler {
  return async function originCheck(request: FastifyRequest, reply: FastifyReply) {
    if (safeMethods.has(request.method)) return;
    if (request.headers.origin !== webOrigin) {
      request.log.warn({ origin: request.headers.origin }, 'cross-origin request refused');
      return refuse(reply, 403, 'Request origin not allowed');
    }
  };
}

/**
 * For endpoints that agents call without a browser: no Origin is fine, but one that is sent must
 * be the web app's (a page on another site, or DNS rebinding, is refused).
 */
export function refuseForeignOrigin(webOrigin: string): onRequestAsyncHookHandler {
  return async function foreignOriginCheck(request: FastifyRequest, reply: FastifyReply) {
    const origin = request.headers.origin;
    if (origin === undefined || origin === webOrigin) return;
    request.log.warn({ origin }, 'cross-origin request refused');
    return refuse(reply, 403, 'Request origin not allowed');
  };
}

/**
 * Adds the CSRF check and the access guard to every route registered after this call. A route
 * without a `config.access` declaration fails at registration, so nothing is served by accident.
 * `loadSession` runs on non-public routes only, so public requests (e.g. /api/health) never extend
 * a session's idle timeout. The guard comes first, then the route's `config.rateLimit`, then the
 * route's own hooks (body checks), so a blocked request costs nothing. `mcpGuard` checks the access token on 'mcp' routes.
 */
export function enforceAccessOnAllRoutes(
  app: FastifyInstance,
  webOrigin: string,
  loadSession: onRequestAsyncHookHandler,
  mcpGuard: onRequestAsyncHookHandler,
): void {
  const originCheck = requireSameOrigin(webOrigin);
  const foreignOriginCheck = refuseForeignOrigin(webOrigin);
  app.addHook('onRoute', (routeOptions) => {
    const access = routeOptions.config?.access;
    if (access === undefined) {
      throw new Error(
        `Route ${String(routeOptions.method)} ${routeOptions.url} has no access rule (config.access)`,
      );
    }
    const existing = routeOptions.onRequest;
    const own = existing === undefined ? [] : Array.isArray(existing) ? existing : [existing];
    let guards: onRequestAsyncHookHandler[];
    if (access === 'mcp') guards = [foreignOriginCheck, mcpGuard];
    else if (access === 'public') guards = [originCheck];
    else if (access === 'oauth') guards = [foreignOriginCheck, loadSession];
    else guards = [originCheck, loadSession, requireAccess(access)];
    const rateLimit = routeOptions.config?.rateLimit;
    if (rateLimit !== undefined) guards.push(rateLimit);
    // A new array: Fastify copies GET options for the implicit HEAD route, so never mutate.
    routeOptions.onRequest = [...guards, ...own];
  });
}
