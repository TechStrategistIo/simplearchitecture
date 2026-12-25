import { describe, expect, it } from 'vitest';
import { OidcTokenRefused } from '../src/auth/oidc.js';
import { agentRoles, appOnlyClaims } from '../src/mcp-auth/agent-service.js';
import {
  EntraGraph,
  GraphUnavailable,
  graphBaseFor,
  graphScope,
  graphTokenRenewMs,
} from '../src/mcp-auth/entra-graph.js';

/** The pieces of autonomous agents that need no app: Graph's address, the reads, the rules. Made-up ids only. */

const tenant = '0f0f0f0f-0000-4000-8000-000000000001';
const appClientId = '11111111-2222-3333-4444-555555555555';
const ownPrincipal = 'a0a0a0a0-0000-4000-8000-000000000001';
const viewerRole = 'b1b1b1b1-0000-4000-8000-000000000001';
const disabledRole = 'b1b1b1b1-0000-4000-8000-000000000002';
const agentOid = 'd3d3d3d3-0000-4000-8000-000000000001';
const agentApp = 'e4e4e4e4-0000-4000-8000-000000000001';
const roleValues = { Admin: 'Admin', Modeller: 'Modeller', Viewer: 'Viewer' } as const;

describe("Microsoft Graph's address", () => {
  it.each([
    [`https://login.microsoftonline.com/${tenant}/v2.0`, 'https://graph.microsoft.com'],
    [`https://login.microsoftonline.us/${tenant}/v2.0`, 'https://graph.microsoft.us'],
    [
      `https://login.partner.microsoftonline.cn/${tenant}/v2.0`,
      'https://microsoftgraph.chinacloudapi.cn',
    ],
  ])('follows from the Entra ID issuer %s', (issuer, graph) => {
    expect(graphBaseFor(issuer)).toBe(graph);
    expect(graphScope(graph)).toBe(`${graph}/.default`);
  });

  it.each([
    'https://login.microsoftonline.com/common/v2.0',
    'https://login.microsoftonline.com/organizations/v2.0',
    `https://login.microsoftonline.com/${tenant}/`,
    `https://login.microsoftonline.com/${tenant}/v2.0/extra`,
    `https://sts.windows.net/${tenant}/`,
    `http://login.microsoftonline.com/${tenant}/v2.0`,
    `https://login.microsoftonline.com.example.test/${tenant}/v2.0`,
    `https://idp.example.test/${tenant}/v2.0`,
    'https://idp.example.test/tenant-a',
    'not a url',
  ])('is none for %s: no agents', (issuer) => {
    expect(graphBaseFor(issuer)).toBeUndefined();
  });
});

describe('the roles an agent gets', () => {
  it('gives Viewer and Modeller, and nothing for Admin', () => {
    expect(agentRoles(['Viewer'], roleValues)).toEqual(['Viewer']);
    expect(agentRoles(['Modeller', 'Viewer'], roleValues)).toEqual(['Modeller', 'Viewer']);
    expect(agentRoles(['Admin'], roleValues)).toEqual([]);
    expect(agentRoles(['Admin', 'Viewer'], roleValues)).toEqual(['Viewer']);
    expect(agentRoles(['Admin', 'Modeller'], roleValues)).toEqual(['Modeller']);
    expect(agentRoles(['viewer', 'Other'], roleValues)).toEqual([]);
  });

  it('follows the configured role values', () => {
    const named = { Admin: 'SA.Admin', Modeller: 'SA.Modeller', Viewer: 'SA.Viewer' };
    expect(agentRoles(['SA.Viewer', 'Viewer'], named)).toEqual(['Viewer']);
  });
});

describe('an app-only token', () => {
  const base = { aud: appClientId, oid: agentOid, sub: agentOid, azp: agentApp, idtyp: 'app' };

  it('names the agent', () => {
    expect(appOnlyClaims(base)).toEqual({ objectId: agentOid, appId: agentApp });
  });

  it.each([
    ['scp', { scp: 'Models.Read' }],
    ['a nonce', { nonce: 'n' }],
    ['idtyp user', { idtyp: 'user' }],
    ['no idtyp and another sub', { idtyp: undefined, sub: 'pairwise' }],
    ['an oid that is no GUID', { oid: 'made-up', sub: 'made-up' }],
    ['an aud list', { aud: [appClientId] }],
  ])('is refused with %s', (_name, change) => {
    expect(appOnlyClaims({ ...base, ...change })).toBeUndefined();
  });
});

interface Served {
  status?: number;
  body?: unknown;
}

/** A fake Graph answering by path (and query), recording each call and its token. */
function fakeGraph(routes: Record<string, Served | (() => Served)>) {
  const calls: { path: string; token: string | null }[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const path = decodeURIComponent(`${url.pathname}${url.search}`);
    calls.push({ path, token: new Headers(init?.headers).get('authorization') });
    const route = routes[path];
    const served = typeof route === 'function' ? route() : route;
    if (served === undefined) return Promise.resolve(new Response('{}', { status: 404 }));
    return Promise.resolve(
      new Response(JSON.stringify(served.body ?? {}), { status: served.status ?? 200 }),
    );
  };
  return { fetch, calls };
}

const ownPath = `/v1.0/servicePrincipals(appId='${appClientId}')?$select=id,appRoles`;
const agentPath = `/v1.0/servicePrincipals/${agentOid}?$select=id,appId,displayName,accountEnabled`;
const assignmentsPath = `/v1.0/servicePrincipals/${agentOid}/appRoleAssignments?$select=appRoleId,resourceId`;

const ownBody = {
  id: ownPrincipal,
  appRoles: [
    { id: viewerRole, value: 'Viewer', isEnabled: true, allowedMemberTypes: ['Application'] },
    { id: disabledRole, value: 'Modeller', isEnabled: false, allowedMemberTypes: ['Application'] },
  ],
};

function graphWith(
  routes: Record<string, Served | (() => Served)>,
  token: () => Promise<{ accessToken: string; expiresIn?: number }> = () =>
    Promise.resolve({ accessToken: 'made-up-graph-token', expiresIn: 3600 }),
  now: () => number = Date.now,
) {
  const fake = fakeGraph(routes);
  const graph = new EntraGraph({
    graphBase: 'https://graph.example.test',
    clientId: appClientId,
    token,
    fetch: fake.fetch,
    now,
  });
  return { graph, calls: fake.calls };
}

describe('reading an agent from Graph', () => {
  it('reads its name, state and enabled app roles on this app only, across pages', async () => {
    const { graph, calls } = graphWith({
      [ownPath]: { body: ownBody },
      [agentPath]: {
        body: { id: agentOid, appId: agentApp, displayName: 'Made-up Agent', accountEnabled: true },
      },
      [assignmentsPath]: {
        body: {
          value: [{ appRoleId: disabledRole, resourceId: ownPrincipal }],
          '@odata.nextLink': `https://graph.example.test/v1.0/servicePrincipals/${agentOid}/appRoleAssignments?$skiptoken=next`,
        },
      },
      [`/v1.0/servicePrincipals/${agentOid}/appRoleAssignments?$skiptoken=next`]: {
        body: {
          value: [
            { appRoleId: viewerRole, resourceId: ownPrincipal },
            { appRoleId: viewerRole, resourceId: 'c2c2c2c2-0000-4000-8000-000000000001' },
          ],
        },
      },
    });
    expect(await graph.agent(agentOid)).toEqual({
      kind: 'found',
      displayName: 'Made-up Agent',
      appId: agentApp,
      enabled: true,
      roleValues: ['Viewer'],
    });
    expect(calls.every((call) => call.token === 'Bearer made-up-graph-token')).toBe(true);
  });

  it('answers deleted on 404, and for an id that is no GUID without asking', async () => {
    const { graph, calls } = graphWith({ [ownPath]: { body: ownBody } });
    expect(await graph.agent(agentOid)).toEqual({ kind: 'deleted' });
    expect(await graph.agent('../users')).toEqual({ kind: 'deleted' });
    expect(calls.map((call) => call.path)).toEqual([agentPath]);
  });

  it('treats a missing accountEnabled as not enabled', async () => {
    const { graph } = graphWith({
      [ownPath]: { body: ownBody },
      [agentPath]: { body: { id: agentOid, appId: agentApp, displayName: null } },
      [assignmentsPath]: { body: { value: [] } },
    });
    expect(await graph.agent(agentOid)).toMatchObject({ enabled: false, displayName: '' });
  });

  it('refuses a next page on another host', async () => {
    const { graph } = graphWith({
      [ownPath]: { body: ownBody },
      [agentPath]: { body: { id: agentOid, appId: agentApp, accountEnabled: true } },
      [assignmentsPath]: {
        body: { value: [], '@odata.nextLink': 'https://elsewhere.example.test/next' },
      },
    });
    await expect(graph.agent(agentOid)).rejects.toThrow(GraphUnavailable);
  });

  it.each([
    [403, 'HTTP_403'],
    [401, 'HTTP_401'],
    [500, 'HTTP_500'],
  ])('is unavailable when Graph answers %i', async (status, reason) => {
    const { graph } = graphWith({ [agentPath]: { status } });
    await expect(graph.agent(agentOid)).rejects.toMatchObject({ reason });
  });

  it('is unavailable on a body of the wrong shape, or without its own service principal', async () => {
    const wrong = graphWith({ [agentPath]: { body: { id: 'not a guid' } } });
    await expect(wrong.graph.agent(agentOid)).rejects.toMatchObject({ reason: 'BAD_RESPONSE' });
    const noOwn = graphWith({
      [agentPath]: { body: { id: agentOid, appId: agentApp, accountEnabled: true } },
    });
    await expect(noOwn.graph.agent(agentOid)).rejects.toMatchObject({
      reason: 'NO_APP_SERVICE_PRINCIPAL',
    });
  });

  it('names the refusal when the provider refuses the app its token', async () => {
    const { graph } = graphWith({}, () => Promise.reject(new OidcTokenRefused('invalid_client')));
    await expect(graph.agent(agentOid)).rejects.toMatchObject({
      reason: 'TOKEN_REFUSED_invalid_client',
    });
  });

  it("keeps the app's token until shortly before it expires, and asks again after a 401", async () => {
    let time = 0;
    let issued = 0;
    let status = 200;
    const { graph } = graphWith(
      {
        [ownPath]: { body: ownBody },
        [agentPath]: () => ({
          status,
          body: { id: agentOid, appId: agentApp, accountEnabled: true },
        }),
        [assignmentsPath]: { body: { value: [] } },
      },
      () => {
        issued += 1;
        return Promise.resolve({ accessToken: `token-${String(issued)}`, expiresIn: 3600 });
      },
      () => time,
    );
    await graph.agent(agentOid);
    await graph.agent(agentOid);
    expect(issued).toBe(1);
    time += 3_600_000 - graphTokenRenewMs;
    await graph.agent(agentOid);
    expect(issued).toBe(2);
    status = 401;
    await expect(graph.agent(agentOid)).rejects.toMatchObject({ reason: 'HTTP_401' });
    status = 200;
    await graph.agent(agentOid);
    expect(issued).toBe(3);
  });

  it('reads its own app roles again after a minute', async () => {
    let time = 0;
    const { graph, calls } = graphWith(
      {
        [ownPath]: { body: ownBody },
        [agentPath]: { body: { id: agentOid, appId: agentApp, accountEnabled: true } },
        [assignmentsPath]: { body: { value: [] } },
      },
      undefined,
      () => time,
    );
    await graph.agent(agentOid);
    await graph.agent(agentOid);
    expect(calls.filter((call) => call.path === ownPath)).toHaveLength(1);
    time += 60_000;
    await graph.agent(agentOid);
    expect(calls.filter((call) => call.path === ownPath)).toHaveLength(2);
  });
});
