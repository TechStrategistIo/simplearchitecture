import { roles as knownRoles, type Role } from '@simplearchitecture/shared';
import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import type { McpAuth } from '../auth/access.js';
import type { Db } from '../db/db.js';
import {
  AgentStore,
  agentActor,
  agentDisplayName,
  type AgentCheck,
  type StoredAgent,
} from './agent-store.js';
import { GraphUnavailable, type GraphAgent } from './entra-graph.js';
import type { AdminActor, OAuthLog } from './oauth-service.js';
import { agentCheckIntervalMs, oauthSweepIntervalMs, unusedAgentLifetimeMs } from './rules.js';

/**
 * Autonomous AI agents: callers of the MCP endpoint that run without a person signing in, such as
 * a Microsoft Entra Agent ID or another service principal using client credentials. Accepted only
 * when people sign in with Entra ID (see entra-graph.ts graphBaseFor); otherwise their tokens are
 * refused like any token that isn't the app's own.
 *
 * - The token is an access token Entra issued for this app: RS256, signed by a key from the
 *   provider's jwks_uri, `iss` exactly the issuer, `aud` exactly OIDC_CLIENT_ID, `exp` and `nbf`
 *   valid within 60 seconds of skew. It is app-only: no delegated scope, no nonce, and `idtyp` is
 *   `app` (or, without `idtyp`, `sub` equals `oid`), so a person's ID token is never accepted.
 * - The roles are not taken from the token. Microsoft Graph is asked whether the agent still
 *   exists and is enabled, and which of the app's app roles it is assigned, when the agent first
 *   calls and again when the last check is more than agentCheckIntervalMs old: removing its role,
 *   or disabling or deleting it in Entra, stops its calls within a minute. When Graph can't be
 *   asked and a check is due, the call fails closed (503).
 * - An agent gets Viewer or Modeller at most: Admin counts as Modeller.
 * - An Admin can block an agent in the app: its next call is refused (403), whatever Entra says.
 */

/** What an agent's bearer token is: see AgentService.check. */
export type AgentTokenCheck =
  | { kind: 'valid'; auth: McpAuth }
  /** A valid token for an agent that is disabled or deleted in Entra. */
  | { kind: 'ended' }
  /** Not a valid agent token. */
  | { kind: 'unknown' }
  /** Blocked by an Admin. */
  | { kind: 'blocked' }
  /** The token or the agent can't be checked just now (keys or Graph unavailable). */
  | { kind: 'unavailable'; reason: string };

/** The directory the agents are read from (Microsoft Graph, see EntraGraph). */
export interface AgentDirectory {
  /** Throws GraphUnavailable when it can't answer. */
  agent(objectId: string): Promise<GraphAgent>;
}

/** What autonomous agents need from Entra ID. Absent: they aren't accepted. */
export interface EntraAgents {
  /** The issuer exactly as configured (OIDC_ISSUER), which the provider's discovery confirms. */
  issuer: string;
  /** The app's client id (OIDC_CLIENT_ID): the audience of an agent's token. */
  clientId: string;
  /** The address of the provider's signing keys (from discovery). */
  jwksUri: () => Promise<URL>;
  directory: AgentDirectory;
  /** The app role value that gives each role (OIDC_ROLE_*). */
  roleValues: Record<Role, string>;
}

/** An agent's token, at most this long (an Entra access token is a few kilobytes). */
const maxTokenLength = 16 * 1024;
const jwtShape = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
/** Clock skew allowed on `exp` and `nbf`. */
const clockToleranceSeconds = 60;
/** An unknown `kid` reads the keys again at most this often. */
const keysCooldownMs = 60_000;

const guid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

const claimsSchema = z.looseObject({
  aud: z.string(),
  oid: guid,
  sub: z.string().min(1),
  azp: guid,
  idtyp: z.string().optional(),
  scp: z.unknown().optional(),
  nonce: z.unknown().optional(),
});

/**
 * The agent's object id and app id from a verified token, or undefined when it isn't app-only.
 * Entra documents `scp` as absent, empty or `/` on an autonomous agent's token: anything else is
 * a delegated (user) token.
 */
export function appOnlyClaims(
  payload: JWTPayload,
): { objectId: string; appId: string } | undefined {
  const parsed = claimsSchema.safeParse(payload);
  if (!parsed.success) return undefined;
  const claims = parsed.data;
  if (claims.nonce !== undefined) return undefined;
  if (claims.scp !== undefined && claims.scp !== '' && claims.scp !== '/') return undefined;
  if (claims.idtyp !== undefined ? claims.idtyp !== 'app' : claims.sub !== claims.oid) {
    return undefined;
  }
  return { objectId: claims.oid.toLowerCase(), appId: claims.azp.toLowerCase() };
}

/** The roles an agent's app role values give: Viewer and Modeller only (Admin counts as Modeller). */
export function agentRoles(values: readonly string[], roleValues: Record<Role, string>): Role[] {
  const given = new Set(knownRoles.filter((role) => values.includes(roleValues[role])));
  if (given.delete('Admin')) given.add('Modeller');
  return knownRoles.filter((role) => given.has(role));
}

/** A failure to read the keys, not a token that fails its checks. */
function keysUnavailable(error: unknown): boolean {
  if (!(error instanceof errors.JOSEError)) return true;
  return (
    error instanceof errors.JWKSTimeout ||
    error instanceof errors.JWKSInvalid ||
    error.code === 'ERR_JOSE_GENERIC'
  );
}

export class AgentService {
  readonly #store: AgentStore;
  readonly #entra: () => Promise<EntraAgents | undefined>;
  readonly #now: () => number;
  readonly #log: OAuthLog;
  /** The signing keys of each provider in use (it can change while the app runs). */
  readonly #keys = new WeakMap<EntraAgents, Promise<JWTVerifyGetKey>>();
  /** The check at Graph in progress for each agent, in this process: one at a time. */
  readonly #checks = new Map<string, Promise<CheckOutcome>>();
  #timer: NodeJS.Timeout | undefined;

  constructor(options: {
    db: Db;
    /** What agents need from Entra ID while people sign in with it, the same object each time. */
    entra?: () => Promise<EntraAgents | undefined>;
    now?: () => number;
    log: OAuthLog;
  }) {
    this.#store = new AgentStore(options.db);
    this.#entra = options.entra ?? (() => Promise.resolve(undefined));
    this.#now = options.now ?? Date.now;
    this.#log = options.log;
  }

  /** Whether autonomous agents are accepted: people sign in with Entra ID. */
  async enabled(): Promise<boolean> {
    return (await this.#entra()) !== undefined;
  }

  /**
   * Whom a bearer token that isn't the app's own is for: `valid` with the agent's roles (which may
   * open nothing: the guard answers 403), `ended` for an agent disabled or deleted in Entra,
   * `blocked`, `unavailable` when the keys or Graph can't be read, or `unknown`.
   */
  async check(token: string): Promise<AgentTokenCheck> {
    const entra = await this.#entra();
    if (entra === undefined) return { kind: 'unknown' };
    const verified = await this.#verify(entra, token);
    if (verified.kind !== 'verified') return verified;
    const { objectId } = verified;
    const at = this.#now();
    let agent = await this.#store.find(entra.issuer, objectId);
    if (agent?.blockedAt != null) return { kind: 'blocked' };
    if (agent !== undefined && at - agent.checkedAt < agentCheckIntervalMs) {
      await this.#store.touch(agent, at);
    } else {
      const outcome = await this.#checkOnce(entra, objectId, verified.appId);
      if (outcome.kind !== 'checked') return outcome;
      agent = outcome.agent;
      if (agent.blockedAt !== null) return { kind: 'blocked' };
    }
    if (agent.state !== 'enabled') return { kind: 'ended' };
    return {
      kind: 'valid',
      auth: {
        userId: agentActor(agent.objectId),
        userName: agentDisplayName(agent.displayName),
        roles: agent.roles,
        clientId: agent.appId,
        connectionId: agent.id,
        agentId: agent.objectId,
      },
    };
  }

  async #verify(
    entra: EntraAgents,
    token: string,
  ): Promise<
    | { kind: 'verified'; objectId: string; appId: string }
    | { kind: 'unknown' }
    | { kind: 'unavailable'; reason: string }
  > {
    if (token.length > maxTokenLength || !jwtShape.test(token)) return { kind: 'unknown' };
    let keys: JWTVerifyGetKey;
    try {
      keys = await this.#signingKeys(entra);
    } catch {
      this.#log.error(
        { reason: 'DISCOVERY' },
        "mcp agent token not checked: the sign-in provider's keys can't be found",
      );
      return { kind: 'unavailable', reason: 'DISCOVERY' };
    }
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, keys, {
        issuer: entra.issuer,
        audience: entra.clientId,
        algorithms: ['RS256'],
        clockTolerance: clockToleranceSeconds,
        requiredClaims: ['exp', 'nbf'],
      }));
    } catch (error) {
      if (keysUnavailable(error)) {
        this.#log.error(
          { reason: 'KEYS_UNAVAILABLE' },
          "mcp agent token not checked: the sign-in provider's keys can't be read",
        );
        return { kind: 'unavailable', reason: 'KEYS_UNAVAILABLE' };
      }
      return { kind: 'unknown' };
    }
    const claims = appOnlyClaims(payload);
    return claims === undefined ? { kind: 'unknown' } : { kind: 'verified', ...claims };
  }

  /** The provider's keys, read from its jwks_uri and cached; a failed discovery is tried again. */
  #signingKeys(entra: EntraAgents): Promise<JWTVerifyGetKey> {
    const known = this.#keys.get(entra);
    if (known !== undefined) return known;
    const keys = entra
      .jwksUri()
      .then((uri) => createRemoteJWKSet(uri, { cooldownDuration: keysCooldownMs }))
      .catch((error: unknown) => {
        this.#keys.delete(entra);
        throw error;
      });
    this.#keys.set(entra, keys);
    return keys;
  }

  /** One check of an agent at Graph at a time in this process: later calls wait for it. */
  #checkOnce(entra: EntraAgents, objectId: string, appId: string): Promise<CheckOutcome> {
    const key = `${entra.issuer} ${entra.clientId} ${objectId}`;
    const running = this.#checks.get(key);
    if (running !== undefined) return running;
    const check = this.#checkAtGraph(entra, objectId, appId).finally(() => {
      this.#checks.delete(key);
    });
    this.#checks.set(key, check);
    return check;
  }

  /**
   * Reads the agent from Graph and stores what it found. Graph unavailable, or refusing the app:
   * `unavailable` (fail closed), and the log says why. A deleted agent that was never stored is
   * not stored: `ended`.
   */
  async #checkAtGraph(entra: EntraAgents, objectId: string, appId: string): Promise<CheckOutcome> {
    let found: GraphAgent;
    try {
      found = await entra.directory.agent(objectId);
    } catch (error) {
      const reason = error instanceof GraphUnavailable ? error.reason : 'UNKNOWN';
      this.#log.error(
        { objectId, reason },
        `mcp agent calls refused: Microsoft Graph can't be asked (${graphHint(reason)})`,
      );
      return { kind: 'unavailable', reason };
    }
    const at = this.#now();
    const previous = await this.#store.find(entra.issuer, objectId);
    if (found.kind === 'deleted' && previous === undefined) return { kind: 'ended' };
    const check: AgentCheck =
      found.kind === 'deleted'
        ? {
            appId: previous?.appId ?? appId,
            displayName: previous?.displayName ?? '',
            roles: [],
            state: 'deleted',
          }
        : {
            appId: found.appId.toLowerCase(),
            displayName: plainName(found.displayName),
            roles: found.enabled ? agentRoles(found.roleValues, entra.roleValues) : [],
            state: found.enabled ? 'enabled' : 'disabled',
          };
    const { agent, created } = await this.#store.saveCheck(entra.issuer, objectId, check, at);
    const details = { agentId: agent.id, objectId, appId: agent.appId, roles: agent.roles };
    if (created) {
      this.#log.info(
        { audit: 'mcp-agent-first-call', ...details },
        'mcp agent called for the first time',
      );
    } else if (previous !== undefined) {
      if (previous.state !== agent.state) {
        this.#log.info(
          { audit: 'mcp-agent-state-changed', ...details, state: agent.state },
          `mcp agent is ${agent.state} in Entra`,
        );
      } else if (previous.roles.join() !== agent.roles.join()) {
        this.#log.info(
          { audit: 'mcp-agent-roles-changed', ...details },
          'mcp agent roles changed in Entra',
        );
      }
    }
    return { kind: 'checked', agent };
  }

  /** Every agent the app has seen, most recently used first (Admin → Connected apps). */
  async list(): Promise<StoredAgent[]> {
    return this.#store.list();
  }

  /**
   * An Admin blocks or unblocks an agent: a blocked agent's next call is refused. Audited.
   * Undefined when there is no such agent.
   */
  async setBlocked(
    admin: AdminActor,
    agentId: string,
    blocked: boolean,
  ): Promise<StoredAgent | undefined> {
    if (!guid.safeParse(agentId).success) return undefined;
    const result = await this.#store.setBlocked(agentId, blocked, admin, this.#now());
    if (result === undefined) return undefined;
    if (result.changed) {
      this.#log.info(
        {
          audit: blocked ? 'mcp-agent-blocked' : 'mcp-agent-unblocked',
          userId: admin.id,
          agentId,
          objectId: result.agent.objectId,
        },
        blocked ? 'mcp agent blocked by an Admin' : 'mcp agent unblocked by an Admin',
      );
    }
    return result.agent;
  }

  /** Removes unused agents now, and then every `intervalMs` (see sweep). */
  startSweeping(intervalMs: number = oauthSweepIntervalMs): void {
    const run = () => {
      this.sweep().catch((error: unknown) => {
        this.#log.warn({ err: error }, 'unused mcp agents not removed');
      });
    };
    run();
    this.#timer = setInterval(run, intervalMs);
    this.#timer.unref();
  }

  /** Removes agents that aren't blocked and haven't called for 30 days. How many. */
  async sweep(): Promise<number> {
    const removed = await this.#store.sweep(this.#now() - unusedAgentLifetimeMs);
    if (removed > 0) this.#log.info({ agents: removed }, 'unused mcp agents removed');
    return removed;
  }

  close(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }
}

type CheckOutcome =
  | { kind: 'checked'; agent: StoredAgent }
  | { kind: 'ended' }
  | { kind: 'unavailable'; reason: string };

/**
 * A display name as plain text on one line, cut to length: control characters and bidi controls
 * (which could reverse what is shown) become spaces.
 */
function plainName(value: string): string {
  const controls =
    // eslint-disable-next-line no-control-regex -- control characters are what this removes
    /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
  return value.replace(controls, ' ').replace(/\s+/g, ' ').trim().slice(0, 200).trim();
}

/** What to look at for each reason Graph can't be asked. */
function graphHint(reason: string): string {
  if (reason === 'HTTP_401' || reason === 'HTTP_403') {
    return `Graph answered ${reason.slice(5)}: grant the app the Application.Read.All application permission, with admin consent`;
  }
  if (reason.startsWith('TOKEN_REFUSED')) {
    return `the sign-in provider refused the app's own token for Graph: ${reason}`;
  }
  if (reason === 'NO_APP_SERVICE_PRINCIPAL') {
    return "the app's registration has no service principal (enterprise application) in the tenant";
  }
  return reason;
}
