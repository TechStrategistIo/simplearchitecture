import { z } from 'zod';
import { OidcTokenRefused } from '../auth/oidc.js';

/**
 * The app's read of Microsoft Graph for autonomous agents: whether an agent's service principal
 * still exists and is enabled, and which of the app's own app roles it is assigned. The app
 * reaches Graph with its own client credentials grant (OIDC_CLIENT_SECRET or the federated
 * credential), which needs the Application.Read.All application permission with admin consent.
 * Nothing else is read, and nothing is written.
 */

/** Microsoft Graph's address for each Entra ID cloud, by the sign-in host of its issuer. */
const graphHosts: Readonly<Record<string, string>> = {
  'login.microsoftonline.com': 'https://graph.microsoft.com',
  'login.microsoftonline.us': 'https://graph.microsoft.us',
  'login.partner.microsoftonline.cn': 'https://microsoftgraph.chinacloudapi.cn',
};

const tenantIssuerPath = /^\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/v2\.0$/i;

/**
 * Microsoft Graph's address when the issuer is one tenant's Entra ID v2.0 issuer
 * (`https://login.microsoftonline.com/<tenant id>/v2.0`, or a national cloud's); undefined for
 * any other provider, where autonomous agents aren't accepted.
 */
export function graphBaseFor(issuer: string): string | undefined {
  if (!URL.canParse(issuer)) return undefined;
  const url = new URL(issuer);
  if (url.protocol !== 'https:' || url.search !== '' || url.hash !== '') return undefined;
  if (!tenantIssuerPath.test(url.pathname)) return undefined;
  return Object.hasOwn(graphHosts, url.host) ? graphHosts[url.host] : undefined;
}

/** The scope of the app's own token for Graph: its application permissions there. */
export function graphScope(graphBase: string): string {
  return `${graphBase}/.default`;
}

/** Graph can't answer just now, or refuses the app. `reason` is a code for the log, never a token. */
export class GraphUnavailable extends Error {
  override name = 'GraphUnavailable';
  constructor(readonly reason: string) {
    super(`Microsoft Graph is unavailable: ${reason}`);
  }
}

/** An agent as Graph shows it. `roleValues`: the values of its enabled app roles on this app. */
export type GraphAgent =
  | { kind: 'deleted' }
  | {
      kind: 'found';
      displayName: string;
      appId: string;
      enabled: boolean;
      roleValues: string[];
    };

/** The app's own token for Graph. Throws when the provider can't give one. */
export type GraphToken = () => Promise<{ accessToken: string; expiresIn?: number }>;

export interface EntraGraphOptions {
  /** Graph's address, e.g. https://graph.microsoft.com (see graphBaseFor). */
  graphBase: string;
  /** The app's own client id (OIDC_CLIENT_ID): its service principal holds the app roles. */
  clientId: string;
  token: GraphToken;
  /** Tests: a fake Graph. */
  fetch?: typeof fetch;
  now?: () => number;
}

/** The app's token is renewed this long before it expires. */
export const graphTokenRenewMs = 5 * 60_000;
/** The app's own app roles are read again when this much older (as an agent is checked). */
export const appRolesMaxAgeMs = 60_000;
const requestTimeoutMs = 10_000;
/** Pages of an agent's app role assignments read at most (Graph gives 100 a page). */
const maxPages = 10;

const guid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

const ownPrincipalSchema = z.object({
  id: guid,
  appRoles: z
    .array(
      z.object({
        id: guid,
        isEnabled: z.boolean().optional(),
        value: z.string().nullable().optional(),
        allowedMemberTypes: z.array(z.string()).optional(),
      }),
    )
    .default([]),
});

const agentPrincipalSchema = z.object({
  id: guid,
  appId: guid,
  displayName: z.string().nullable().optional(),
  accountEnabled: z.boolean().nullable().optional(),
});

const assignmentsSchema = z.object({
  value: z.array(z.object({ appRoleId: guid, resourceId: guid })),
  '@odata.nextLink': z.string().optional(),
});

export class EntraGraph {
  readonly #base: string;
  readonly #clientId: string;
  readonly #token: GraphToken;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #cachedToken: { token: string; renewAt: number } | undefined;
  #pendingToken: Promise<string> | undefined;
  #ownRoles: { at: number; principalId: string; values: Map<string, string> } | undefined;

  constructor(options: EntraGraphOptions) {
    this.#base = options.graphBase.replace(/\/$/, '');
    this.#clientId = options.clientId;
    this.#token = options.token;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
  }

  /**
   * The agent with this object id: deleted (Graph answers 404), or its name, app id, whether it
   * is enabled and the values of the app's enabled app roles it is assigned. Throws
   * GraphUnavailable when Graph can't be asked or refuses the app.
   */
  async agent(objectId: string): Promise<GraphAgent> {
    if (!guid.safeParse(objectId).success) return { kind: 'deleted' };
    const principal = await this.#get(
      `/v1.0/servicePrincipals/${objectId}?$select=id,appId,displayName,accountEnabled`,
      agentPrincipalSchema,
      true,
    );
    if (principal === undefined) return { kind: 'deleted' };
    const own = await this.#ownAppRoles();
    const values = new Set<string>();
    let next: string | undefined =
      `/v1.0/servicePrincipals/${objectId}/appRoleAssignments?$select=appRoleId,resourceId`;
    for (let page = 0; next !== undefined; page += 1) {
      if (page === maxPages) throw new GraphUnavailable('TOO_MANY_ASSIGNMENTS');
      const assignments = await this.#get(next, assignmentsSchema, true);
      // The agent was deleted between the two reads.
      if (assignments === undefined) return { kind: 'deleted' };
      for (const assignment of assignments.value) {
        if (assignment.resourceId.toLowerCase() !== own.principalId.toLowerCase()) continue;
        const value = own.values.get(assignment.appRoleId.toLowerCase());
        if (value !== undefined) values.add(value);
      }
      next = this.#nextPage(assignments['@odata.nextLink']);
    }
    return {
      kind: 'found',
      displayName: principal.displayName ?? '',
      appId: principal.appId,
      // Graph leaves accountEnabled out only for objects where it doesn't apply: not enabled.
      enabled: principal.accountEnabled === true,
      roleValues: [...values],
    };
  }

  /**
   * The app's own service principal and its enabled app roles that applications can be assigned
   * (id to value), read again when older than appRolesMaxAgeMs: an app role disabled at Entra
   * stops counting within a minute.
   */
  async #ownAppRoles(): Promise<{ principalId: string; values: Map<string, string> }> {
    const at = this.#now();
    if (this.#ownRoles !== undefined && at - this.#ownRoles.at < appRolesMaxAgeMs) {
      return this.#ownRoles;
    }
    const own = await this.#get(
      `/v1.0/servicePrincipals(appId='${encodeURIComponent(this.#clientId)}')?$select=id,appRoles`,
      ownPrincipalSchema,
      true,
    );
    // The app's own registration has no service principal in the tenant: nothing to read roles
    // from. A setting, not an outage, but it fails closed the same way.
    if (own === undefined) throw new GraphUnavailable('NO_APP_SERVICE_PRINCIPAL');
    const values = new Map<string, string>();
    for (const role of own.appRoles) {
      const forApps =
        role.allowedMemberTypes === undefined || role.allowedMemberTypes.includes('Application');
      if (role.isEnabled === false || !forApps || typeof role.value !== 'string') continue;
      values.set(role.id.toLowerCase(), role.value);
    }
    this.#ownRoles = { at, principalId: own.id, values };
    return this.#ownRoles;
  }

  /** A next page's address, only on Graph itself: as a path on #base. */
  #nextPage(link: string | undefined): string | undefined {
    if (link === undefined) return undefined;
    if (!URL.canParse(link)) throw new GraphUnavailable('BAD_RESPONSE');
    const url = new URL(link);
    if (url.origin !== new URL(this.#base).origin) throw new GraphUnavailable('BAD_RESPONSE');
    return `${url.pathname}${url.search}`;
  }

  /** A GET on Graph, its body checked against `schema`. Undefined on 404 when `notFoundOk`. */
  async #get<T>(path: string, schema: z.ZodType<T>, notFoundOk: boolean): Promise<T | undefined> {
    const token = await this.#appToken();
    let response: Response;
    try {
      response = await this.#fetch(`${this.#base}${path}`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch {
      throw new GraphUnavailable('UNREACHABLE');
    }
    if (response.status === 404 && notFoundOk) {
      await response.body?.cancel();
      return undefined;
    }
    if (!response.ok) {
      await response.body?.cancel();
      // A token Graph refuses is asked for again next time (it may have been revoked).
      if (response.status === 401) this.#cachedToken = undefined;
      throw new GraphUnavailable(`HTTP_${String(response.status)}`);
    }
    const body: unknown = await response.json().catch(() => undefined);
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new GraphUnavailable('BAD_RESPONSE');
    return parsed.data;
  }

  /** The app's own token for Graph, kept until shortly before it expires; one request at a time. */
  #appToken(): Promise<string> {
    const current = this.#cachedToken;
    if (current !== undefined && this.#now() < current.renewAt) {
      return Promise.resolve(current.token);
    }
    this.#pendingToken ??= this.#requestToken().finally(() => {
      this.#pendingToken = undefined;
    });
    return this.#pendingToken;
  }

  async #requestToken(): Promise<string> {
    let result: Awaited<ReturnType<GraphToken>>;
    try {
      result = await this.#token();
    } catch (error) {
      throw new GraphUnavailable(
        error instanceof OidcTokenRefused ? `TOKEN_REFUSED_${error.code}` : 'TOKEN_UNAVAILABLE',
      );
    }
    const lifetimeMs = (result.expiresIn ?? 0) * 1_000;
    // Without a usable lifetime the token isn't kept: the next check asks again.
    this.#cachedToken =
      lifetimeMs > graphTokenRenewMs
        ? { token: result.accessToken, renewAt: this.#now() + lifetimeMs - graphTokenRenewMs }
        : undefined;
    return result.accessToken;
  }
}
