import type { AutonomousAgent, AutonomousAgentList, JgfDocument } from '@simplearchitecture/shared';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { generateKeyPair, importJWK, SignJWT, type CryptoKey, type JWK } from 'jose';
import type { OAuth2Server } from 'oauth2-mock-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseService } from '../src/db/service.js';
import { AgentService } from '../src/mcp-auth/agent-service.js';
import { PostgresModelStore } from '../src/storage/postgres-model-store.js';
import {
  buildTestApp,
  captureLogs,
  clientId,
  idpOptions,
  signIn,
  startMockIdp,
  webOrigin,
  withClaims,
} from './helpers.js';
import { callTool, mcp } from './mcp-helpers.js';
import { createTestDb, resetTestDb, testConnection, type TestDb } from './pglite.js';

/**
 * Autonomous agents end to end: tokens signed with the mock provider's locally generated key
 * (served from its JWKS), and a fake Microsoft Graph. No real tenant is ever contacted; every
 * name and id is made up.
 */

const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const graphBase = 'https://graph.example.test';
const ownPrincipal = 'a0a0a0a0-0000-4000-8000-000000000001';
const viewerRole = 'b1b1b1b1-0000-4000-8000-000000000001';
const modellerRole = 'b1b1b1b1-0000-4000-8000-000000000002';
const adminRole = 'b1b1b1b1-0000-4000-8000-000000000003';
const usersOnlyRole = 'b1b1b1b1-0000-4000-8000-000000000004';
const otherResource = 'c2c2c2c2-0000-4000-8000-000000000001';
const agentOid = 'd3d3d3d3-0000-4000-8000-000000000001';
const agentApp = 'e4e4e4e4-0000-4000-8000-000000000001';

const garden: JgfDocument = {
  graph: {
    label: 'Made-up greenhouse',
    nodes: { pot: { label: 'Clay pot', metadata: { type: 'Application' } } },
    edges: [],
  },
};

interface FakeAgent {
  displayName: string;
  appId: string;
  enabled: boolean;
  /** App role ids assigned on the app's own service principal. */
  roles: string[];
}

/** A fake Graph: the app's own service principal, and the agents in `agents`. */
const graph = {
  agents: new Map<string, FakeAgent>(),
  /** Network failure. */
  down: false,
  /** Any other status answers every call with it. */
  status: 200,
  calls: [] as string[],
  tokens: [] as string[],
};

/** The made-up agent as the fake Graph has it now. */
function potting(): FakeAgent {
  const agent = graph.agents.get(agentOid);
  if (agent === undefined) throw new Error('no agent');
  return agent;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const graphFetch: typeof fetch = (input) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const path = decodeURIComponent(url.pathname);
  graph.calls.push(path);
  if (graph.down) return Promise.reject(new TypeError('fetch failed'));
  if (graph.status !== 200) return Promise.resolve(json({ error: {} }, graph.status));
  if (path === `/v1.0/servicePrincipals(appId='${clientId}')`) {
    return Promise.resolve(
      json({
        id: ownPrincipal,
        appRoles: [
          { id: viewerRole, value: 'Viewer', isEnabled: true, allowedMemberTypes: ['Application'] },
          {
            id: modellerRole,
            value: 'Modeller',
            isEnabled: true,
            allowedMemberTypes: ['User', 'Application'],
          },
          { id: adminRole, value: 'Admin', isEnabled: true, allowedMemberTypes: ['Application'] },
          { id: usersOnlyRole, value: 'Modeller', isEnabled: true, allowedMemberTypes: ['User'] },
        ],
      }),
    );
  }
  const match = /^\/v1\.0\/servicePrincipals\/([^/]+)(\/appRoleAssignments)?$/.exec(path);
  const agent = match?.[1] === undefined ? undefined : graph.agents.get(match[1]);
  if (agent === undefined) return Promise.resolve(json({ error: {} }, 404));
  if (match?.[2] === undefined) {
    return Promise.resolve(
      json({
        id: match?.[1],
        appId: agent.appId,
        displayName: agent.displayName,
        accountEnabled: agent.enabled,
      }),
    );
  }
  return Promise.resolve(
    json({
      value: [
        ...agent.roles.map((appRoleId) => ({ appRoleId, resourceId: ownPrincipal })),
        // An assignment on another app: never counts.
        { appRoleId: modellerRole, resourceId: otherResource },
      ],
    }),
  );
};

let db: TestDb;
let idp: OAuth2Server;
let issuer: string;
let signingKey: CryptoKey;
let kid: string;
let app: FastifyInstance | undefined;
let time: number;
let modelId: string;

beforeAll(async () => {
  db = await createTestDb();
  idp = await startMockIdp();
  if (idp.issuer.url === undefined) throw new Error('mock IdP not started');
  issuer = idp.issuer.url;
  // The provider's own key (generated in startMockIdp), which its JWKS serves.
  const [jwk] = idp.issuer.keys.toJSON(true) as (JWK & { kid: string })[];
  if (jwk === undefined) throw new Error('no key');
  kid = jwk.kid;
  signingKey = (await importJWK(jwk, 'RS256')) as CryptoKey;
});

afterAll(async () => {
  await idp.stop();
  await db.close();
});

beforeEach(async () => {
  await resetTestDb(db);
  time = Date.now();
  graph.agents.clear();
  graph.down = false;
  graph.status = 200;
  graph.calls = [];
  graph.agents.set(agentOid, {
    displayName: 'Made-up Potting Agent',
    appId: agentApp,
    enabled: true,
    roles: [viewerRole],
  });
  const store = await PostgresModelStore.open(db, { log: { warn: () => undefined } });
  modelId = (await store.save(garden, { id: 'oid-seed', name: 'Made-up Seeder' })).id;
});

afterEach(async () => {
  idp.service.removeAllListeners('beforeTokenSigning');
  idp.service.removeAllListeners('beforeResponse');
  await app?.close();
  app = undefined;
});

async function start(
  options: { graph?: boolean; logLevel?: 'silent' | 'trace' } = {},
): Promise<FastifyInstance> {
  app = await buildTestApp(
    { LOG_LEVEL: options.logLevel ?? 'silent' },
    idpOptions(idp, {
      database: DatabaseService.using(db, testConnection, silent),
      now: () => time,
      ...(options.graph === false ? {} : { graphBase, graphFetch }),
    }),
  );
  return app;
}

const seconds = () => Math.floor(Date.now() / 1000);

/** An app-only token as Entra issues one to an agent, with `claims` changed (undefined removes). */
async function agentToken(
  claims: Record<string, unknown> = {},
  key: CryptoKey = signingKey,
): Promise<string> {
  const payload: Record<string, unknown> = {
    iss: issuer,
    aud: clientId,
    iat: seconds(),
    nbf: seconds(),
    exp: seconds() + 3600,
    oid: agentOid,
    sub: agentOid,
    azp: agentApp,
    azpacr: '2',
    idtyp: 'app',
    tid: 'f5f5f5f5-0000-4000-8000-000000000001',
    ver: '2.0',
    ...claims,
  };
  for (const [name, value] of Object.entries(payload)) {
    if (value === undefined) Reflect.deleteProperty(payload, name);
  }
  return new SignJWT(payload).setProtectedHeader({ alg: 'RS256', kid, typ: 'JWT' }).sign(key);
}

const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

const listModels = (target: FastifyInstance, token: string) =>
  mcp(target, token, 'tools/call', { name: 'list_models', arguments: {} });

const toolNames = async (target: FastifyInstance, token: string) => {
  const res = await mcp(target, token, 'tools/list');
  expect(res.statusCode, res.body).toBe(200);
  return res.json<{ result: { tools: { name: string }[] } }>().result.tools.map((t) => t.name);
};

const expectInvalidToken = (res: LightMyRequestResponse) => {
  expect(res.statusCode, res.body).toBe(401);
  expect(res.headers['www-authenticate']).toContain('error="invalid_token"');
};

async function adminSession(target: FastifyInstance, roles = ['Admin']): Promise<string> {
  withClaims(idp, { roles, oid: 'made-up-admin', name: 'Made-up Admin' });
  const { sessionCookie } = await signIn(target);
  idp.service.removeAllListeners('beforeTokenSigning');
  expect(sessionCookie).not.toBe('');
  return sessionCookie;
}

const listAgents = (target: FastifyInstance, cookie: string) =>
  target.inject({ method: 'GET', url: '/api/admin/autonomous-agents', headers: { cookie } });

const setBlocked = (target: FastifyInstance, cookie: string, id: string, body: unknown) =>
  target.inject({
    method: 'POST',
    url: `/api/admin/autonomous-agents/${id}`,
    headers: { cookie, origin: webOrigin, 'content-type': 'application/json' },
    payload: JSON.stringify(body),
  });

describe('an agent with a valid app-only token', () => {
  it('reads the models with the Viewer app role, and only reads', async () => {
    const target = await start();
    const token = await agentToken();
    const result = await callTool(target, token, 'list_models');
    expect(result.isError).toBe(false);
    expect(JSON.stringify(result.value)).toContain(modelId);
    const names = await toolNames(target, token);
    expect(names).toContain('list_models');
    expect(names).not.toContain('create_element');
    const write = await mcp(target, token, 'tools/call', {
      name: 'create_element',
      arguments: { model_id: modelId, type: 'Application', name: 'Seed tray' },
    });
    expect(write.json<{ error?: { message: string } }>().error?.message).toContain('not found');
    expect(await db.query("select id from audit where action = 'element-added'")).toEqual([]);
  });

  it('changes the model with the Modeller app role, as the actor itself', async () => {
    graph.agents.set(agentOid, { ...potting(), roles: [modellerRole] });
    const target = await start();
    const token = await agentToken();
    const created = await callTool(target, token, 'create_element', {
      model_id: modelId,
      type: 'Application',
      name: 'Seed tray',
    });
    expect(created.isError, created.text).toBe(false);
    const [row] = await db.query<{ user_id: string; user_name: string; details: unknown }>(
      "select user_id, user_name, details from audit where action = 'element-added'",
    );
    expect(row?.user_id).toBe(`agent:${agentOid}`);
    expect(row?.user_name).toBe('Made-up Potting Agent (agent)');
    expect(row?.details).toMatchObject({
      via: { kind: 'mcp-agent', agentId: agentOid, appId: agentApp },
    });
  });

  it('gets nothing from the Admin app role: 403, as with no role', async () => {
    graph.agents.set(agentOid, { ...potting(), roles: [adminRole] });
    const target = await start();
    const token = await agentToken();
    for (const res of [
      await listModels(target, token),
      await mcp(target, token, 'tools/call', { name: 'get_logs', arguments: {} }),
    ]) {
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json<{ error_description: string }>().error_description).toBe(
        'The agent needs the Viewer or Modeller app role on SimpleArchitecture.',
      );
    }
    const [row] = await db.query<{ roles: unknown }>('select roles from mcp_agents');
    expect(row?.roles).toEqual([]);
  });

  it('gets only the read tools with the Admin and Viewer app roles', async () => {
    graph.agents.set(agentOid, { ...potting(), roles: [adminRole, viewerRole] });
    const target = await start();
    const names = await toolNames(target, await agentToken());
    expect(names).toContain('list_models');
    expect(names).not.toContain('create_element');
    expect(names).not.toContain('get_logs');
  });

  it('gets nothing from an Admin role stored for it either', async () => {
    const target = await start();
    const token = await agentToken();
    expect((await listModels(target, token)).statusCode).toBe(200);
    await db.query(`update mcp_agents set roles = '["Admin"]'::jsonb`);
    expect((await listModels(target, token)).statusCode).toBe(403);
  });

  it("ignores roles in the token, other apps' roles, and app roles not for applications", async () => {
    graph.agents.set(agentOid, { ...potting(), roles: [usersOnlyRole] });
    const target = await start();
    const res = await listModels(target, await agentToken({ roles: ['Viewer', 'Modeller'] }));
    expect(res.statusCode).toBe(403);
    expect(res.json<{ error: string }>().error).toBe('forbidden');
  });

  it('keeps its name from Entra ID as plain text on one line', async () => {
    graph.agents.set(agentOid, { ...potting(), displayName: ' Made-up\u202eTray\nAgent ' });
    const target = await start();
    expect((await listModels(target, await agentToken())).statusCode).toBe(200);
    const [row] = await db.query<{ display_name: string }>('select display_name from mcp_agents');
    expect(row?.display_name).toBe('Made-up Tray Agent');
  });

  it('records its first call once, in the audit log', async () => {
    const target = await start();
    const token = await agentToken();
    expect((await listModels(target, token)).statusCode).toBe(200);
    time += 61_000;
    expect((await listModels(target, token)).statusCode).toBe(200);
    const rows = await db.query<{ user_id: string; user_name: string }>(
      "select user_id, user_name from audit where action = 'mcp-agent-first-call'",
    );
    expect(rows).toEqual([
      { user_id: `agent:${agentOid}`, user_name: 'Made-up Potting Agent (agent)' },
    ]);
  });
});

describe('a token that is refused (401)', () => {
  const cases: [string, () => Promise<string>][] = [
    ['the wrong issuer', () => agentToken({ iss: 'https://idp.example.test/tenant-b/v2.0' })],
    ['the wrong audience', () => agentToken({ aud: 'f6f6f6f6-0000-4000-8000-000000000001' })],
    ['an audience list', () => agentToken({ aud: [clientId] })],
    ['an expired token', () => agentToken({ exp: seconds() - 120 })],
    ['a token not yet valid', () => agentToken({ nbf: seconds() + 120 })],
    ['no nbf', () => agentToken({ nbf: undefined })],
    [
      'a bad signature',
      async () => {
        const other = await generateKeyPair('RS256');
        return agentToken({}, other.privateKey);
      },
    ],
    [
      'alg none',
      async () => {
        const [, payload] = (await agentToken()).split('.');
        return `${base64url({ alg: 'none', typ: 'JWT' })}.${payload ?? ''}.AAAA`;
      },
    ],
    [
      'alg none without a signature',
      async () => {
        const [, payload] = (await agentToken()).split('.');
        return `${base64url({ alg: 'none', typ: 'JWT' })}.${payload ?? ''}.`;
      },
    ],
    [
      'HS256 with the client id as the secret',
      () =>
        new SignJWT({
          iss: issuer,
          aud: clientId,
          nbf: seconds(),
          exp: seconds() + 3600,
          oid: agentOid,
          sub: agentOid,
          azp: agentApp,
          idtyp: 'app',
        })
          .setProtectedHeader({ alg: 'HS256', kid })
          .sign(new TextEncoder().encode(clientId)),
    ],
    ['a delegated scope', () => agentToken({ scp: 'Models.Read' })],
    ['a nonce', () => agentToken({ nonce: 'made-up-nonce' })],
    ['idtyp user', () => agentToken({ idtyp: 'user' })],
    ['no idtyp and sub not oid', () => agentToken({ idtyp: undefined, sub: 'made-up-pairwise' })],
    ['no oid', () => agentToken({ oid: undefined })],
    ['no azp', () => agentToken({ azp: undefined })],
    ['garbage', () => Promise.resolve('not.a.token')],
  ];

  it.each(cases)('refuses %s, without asking Graph', async (_name, make) => {
    const target = await start();
    expectInvalidToken(await listModels(target, await make()));
    expect(graph.calls).toEqual([]);
  });

  it('accepts an empty or unscoped scp, as Entra documents for autonomous agents', async () => {
    const target = await start();
    expect((await listModels(target, await agentToken({ scp: '/' }))).statusCode).toBe(200);
    expect((await listModels(target, await agentToken({ scp: '' }))).statusCode).toBe(200);
  });

  it('accepts a token without idtyp whose sub is its oid', async () => {
    const target = await start();
    const res = await listModels(target, await agentToken({ idtyp: undefined }));
    expect(res.statusCode, res.body).toBe(200);
  });

  it("refuses a person's ID token from the app's own sign-in", async () => {
    const target = await start();
    let idToken: string | undefined;
    idp.service.on('beforeResponse', (response: { body: { id_token?: string } }) => {
      idToken ??= response.body.id_token;
    });
    withClaims(idp, {
      roles: ['Admin'],
      oid: 'a7a7a7a7-0000-4000-8000-000000000001',
      name: 'Made-up Person',
    });
    await signIn(target);
    if (idToken === undefined) throw new Error('no ID token');
    expectInvalidToken(await listModels(target, idToken));
    expect(graph.calls).toEqual([]);
  });

  it('counts towards the refused-token limit', async () => {
    const target = await start();
    const token = await agentToken({ scp: 'Models.Read' });
    let last: LightMyRequestResponse | undefined;
    for (let i = 0; i < 301; i += 1) last = await listModels(target, token);
    expect(last?.statusCode).toBe(429);
  });
});

describe('the live check at Entra', () => {
  it('stops the calls within a minute when the role assignment is removed', async () => {
    const target = await start();
    const token = await agentToken();
    expect((await listModels(target, token)).statusCode).toBe(200);
    const asked = graph.calls.length;
    graph.agents.set(agentOid, { ...potting(), roles: [] });
    time += 30_000;
    expect((await listModels(target, token)).statusCode).toBe(200);
    // Within the minute the last read stands: Graph isn't asked on every call.
    expect(graph.calls.length).toBe(asked);
    time += 31_000;
    expect((await listModels(target, token)).statusCode).toBe(403);
  });

  it('stops the calls when the agent is disabled', async () => {
    const target = await start();
    const token = await agentToken();
    expect((await listModels(target, token)).statusCode).toBe(200);
    graph.agents.set(agentOid, { ...potting(), enabled: false });
    time += 61_000;
    expectInvalidToken(await listModels(target, token));
    // And after another minute, once enabled again, it works again.
    graph.agents.set(agentOid, { ...potting(), enabled: true });
    time += 61_000;
    expect((await listModels(target, token)).statusCode).toBe(200);
  });

  it('stops the calls when the agent is deleted', async () => {
    const target = await start();
    const token = await agentToken();
    expect((await listModels(target, token)).statusCode).toBe(200);
    graph.agents.delete(agentOid);
    time += 61_000;
    expectInvalidToken(await listModels(target, token));
    time += 10_000;
    expectInvalidToken(await listModels(target, token));
  });

  it('refuses an agent Graph has never heard of, and stores nothing', async () => {
    graph.agents.clear();
    const target = await start();
    expectInvalidToken(await listModels(target, await agentToken()));
    expect(await db.query('select id from mcp_agents')).toEqual([]);
  });

  it('fails closed (503) when Graph is unreachable, and the log says why', async () => {
    const target = await start({ logLevel: 'trace' });
    const logs = captureLogs(target);
    graph.down = true;
    const res = await listModels(target, await agentToken());
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('60');
    expect(logs.join('\n')).toContain('UNREACHABLE');
  });

  it.each([401, 403])(
    'fails closed (503) when Graph answers %i, and names the permission',
    async (status) => {
      const target = await start({ logLevel: 'trace' });
      const logs = captureLogs(target);
      graph.status = status;
      expect((await listModels(target, await agentToken())).statusCode).toBe(503);
      expect(logs.join('\n')).toContain('Application.Read.All');
    },
  );

  it('fails closed once a check is due, even after a good one', async () => {
    const target = await start();
    const token = await agentToken();
    expect((await listModels(target, token)).statusCode).toBe(200);
    graph.down = true;
    time += 30_000;
    expect((await listModels(target, token)).statusCode).toBe(200);
    time += 31_000;
    expect((await listModels(target, token)).statusCode).toBe(503);
    graph.down = false;
    expect((await listModels(target, token)).statusCode).toBe(200);
  });

  it("gets the app's own token for Graph with its client credentials", async () => {
    let grant: Record<string, unknown> | undefined;
    idp.service.on(
      'beforeTokenSigning',
      (_token: unknown, request: { body: Record<string, unknown> }) => {
        if (request.body.grant_type === 'client_credentials') grant = request.body;
      },
    );
    const target = await start();
    expect((await listModels(target, await agentToken())).statusCode).toBe(200);
    expect(grant?.scope).toBe(`${graphBase}/.default`);
  });
});

describe('Admin → Connected apps: autonomous agents', () => {
  it('lists the agent, blocks it at once and unblocks it, audited', async () => {
    const target = await start();
    const token = await agentToken();
    expect((await listModels(target, token)).statusCode).toBe(200);
    const cookie = await adminSession(target);

    const listed = await listAgents(target, cookie);
    expect(listed.statusCode).toBe(200);
    const list = listed.json<AutonomousAgentList>();
    expect(list.enabled).toBe(true);
    expect(list.agents).toHaveLength(1);
    const [agent] = list.agents as [AutonomousAgent];
    expect(agent).toMatchObject({
      displayName: 'Made-up Potting Agent',
      objectId: agentOid,
      appId: agentApp,
      roles: ['Viewer'],
      state: 'enabled',
      blockedAt: null,
      blockedByName: null,
    });

    const blocked = await setBlocked(target, cookie, agent.id, { blocked: true });
    expect(blocked.statusCode, blocked.body).toBe(200);
    expect(blocked.json<AutonomousAgent>().blockedByName).toBe('Made-up Admin');
    const refused = await listModels(target, token);
    expect(refused.statusCode).toBe(403);
    expect(refused.json<{ error_description: string }>().error_description).toContain('blocked');
    // A blocked agent isn't checked at Graph.
    const asked = graph.calls.length;
    time += 61_000;
    expect((await listModels(target, token)).statusCode).toBe(403);
    expect(graph.calls.length).toBe(asked);

    const unblocked = await setBlocked(target, cookie, agent.id, { blocked: false });
    expect(unblocked.json<AutonomousAgent>().blockedAt).toBeNull();
    expect((await listModels(target, token)).statusCode).toBe(200);

    const audit = await db.query<{ action: string; user_id: string; details: unknown }>(
      "select action, user_id, details from audit where action like 'mcp-agent-%block%' order by id",
    );
    expect(audit).toEqual([
      {
        action: 'mcp-agent-blocked',
        user_id: 'made-up-admin',
        details: { agentId: agent.id, objectId: agentOid, appId: agentApp },
      },
      {
        action: 'mcp-agent-unblocked',
        user_id: 'made-up-admin',
        details: { agentId: agent.id, objectId: agentOid, appId: agentApp },
      },
    ]);
  });

  it('checks the role, the origin and the input', async () => {
    const target = await start();
    expect((await listModels(target, await agentToken())).statusCode).toBe(200);
    const [row] = await db.query<{ id: string }>('select id from mcp_agents');
    const id = row?.id ?? '';

    const modeller = await adminSession(target, ['Modeller']);
    expect((await listAgents(target, modeller)).statusCode).toBe(403);
    expect((await setBlocked(target, modeller, id, { blocked: true })).statusCode).toBe(403);
    expect(
      (await target.inject({ method: 'GET', url: '/api/admin/autonomous-agents' })).statusCode,
    ).toBe(401);

    const cookie = await adminSession(target);
    const crossSite = await target.inject({
      method: 'POST',
      url: `/api/admin/autonomous-agents/${id}`,
      headers: {
        cookie,
        origin: 'https://elsewhere.example.test',
        'content-type': 'application/json',
      },
      payload: '{"blocked":true}',
    });
    expect(crossSite.statusCode).toBe(403);
    expect((await setBlocked(target, cookie, id, { blocked: 'yes' })).statusCode).toBe(400);
    expect((await setBlocked(target, cookie, id, { blocked: true, extra: 1 })).statusCode).toBe(
      400,
    );
    expect((await setBlocked(target, cookie, 'not-an-id', { blocked: true })).statusCode).toBe(404);
    expect(
      (await setBlocked(target, cookie, 'a8a8a8a8-0000-4000-8000-000000000001', { blocked: true }))
        .statusCode,
    ).toBe(404);
    expect(await db.query("select id from audit where action like 'mcp-agent-%block%'")).toEqual(
      [],
    );
  });
});

describe('where autonomous agents are not accepted', () => {
  it('refuses them with a provider that is not Entra ID, as any unknown token', async () => {
    const target = await start({ graph: false });
    expectInvalidToken(await listModels(target, await agentToken()));
    expect(graph.calls).toEqual([]);
    const cookie = await adminSession(target);
    expect((await listAgents(target, cookie)).json<AutonomousAgentList>()).toEqual({
      enabled: false,
      agents: [],
    });
  });

  it('refuses them with local users', async () => {
    app = await buildTestApp(
      { OIDC_ENABLED: false, INITIAL_ADMIN_PASSWORD: 'made-up-first-password' },
      {
        database: DatabaseService.using(db, testConnection, silent),
        passwordCost: { N: 1024, r: 8, p: 1 },
      },
    );
    expectInvalidToken(await listModels(app, await agentToken()));
  });
});

describe('the sweep', () => {
  it('removes agents unused for 30 days, unless blocked', async () => {
    const target = await start();
    expect((await listModels(target, await agentToken())).statusCode).toBe(200);
    const other = 'd3d3d3d3-0000-4000-8000-000000000002';
    graph.agents.set(other, {
      displayName: 'Made-up Watering Agent',
      appId: 'e4e4e4e4-0000-4000-8000-000000000002',
      enabled: true,
      roles: [viewerRole],
    });
    const otherToken = await agentToken({
      oid: other,
      sub: other,
      azp: 'e4e4e4e4-0000-4000-8000-000000000002',
    });
    expect((await listModels(target, otherToken)).statusCode).toBe(200);
    const cookie = await adminSession(target);
    const [first] = (await listAgents(target, cookie))
      .json<AutonomousAgentList>()
      .agents.filter((agent) => agent.objectId === agentOid);
    await setBlocked(target, cookie, first?.id ?? '', { blocked: true });
    await db.query("update mcp_agents set last_used_at = now() - interval '31 days'");

    const sweeper = new AgentService({ db, log: silent });
    expect(await sweeper.sweep()).toBe(1);
    const left = await db.query<{ object_id: string }>('select object_id from mcp_agents');
    expect(left).toEqual([{ object_id: agentOid }]);
  });
});
