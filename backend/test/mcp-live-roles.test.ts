import type { FastifyInstance } from 'fastify';
import type { OAuth2Server } from 'oauth2-mock-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseService } from '../src/db/service.js';
import { OAuthService, type RoleSource } from '../src/mcp-auth/oauth-service.js';
import { ProviderTokenSealer } from '../src/mcp-auth/provider-token.js';
import {
  accessTokenLifetimeMs,
  maxRoleStalenessMs,
  roleCheckIntervalMs,
  roleCheckLeaseMs,
} from '../src/mcp-auth/rules.js';
import {
  buildTestApp,
  captureLogs,
  idpOptions,
  signIn,
  startMockIdp,
  testConfig,
  webOrigin,
  withClaims,
} from './helpers.js';
import {
  authorizeUrl,
  connect,
  decide,
  form,
  heldId,
  mcp,
  newPkce,
  registerClient,
  throughProvider,
  type Tokens,
} from './mcp-helpers.js';
import { createTestDb, resetTestDb, testConnection, type TestDb } from './pglite.js';

/**
 * An agent's connection follows the user's access at the sign-in provider: the consent gets a
 * refresh token from the provider, the roles are read again with it every few minutes, and the
 * connection ends when they no longer open Viewing, when the provider refuses the token, or when
 * it names another user. Made-up users and agents only.
 */

const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const user = { oid: 'made-up-live-user', name: 'Made-up Live Architect' };

let db: TestDb;
let idp: OAuth2Server;
let app: FastifyInstance | undefined;
let time = Date.parse('2026-11-03T10:00:00Z');
const now = () => time;

interface TokenRequest {
  body: Record<string, unknown>;
}
interface MutableResponse {
  body: Record<string, unknown>;
  statusCode: number;
}

beforeAll(async () => {
  db = await createTestDb();
  idp = await startMockIdp();
});

afterAll(async () => {
  await idp.stop();
  await db.close();
});

beforeEach(async () => {
  await resetTestDb(db);
  time = Date.parse('2026-11-03T10:00:00Z');
});

afterEach(async () => {
  idp.service.removeAllListeners('beforeTokenSigning');
  idp.service.removeAllListeners('beforeResponse');
  idp.service.removeAllListeners('beforeAuthorizeRedirect');
  await app?.close();
  app = undefined;
});

async function signedIn(roles: string[] = ['Viewer'], logLevel: 'silent' | 'info' = 'silent') {
  app = await buildTestApp(
    { LOG_LEVEL: logLevel },
    idpOptions(idp, {
      database: DatabaseService.using(db, testConnection, silent),
      now,
      sessionTimeouts: { idleMs: 30 * 24 * 3_600_000, absoluteMs: 30 * 24 * 3_600_000 },
    }),
  );
  setClaims({ roles, ...user });
  const { sessionCookie } = await signIn(app);
  expect(sessionCookie).not.toBe('');
  return { target: app, cookie: sessionCookie };
}

/** What the provider says about the user from now on. */
function setClaims(claims: Record<string, unknown>): void {
  idp.service.removeAllListeners('beforeTokenSigning');
  withClaims(idp, claims);
}

/** Counts the provider's refresh grants, and lets a test answer them its own way. */
function onRefreshGrant(answer?: (response: MutableResponse) => void): { count: number } {
  const seen = { count: 0 };
  idp.service.on('beforeResponse', (response: MutableResponse, request: TokenRequest) => {
    if (request.body.grant_type !== 'refresh_token') return;
    seen.count++;
    answer?.(response);
  });
  return seen;
}

const refusedGrant = (response: MutableResponse) => {
  response.statusCode = 400;
  response.body = { error: 'invalid_grant', error_description: 'Made-up revoked token.' };
};
const providerDown = (response: MutableResponse) => {
  response.statusCode = 503;
  response.body = { error: 'temporarily_unavailable' };
};

async function status(target: FastifyInstance, token: string): Promise<number> {
  return (await mcp(target, token, 'tools/list')).statusCode;
}

/** A new access token for the connection (the agent refreshes every hour). */
async function refreshed(target: FastifyInstance, clientId: string, tokens: Tokens) {
  const res = await form(target, '/oauth/token', {
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: tokens.refresh_token,
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<Tokens>();
}

async function connectionRow() {
  const [row] = await db.query<{
    id: string;
    user_roles: string[];
    roles_checked_at: Date | null;
    idp_refresh_sealed: string | null;
  }>('select id, user_roles, roles_checked_at, idp_refresh_sealed from mcp_connections');
  return row;
}

const audits = (logs: string[]) =>
  logs.map((line) => (JSON.parse(line) as { audit?: string }).audit).filter(Boolean);

describe('the consent asks the provider for a refresh token', () => {
  it('sends the browser through the provider with offline_access and prompt=none', async () => {
    const { target, cookie } = await signedIn();
    const clientId = await registerClient(target);
    const res = await target.inject({
      method: 'GET',
      url: authorizeUrl(clientId, newPkce()),
      headers: { cookie },
    });
    const decided = await decide(
      target,
      cookie,
      heldId(res.headers.location as string) ?? '',
      true,
    );
    expect(decided.statusCode).toBe(200);
    const atProvider = new URL(decided.json<{ location: string }>().location);
    expect(atProvider.origin).toBe(idp.issuer.url);
    expect(atProvider.searchParams.get('scope')).toBe('openid profile email offline_access');
    expect(atProvider.searchParams.get('prompt')).toBe('none');
    const back = new URL(await throughProvider(target, decided));
    expect(back.searchParams.get('code')).toMatch(/^sa_ac_/);
  });

  it('stores the refresh token only encrypted, bound to the connection', async () => {
    const { target, cookie } = await signedIn();
    const given: string[] = [];
    idp.service.on('beforeResponse', (response: MutableResponse) => {
      if (typeof response.body.refresh_token === 'string') given.push(response.body.refresh_token);
    });
    await connect(target, cookie);
    const row = await connectionRow();
    const providerToken = given.at(-1) ?? '';
    expect(providerToken).not.toBe('');
    const tables = await db.query<{ dump: string }>(
      `select (select coalesce(string_agg(t::text, ' '), '') from mcp_connections t) ||
         (select coalesce(string_agg(c::text, ' '), '') from mcp_codes c) as dump`,
    );
    expect(tables[0]?.dump).not.toContain(providerToken);
    const sealer = new ProviderTokenSealer(testConfig.SESSION_SECRET);
    expect(sealer.openForConnection(row?.idp_refresh_sealed ?? '', row?.id ?? '')).toBe(
      providerToken,
    );
  });

  it('asks again with the provider page when it needs the user', async () => {
    const { target, cookie } = await signedIn();
    idp.service.on(
      'beforeAuthorizeRedirect',
      (redirect: { url: URL }, request: { url?: string }) => {
        if (new URL(request.url ?? '', 'http://x').searchParams.get('prompt') !== 'none') return;
        redirect.url.searchParams.delete('code');
        redirect.url.searchParams.set('error', 'interaction_required');
      },
    );
    const clientId = await registerClient(target);
    const res = await target.inject({
      method: 'GET',
      url: authorizeUrl(clientId, newPkce()),
      headers: { cookie },
    });
    const decided = await decide(
      target,
      cookie,
      heldId(res.headers.location as string) ?? '',
      true,
    );
    // The silent round comes back asking for the user: on to the provider again, without prompt.
    const again = await throughProvider(target, decided);
    const second = new URL(again);
    expect(second.origin).toBe(idp.issuer.url);
    expect(second.searchParams.get('prompt')).toBeNull();
    expect(second.searchParams.get('scope')).toContain('offline_access');
  });

  it('sets the login state only for the decision that uses up the request', async () => {
    const { target, cookie } = await signedIn();
    const clientId = await registerClient(target);
    const res = await target.inject({
      method: 'GET',
      url: authorizeUrl(clientId, newPkce()),
      headers: { cookie },
    });
    const id = heldId(res.headers.location as string) ?? '';
    // Two tabs press Allow at once: one wins.
    const both = await Promise.all([
      decide(target, cookie, id, true),
      decide(target, cookie, id, true),
    ]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 404]);
    for (const decided of both) {
      const login = decided.cookies.find((c) => c.name.endsWith('sa_login'));
      if (decided.statusCode === 200) expect(login).toBeDefined();
      else expect(login).toBeUndefined();
    }
  });

  it('refuses when the provider signs in another user, or gives no refresh token', async () => {
    const { target, cookie } = await signedIn(['Viewer'], 'info');
    const logs = captureLogs(target);
    const attempt = async () => {
      const clientId = await registerClient(target);
      const res = await target.inject({
        method: 'GET',
        url: authorizeUrl(clientId, newPkce()),
        headers: { cookie },
      });
      const id = heldId(res.headers.location as string) ?? '';
      return new URL(await throughProvider(target, await decide(target, cookie, id, true)));
    };

    setClaims({ roles: ['Viewer'], oid: 'made-up-someone-else', name: 'Made-up Other' });
    const other = await attempt();
    expect(other.searchParams.get('error')).toBe('access_denied');
    expect(other.searchParams.get('code')).toBeNull();

    setClaims({ roles: [], ...user });
    expect((await attempt()).searchParams.get('error')).toBe('access_denied');

    setClaims({ roles: ['Viewer'], ...user });
    idp.service.on('beforeResponse', (response: MutableResponse) => {
      delete response.body.refresh_token;
    });
    expect((await attempt()).searchParams.get('error')).toBe('server_error');
    expect(logs.join('\n')).toContain('allow offline_access');
    expect(await db.query('select id from mcp_connections')).toEqual([]);
  });
});

describe('the roles are read again from the provider', () => {
  it('keeps the connection when another role takes the place of the first, with its tools only', async () => {
    const { target, cookie } = await signedIn(['Viewer']);
    const { tokens } = await connect(target, cookie);
    const toolNames = async () =>
      (await mcp(target, tokens.access_token, 'tools/list'))
        .json<{ result: { tools: { name: string }[] } }>()
        .result.tools.map((tool) => tool.name);
    expect(await toolNames()).toContain('list_models');

    onRefreshGrant();
    setClaims({ roles: ['Admin'], ...user });
    time += roleCheckIntervalMs;
    expect(await toolNames()).toEqual(['get_logs']);
    expect(await connectionRow()).toBeDefined();
  });

  it('ends the connection once the role is removed, at the first call after the interval', async () => {
    const { target, cookie } = await signedIn(['Viewer'], 'info');
    const logs = captureLogs(target);
    const { tokens } = await connect(target, cookie);
    const grants = onRefreshGrant();
    setClaims({ roles: [], ...user });

    time += roleCheckIntervalMs - 1;
    expect(await status(target, tokens.access_token)).toBe(200);
    expect(grants.count).toBe(0);

    time += 1;
    const res = await mcp(target, tokens.access_token, 'tools/list');
    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toContain('error="invalid_token"');
    expect(grants.count).toBe(1);
    expect(await connectionRow()).toBeUndefined();
    expect(audits(logs)).toContain('mcp-ended-roles');
  });

  it('keeps using a connection whose roles changed, with the new roles and the next token', async () => {
    const { target, cookie } = await signedIn(['Viewer']);
    const { tokens } = await connect(target, cookie);
    const before = await connectionRow();
    expect(before?.user_roles).toEqual(['Viewer']);
    // A newly granted role reaches the connection too.
    setClaims({ roles: ['Modeller'], ...user });
    time += roleCheckIntervalMs;
    expect(await status(target, tokens.access_token)).toBe(200);
    const after = await connectionRow();
    expect(after?.user_roles).toEqual(['Modeller']);
    expect(after?.roles_checked_at).toEqual(new Date(time));
    // The provider gave a new refresh token: it replaced the old one.
    expect(after?.idp_refresh_sealed).not.toBe(before?.idp_refresh_sealed);
    const tools = await mcp(target, tokens.access_token, 'tools/list');
    expect(tools.body).toContain('create_element');
  });

  it('ends the connection when the provider refuses the refresh token', async () => {
    const { target, cookie } = await signedIn(['Viewer'], 'info');
    const logs = captureLogs(target);
    const { tokens } = await connect(target, cookie);
    onRefreshGrant(refusedGrant);
    time += roleCheckIntervalMs;
    expect(await status(target, tokens.access_token)).toBe(401);
    expect(await connectionRow()).toBeUndefined();
    expect(audits(logs)).toContain('mcp-ended-by-provider');
  });

  it('ends the connection when the provider names another user', async () => {
    const { target, cookie } = await signedIn(['Viewer'], 'info');
    const logs = captureLogs(target);
    const { tokens } = await connect(target, cookie);
    setClaims({ roles: ['Viewer'], oid: 'made-up-someone-else', name: 'Made-up Other' });
    time += roleCheckIntervalMs;
    expect(await status(target, tokens.access_token)).toBe(401);
    expect(await connectionRow()).toBeUndefined();
    expect(audits(logs)).toContain('mcp-ended-user-changed');
  });

  it('uses the roles last read while the provider is down, up to an hour, then refuses', async () => {
    const { target, cookie } = await signedIn();
    const { clientId, tokens } = await connect(target, cookie);
    const checkedAt = (await connectionRow())?.roles_checked_at;
    const grants = onRefreshGrant(providerDown);

    time += roleCheckIntervalMs;
    expect(await status(target, tokens.access_token)).toBe(200);
    expect(grants.count).toBe(1);
    // A failed check waits for its hold to pass before the next one: no call to the provider.
    expect(await status(target, tokens.access_token)).toBe(200);
    expect(grants.count).toBe(1);

    let current = tokens;
    time = (checkedAt?.getTime() ?? 0) + maxRoleStalenessMs - 1;
    current = await refreshed(target, clientId, current);
    expect(await status(target, current.access_token)).toBe(200);
    expect(grants.count).toBe(2);

    time += 1 + roleCheckLeaseMs;
    const res = await mcp(target, current.access_token, 'tools/list');
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('60');
    expect(grants.count).toBe(3);
    expect(await connectionRow()).toBeDefined();

    // The provider is back: the connection goes on.
    idp.service.removeAllListeners('beforeResponse');
    time += roleCheckLeaseMs;
    expect(await status(target, current.access_token)).toBe(200);
    expect((await connectionRow())?.roles_checked_at).toEqual(new Date(time));
  });

  it('names a provider that gives no ID token on refresh as a setting, and fails closed', async () => {
    const { target, cookie } = await signedIn(['Viewer'], 'info');
    const logs = captureLogs(target);
    const { clientId, tokens } = await connect(target, cookie);
    const checkedAt = (await connectionRow())?.roles_checked_at?.getTime() ?? 0;
    onRefreshGrant((response) => {
      delete response.body.id_token;
    });
    const errors = () =>
      logs
        .map((line) => JSON.parse(line) as { level: number; msg: string })
        .filter((line) => line.level >= 50 && line.msg.includes('no ID token for a refresh token'));

    // Within the hour, the roles last read stand; the log says what to fix.
    time += roleCheckIntervalMs;
    expect(await status(target, tokens.access_token)).toBe(200);
    expect(errors()).toHaveLength(1);
    expect(errors()[0]?.msg).toContain('(configuration)');
    expect(logs.join('\n')).not.toContain('the sign-in provider is unavailable');

    // After it: refused, and the connection is kept for when the setting is fixed.
    time = checkedAt + maxRoleStalenessMs;
    const current = await refreshed(target, clientId, tokens);
    expect(await status(target, current.access_token)).toBe(503);
    expect(errors()).toHaveLength(2);
    expect(await connectionRow()).toBeDefined();
    idp.service.removeAllListeners('beforeResponse');
    time += roleCheckLeaseMs;
    expect(await status(target, current.access_token)).toBe(200);
  });

  it('makes one call to the provider for calls that arrive together', async () => {
    const { target, cookie } = await signedIn();
    const { tokens } = await connect(target, cookie);
    const grants = onRefreshGrant();
    time += roleCheckIntervalMs;
    const answers = await Promise.all(
      Array.from({ length: 5 }, () => status(target, tokens.access_token)),
    );
    expect(answers).toEqual([200, 200, 200, 200, 200]);
    expect(grants.count).toBe(1);
  });

  it('lets one instance of the app at a time use the refresh token', async () => {
    const { target, cookie } = await signedIn();
    const { tokens } = await connect(target, cookie);
    let calls = 0;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // A slow provider, so the two instances' checks overlap.
    const provider: RoleSource = {
      async refresh(refreshToken) {
        calls++;
        await held;
        return {
          user: { id: user.oid, name: user.name, roles: ['Viewer'] },
          refreshToken: `${refreshToken}-next`,
        };
      },
    };
    const instance = () =>
      new OAuthService({
        db,
        webOrigin,
        now,
        log: silent,
        sessionSecret: testConfig.SESSION_SECRET,
        provider,
      });
    time += roleCheckIntervalMs;
    const first = instance().checkAccessToken(tokens.access_token);
    // The second waits until the first has claimed the check.
    await new Promise((resolve) => setTimeout(resolve, 0));
    while (calls === 0) await new Promise((resolve) => setImmediate(resolve));
    const second = await instance().checkAccessToken(tokens.access_token);
    release();
    expect((await first).kind).toBe('valid');
    expect(second.kind).toBe('valid');
    expect(calls).toBe(1);
  });

  it('never checks a connection made before the roles were checked again', async () => {
    const { target, cookie } = await signedIn();
    const { tokens } = await connect(target, cookie);
    await db.query(
      `update mcp_connections set idp_refresh_sealed = null, roles_checked_at = null,
         idle_expires_at = null, expires_at = created_at + interval '7 days'`,
    );
    const grants = onRefreshGrant();
    setClaims({ roles: [], ...user });
    time += accessTokenLifetimeMs - 1;
    expect(await status(target, tokens.access_token)).toBe(200);
    expect(grants.count).toBe(0);
  });

  it('ends a connection whose stored token was sealed for another connection', async () => {
    const { target, cookie } = await signedIn();
    const first = await connect(target, cookie);
    await connect(target, cookie);
    const rows = await db.query<{ id: string; idp_refresh_sealed: string }>(
      'select id, idp_refresh_sealed from mcp_connections order by created_at, id',
    );
    // Swapped between the two connections: each opens only for the other.
    const [a, b] = rows;
    await db.query('update mcp_connections set idp_refresh_sealed = $1 where id = $2', [
      b?.idp_refresh_sealed,
      a?.id,
    ]);
    await db.query('update mcp_connections set idp_refresh_sealed = $1 where id = $2', [
      a?.idp_refresh_sealed,
      b?.id,
    ]);
    const grants = onRefreshGrant();
    time += roleCheckIntervalMs;
    expect(await status(target, first.tokens.access_token)).toBe(401);
    expect(grants.count).toBe(0);
  });
});

describe('ProviderTokenSealer', () => {
  const sealer = new ProviderTokenSealer(testConfig.SESSION_SECRET);
  const connectionA = '0193a1b2-0000-7000-8000-00000000000a';
  const connectionB = '0193a1b2-0000-7000-8000-00000000000b';

  it('opens a token only for the connection it was sealed for, and never shows it', () => {
    const sealed = sealer.sealForConnection('made-up-provider-token', connectionA);
    expect(sealed).not.toContain('made-up-provider-token');
    expect(sealer.openForConnection(sealed, connectionA)).toBe('made-up-provider-token');
    expect(sealer.openForConnection(sealed, connectionB)).toBeUndefined();
    // Nor as a code's, nor with another secret.
    expect(sealer.openForCode(sealed, connectionA)).toBeUndefined();
    const other = new ProviderTokenSealer('another-made-up-session-secret-long-enough');
    expect(other.openForConnection(sealed, connectionA)).toBeUndefined();
  });
});

describe('the consent page and Connected apps', () => {
  it('lists when the roles were last read and when an unused connection ends', async () => {
    const { target, cookie } = await signedIn();
    await connect(target, cookie);
    const res = await target.inject({ method: 'GET', url: '/api/agents', headers: { cookie } });
    expect(res.json<{ apps: Record<string, unknown>[] }>().apps[0]).toMatchObject({
      rolesCheckedAt: new Date(time).toISOString(),
      idleEndsAt: new Date(time + 30 * 24 * 3_600_000).toISOString(),
      expiresAt: null,
    });
  });
});
