import type { MeResponse, SsoSettings, SsoTestResult } from '@simplearchitecture/shared';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import type { OAuth2Server } from 'oauth2-mock-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ignoredSettings, loadConfig, type Config } from '../src/config.js';
import { DatabaseService } from '../src/db/service.js';
import {
  buildTestApp,
  captureLogs,
  idpOptions,
  sharedTestDb,
  signIn,
  startMockIdp,
  webOrigin,
  withClaims,
} from './helpers.js';
import { testConnection } from './pglite.js';

const cheap = { N: 1024, r: 8, p: 1 };
const firstPassword = 'made-up-first-password';
const adminPassword = 'made-up-admin-passphrase';
const adminEmail = 'made-up.admin@example.com';
const clientSecret = 'made-up-client-secret-value';
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

let idp: OAuth2Server;
let apps: FastifyInstance[] = [];
let time = 0;
const now = () => time;

beforeAll(async () => {
  idp = await startMockIdp();
});

afterAll(async () => {
  await idp.stop();
});

beforeEach(() => {
  time = Date.now();
});

afterEach(async () => {
  idp.service.removeAllListeners('beforeTokenSigning');
  idp.service.removeAllListeners('beforeResponse');
  await Promise.all(apps.map((app) => app.close()));
  apps = [];
});

const localConfig: Partial<Config> = {
  OIDC_ENABLED: false,
  INITIAL_ADMIN_PASSWORD: firstPassword,
};
const options = { passwordCost: cheap, now, allowInsecureOidcRequests: true };

/** An app on an empty database, with local users. */
async function start(overrides: Partial<Config> = {}): Promise<FastifyInstance> {
  const app = await buildTestApp({ ...localConfig, ...overrides }, options);
  apps.push(app);
  return app;
}

/** Another instance, or a restart, on the database as it is. */
async function startAgain(overrides: Partial<Config> = {}): Promise<FastifyInstance> {
  const app = await buildTestApp(
    { ...localConfig, ...overrides },
    { ...options, database: DatabaseService.using(await sharedTestDb(), testConnection, silent) },
  );
  apps.push(app);
  return app;
}

function sessionOf(res: LightMyRequestResponse): string {
  const cookie = res.cookies.find((c) => c.name.endsWith('sa_session') && c.value !== '');
  return cookie === undefined ? '' : `${cookie.name}=${cookie.value}`;
}

function login(target: FastifyInstance, payload: object) {
  time += 7_000;
  return target.inject({
    method: 'POST',
    url: '/auth/local/login',
    headers: { origin: webOrigin },
    payload,
  });
}

async function signInAdmin(target: FastifyInstance): Promise<string> {
  const res = await login(target, {
    password: firstPassword,
    setup: { newPassword: adminPassword, name: 'Made-up Admin', email: adminEmail },
  });
  expect(res.statusCode, res.body).toBe(200);
  return sessionOf(res);
}

function api(
  target: FastifyInstance,
  cookie: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object,
) {
  time += 7_000;
  return target.inject({
    method,
    url,
    headers: { origin: webOrigin, ...(cookie === '' ? {} : { cookie }) },
    ...(payload === undefined ? {} : { payload }),
  });
}

function provider(changes: object = {}) {
  return {
    issuer: idp.issuer.url ?? '',
    clientId: 'made-up-client',
    clientSecret,
    rolesClaim: 'groups',
    roleValues: { Admin: 'arch-admins', Modeller: 'arch-modellers', Viewer: 'arch-viewers' },
    ...changes,
  };
}

/** The settings as the app may show them. */
function withoutSecret() {
  return Object.fromEntries(Object.entries(provider()).filter(([name]) => name !== 'clientSecret'));
}

/** The person the provider signs in. */
function person(groups: string[], sub = 'made-up-sso-admin'): void {
  idp.service.removeAllListeners('beforeTokenSigning');
  withClaims(idp, { sub, name: 'Made-up SSO Admin', groups });
}

/** The provider's part of a test sign-in: the address it sends the browser back to. */
async function atProvider(location: string): Promise<string> {
  const answer = await fetch(location, { redirect: 'manual' });
  const back = new URL(answer.headers.get('location') ?? '');
  return `${back.pathname}${back.search}`;
}

/** A whole test sign-in: how it ended, and the session cookie the browser has afterwards. */
async function trySso(
  target: FastifyInstance,
  cookie: string,
  settings: object = provider(),
): Promise<{ outcome: string | null; session: string }> {
  const began = await api(target, cookie, 'POST', '/api/sso/test', settings);
  expect(began.statusCode, began.body).toBe(200);
  const held = began.cookies.find((c) => c.name.endsWith('sa_login'));
  const url = await atProvider(began.json<SsoTestResult>().location);
  const back = await target.inject({
    method: 'GET',
    url,
    headers: { cookie: `${held?.name ?? ''}=${held?.value ?? ''}; ${cookie}` },
  });
  const location = new URL(back.headers.location as string);
  expect(`${location.origin}${location.pathname}`).toBe(`${webOrigin}/admin/users`);
  return { outcome: location.searchParams.get('sso'), session: sessionOf(back) };
}

async function settingsOf(target: FastifyInstance, cookie: string): Promise<SsoSettings> {
  const res = await api(target, cookie, 'GET', '/api/sso');
  expect(res.statusCode, res.body).toBe(200);
  return res.json<SsoSettings>();
}

async function methodOf(target: FastifyInstance): Promise<string> {
  const res = await target.inject({ method: 'GET', url: '/api/sign-in-method' });
  return res.json<{ method: string }>().method;
}

/** An app with SSO on, and the session of the Admin who turned it on. */
async function withSso(): Promise<{ app: FastifyInstance; admin: string }> {
  const app = await start();
  const local = await signInAdmin(app);
  person(['arch-admins']);
  const { outcome, session } = await trySso(app, local);
  expect(outcome).toBe('on');
  return { app, admin: session };
}

describe('turning SSO on', () => {
  it('starts off, with the address to register at the provider', async () => {
    const app = await start();
    expect(await settingsOf(app, await signInAdmin(app))).toEqual({
      enabled: false,
      managedBy: 'app',
      recovery: false,
      settings: null,
      hasClientSecret: false,
      draft: null,
      redirectUri: 'http://localhost:3000/auth/callback',
    });
  });

  it('happens only with a sign-in at the provider that gives Admin, and signs everyone else out', async () => {
    const app = await start();
    const admin = await signInAdmin(app);
    const added = await api(app, admin, 'POST', '/api/users', {
      name: 'Made-up Viewer',
      email: 'made-up.viewer@example.com',
      roles: ['Viewer'],
    });
    const viewer = sessionOf(
      await login(app, {
        email: 'made-up.viewer@example.com',
        password: added.json<{ password: string }>().password,
        setup: { newPassword: 'made-up-viewer-passphrase' },
      }),
    );
    person(['arch-admins']);

    const { outcome, session } = await trySso(app, admin);

    expect(outcome).toBe('on');
    expect(await methodOf(app)).toBe('oidc');
    const me = (await api(app, session, 'GET', '/api/me')).json<MeResponse>();
    expect(me).toMatchObject({ name: 'Made-up SSO Admin', roles: ['Admin'], signIn: 'oidc' });
    for (const old of [admin, viewer]) {
      expect((await api(app, old, 'GET', '/api/me')).statusCode).toBe(401);
    }
    const db = await sharedTestDb();
    expect(await db.query('select action, user_name from audit')).toEqual([
      { action: 'sso-turned-on', user_name: 'Made-up Admin' },
    ]);
    // Everyone signs in with the provider now, with the roles it gives.
    person(['arch-modellers'], 'made-up-modeller');
    const modeller = (await signIn(app)).sessionCookie;
    expect((await api(app, modeller, 'GET', '/api/me')).json<MeResponse>().roles).toEqual([
      'Modeller',
    ]);
    expect((await api(app, modeller, 'GET', '/api/sso')).statusCode).toBe(403);
  });

  it.each([
    { what: 'no Admin role', groups: ['arch-viewers'], outcome: 'not-admin' },
    { what: 'no role at all', groups: [], outcome: 'not-admin' },
  ])('changes nothing when the sign-in gives $what', async ({ groups, outcome }) => {
    const app = await start();
    const admin = await signInAdmin(app);
    person(groups);
    const result = await trySso(app, admin);
    expect(result).toEqual({ outcome, session: '' });
    expect(await methodOf(app)).toBe('local');
    // The Admin is still signed in, and finds what they filled in, without the secret.
    expect(await settingsOf(app, admin)).toMatchObject({
      enabled: false,
      settings: null,
      draft: withoutSecret(),
    });
  });

  it('says so when the provider refuses the client secret', async () => {
    const app = await start();
    const admin = await signInAdmin(app);
    person(['arch-admins']);
    idp.service.once(
      'beforeResponse',
      (response: { statusCode: number; body: Record<string, unknown> }) => {
        response.statusCode = 401;
        response.body = { error: 'invalid_client' };
      },
    );
    expect((await trySso(app, admin)).outcome).toBe('client');
    expect(await methodOf(app)).toBe('local');
  });

  it('is only for the browser of the Admin who began it, and works once', async () => {
    const app = await start();
    const admin = await signInAdmin(app);
    person(['arch-admins']);
    const began = await api(app, admin, 'POST', '/api/sso/test', provider());
    const held = began.cookies.find((c) => c.name.endsWith('sa_login'));
    const loginCookie = `${held?.name ?? ''}=${held?.value ?? ''}`;
    const url = await atProvider(began.json<SsoTestResult>().location);

    const signedOut = await app.inject({ method: 'GET', url, headers: { cookie: loginCookie } });
    expect(signedOut.headers.location).toBe(`${webOrigin}/admin/users?sso=expired`);
    const noState = await app.inject({ method: 'GET', url, headers: { cookie: admin } });
    expect(noState.headers.location).toBe(`${webOrigin}/?signin=failed`);
    // A newer test takes the place of this one.
    await api(app, admin, 'POST', '/api/sso/test', provider());
    const replaced = await app.inject({
      method: 'GET',
      url,
      headers: { cookie: `${loginCookie}; ${admin}` },
    });
    expect(replaced.headers.location).toBe(`${webOrigin}/admin/users?sso=expired`);
    expect(await methodOf(app)).toBe('local');
  });

  it.each([
    [{ issuer: 'made-up' }, /issuer/],
    [{ issuer: 'https://idp.example.test/?tenant=a' }, /issuer/],
    [{ clientId: ' ' }, /client ID/],
    [{ clientSecret: '' }, /client secret/],
    [{ rolesClaim: '' }, /roles claim/],
    [{ roleValues: { Admin: 'a', Modeller: 'a', Viewer: 'b' } }, /must all differ/],
    [{ roleValues: { Admin: 'a', Modeller: 'b' } }, /Viewer/],
    [{ enabled: true }, /./],
    [{ issuer: 'http://127.0.0.1:9/unreachable' }, /Couldn't use the provider/],
  ])('refuses %j', async (change, message) => {
    const app = await start();
    const admin = await signInAdmin(app);
    const res = await api(app, admin, 'POST', '/api/sso/test', provider(change));
    expect(res.statusCode).toBe(422);
    expect(res.json<{ message: string }>().message).toMatch(message);
    expect((await settingsOf(app, admin)).draft).toBeNull();
  });

  it('takes an https issuer only, outside tests', async () => {
    const app = await buildTestApp(localConfig, { passwordCost: cheap, now });
    apps.push(app);
    const res = await api(app, await signInAdmin(app), 'POST', '/api/sso/test', provider());
    expect(res.statusCode).toBe(422);
  });
});

describe('the client secret', () => {
  it('is never sent back, logged, audited or stored as it is', async () => {
    const app = await start({ LOG_LEVEL: 'info' });
    const lines = captureLogs(app);
    const admin = await signInAdmin(app);
    person(['arch-admins']);
    const { session } = await trySso(app, admin);
    const settings = await settingsOf(app, session);
    expect(settings.hasClientSecret).toBe(true);
    const db = await sharedTestDb();
    const stored = await db.query('select * from sso_settings');
    const audit = await db.query('select * from audit');
    expect(stored).toHaveLength(1);
    for (const text of [settings, stored, audit, lines].map((each) => JSON.stringify(each))) {
      expect(text).not.toContain(clientSecret);
    }
  });

  it('can be left out for the same provider, never for another one', async () => {
    const { app, admin } = await withSso();
    const unchanged = withoutSecret();
    for (const change of [
      { issuer: `${idp.issuer.url ?? ''}/other` },
      { clientId: 'another-client' },
    ]) {
      const res = await api(app, admin, 'POST', '/api/sso/test', { ...unchanged, ...change });
      expect(res.statusCode).toBe(422);
      expect(res.json<{ message: string }>().message).toBe('Enter the client secret.');
    }
    const { outcome } = await trySso(app, admin, unchanged);
    expect(outcome).toBe('on');
  });

  it('stops SSO, not the app, when SESSION_SECRET was changed; an Admin can enter it again', async () => {
    const { admin } = await withSso();
    const app = await startAgain({ SESSION_SECRET: 'another-session-secret-long-enough' });
    expect(await methodOf(app)).toBe('oidc');
    expect((await app.inject({ method: 'GET', url: '/auth/login' })).statusCode).toBe(502);
    expect(await settingsOf(app, admin)).toMatchObject({ enabled: true, hasClientSecret: false });
    expect((await trySso(app, admin)).outcome).toBe('on');
    expect((await signIn(app)).sessionCookie).not.toBe('');
  });
});

describe('while SSO is on', () => {
  it('local users can be read, but not sign in or be changed', async () => {
    const { app, admin } = await withSso();
    const list = (await api(app, admin, 'GET', '/api/users')).json<{ users: { id: string }[] }>();
    expect(list.users).toHaveLength(1);
    const id = list.users[0]?.id ?? '';
    const user = { name: 'Made-up User', email: 'made-up.user@example.com', roles: ['Viewer'] };
    const tries = [
      await api(app, admin, 'POST', '/api/users', user),
      await api(app, admin, 'PATCH', `/api/users/${id}`, { name: 'Made-up Name' }),
      await api(app, admin, 'POST', `/api/users/${id}/password`, {}),
      await api(app, admin, 'DELETE', `/api/users/${id}`),
      await api(app, admin, 'POST', '/api/me/password', {
        currentPassword: adminPassword,
        newPassword: 'made-up-other-passphrase',
      }),
      await login(app, { email: adminEmail, password: adminPassword }),
    ];
    expect(tries.map((res) => res.statusCode)).toEqual([409, 409, 409, 409, 409, 409]);
    expect(tries.map(sessionOf).join('')).toBe('');
  });

  it('another instance follows at once, and a restart keeps it without INITIAL_ADMIN_PASSWORD', async () => {
    const first = await start();
    const second = await startAgain();
    const admin = await signInAdmin(first);
    expect(await methodOf(second)).toBe('local');
    person(['arch-admins']);
    await trySso(first, admin);
    expect(await methodOf(second)).toBe('oidc');
    expect((await signIn(second)).sessionCookie).not.toBe('');
    const restarted = await buildTestApp(
      { OIDC_ENABLED: false },
      { ...options, database: DatabaseService.using(await sharedTestDb(), testConnection, silent) },
    );
    apps.push(restarted);
    expect(await methodOf(restarted)).toBe('oidc');
  });

  it('a new client secret alone signs nobody else out; other roles do', async () => {
    const { app, admin } = await withSso();
    person(['arch-viewers'], 'made-up-viewer');
    const viewer = (await signIn(app)).sessionCookie;
    person(['arch-admins', 'other-admins']);
    const renewed = await trySso(app, admin, provider({ clientSecret: 'made-up-new-secret' }));
    expect(renewed.outcome).toBe('on');
    expect((await api(app, viewer, 'GET', '/api/me')).statusCode).toBe(200);

    const roleValues = { ...provider().roleValues, Admin: 'other-admins' };
    const changed = await trySso(app, renewed.session, provider({ roleValues }));
    expect(changed.outcome).toBe('on');
    expect((await api(app, viewer, 'GET', '/api/me')).statusCode).toBe(401);
  });

  it('a failed change keeps the settings in use', async () => {
    const { app, admin } = await withSso();
    const roleValues = { ...provider().roleValues, Admin: 'nobody-has-this' };
    expect((await trySso(app, admin, provider({ roleValues }))).outcome).toBe('not-admin');
    expect((await settingsOf(app, admin)).settings?.roleValues.Admin).toBe('arch-admins');
    expect((await signIn(app)).sessionCookie).not.toBe('');
  });

  it('refuses a sign-in at the provider that began before a change', async () => {
    const { app, admin } = await withSso();
    const began = await app.inject({ method: 'GET', url: '/auth/login' });
    const held = began.cookies.find((c) => c.name.endsWith('sa_login'));
    const url = await atProvider(began.headers.location as string);
    await api(app, admin, 'POST', '/api/sso/off', { email: adminEmail, password: adminPassword });
    const res = await app.inject({
      method: 'GET',
      url,
      headers: { cookie: `${held?.name ?? ''}=${held?.value ?? ''}` },
    });
    expect(res.headers.location).toBe(`${webOrigin}/?signin=failed`);
    expect(sessionOf(res)).toBe('');
  });
});

describe('turning SSO off', () => {
  it('needs the password of a local Admin, signs them in and everyone else out', async () => {
    const { app, admin } = await withSso();
    const off = (body: object) => api(app, admin, 'POST', '/api/sso/off', body);
    for (const body of [
      {},
      { email: adminEmail, password: 'made-up-wrong-password' },
      { email: 'made-up.nobody@example.com', password: adminPassword },
    ]) {
      const res = await off(body);
      // Never a 401: the web app takes that for an ended session.
      expect(res.statusCode).toBe(422);
    }
    expect(await methodOf(app)).toBe('oidc');

    const res = await off({ email: adminEmail, password: adminPassword });
    expect(res.statusCode, res.body).toBe(204);
    expect(await methodOf(app)).toBe('local');
    expect((await api(app, admin, 'GET', '/api/me')).statusCode).toBe(401);
    const local = sessionOf(res);
    expect((await api(app, local, 'GET', '/api/me')).json<MeResponse>()).toMatchObject({
      name: 'Made-up Admin',
      signIn: 'local',
    });
    // The settings are kept for the next time, secret included.
    expect(await settingsOf(app, local)).toMatchObject({
      enabled: false,
      hasClientSecret: true,
      settings: { clientId: 'made-up-client' },
    });
    expect((await api(app, local, 'POST', '/api/sso/off', {})).statusCode).toBe(422);
  });

  it('is not for a local user without the Admin role', async () => {
    const app = await start();
    const local = await signInAdmin(app);
    const email = 'made-up.viewer@example.com';
    const added = await api(app, local, 'POST', '/api/users', {
      name: 'Made-up Viewer',
      email,
      roles: ['Viewer'],
    });
    const { password } = added.json<{ password: string }>();
    person(['arch-admins']);
    const { session } = await trySso(app, local);
    const notReady = await api(app, session, 'POST', '/api/sso/off', { email, password });
    expect(notReady.statusCode).toBe(422);
    const db = await sharedTestDb();
    await db.query('update local_users set must_change_password = false');
    const notAdmin = await api(app, session, 'POST', '/api/sso/off', { email, password });
    expect(notAdmin.json<{ message: string }>().message).toBe('This local user is not an Admin.');
    expect(await methodOf(app)).toBe('oidc');
  });
});

describe('SSO_RECOVERY', () => {
  it('turns SSO off at startup, keeps it off, and gives a new Admin', async () => {
    const { admin } = await withSso();
    const recoveryPassword = 'made-up-recovery-password';
    const app = await startAgain({ SSO_RECOVERY: true, INITIAL_ADMIN_PASSWORD: recoveryPassword });
    expect(await methodOf(app)).toBe('local');
    expect((await api(app, admin, 'GET', '/api/me')).statusCode).toBe(401);
    const signedIn = await login(app, {
      email: 'admin',
      password: recoveryPassword,
      setup: {
        newPassword: 'made-up-recovered-passphrase',
        name: 'Made-up Recovered',
        email: 'made-up.recovered@example.com',
      },
    });
    const recovered = sessionOf(signedIn);
    expect((await api(app, recovered, 'GET', '/api/me')).json()).toMatchObject({
      roles: ['Admin', 'Viewer'],
      spaces: ['viewing', 'admin'],
    });
    expect(await settingsOf(app, recovered)).toMatchObject({ enabled: false, recovery: true });
    expect((await api(app, recovered, 'POST', '/api/sso/test', provider())).statusCode).toBe(409);

    const normal = await startAgain();
    expect(await methodOf(normal)).toBe('local');
    expect((await trySso(normal, recovered)).outcome).toBe('on');
  });

  it('takes the password on the host when it is started again with another one', async () => {
    await withSso();
    await startAgain({ SSO_RECOVERY: true, INITIAL_ADMIN_PASSWORD: 'made-up-lost-password' });
    const password = 'made-up-second-password';
    const app = await startAgain({ SSO_RECOVERY: true, INITIAL_ADMIN_PASSWORD: password });
    expect((await login(app, { email: 'admin', password })).json()).toEqual({
      result: 'password-change-required',
      profileRequired: true,
    });
  });

  it('is read with local users only', () => {
    const settings = {
      NODE_ENV: 'production',
      APP_DOMAIN: 'architecture.example.com',
      DATABASE_URL: 'postgresql://made-up:made-up@db.example.test/made_up?sslmode=verify-full',
      SESSION_SECRET: 'made-up-Session-Secret-0123456789-abcdef',
      SSO_RECOVERY: 'true',
    };
    expect(loadConfig(settings).SSO_RECOVERY).toBe(true);
    expect(ignoredSettings(settings)).toEqual([]);
    expect(ignoredSettings({ ...settings, OIDC_ENABLED: 'true' })).toContain('SSO_RECOVERY');
    expect(() => loadConfig({ ...settings, SSO_RECOVERY: 'perhaps' })).toThrow(/SSO_RECOVERY/);
  });
});

describe("a provider in the host's settings", () => {
  it('is shown, and can not be changed or turned off in the app', async () => {
    const app = await buildTestApp({}, idpOptions(idp, options));
    apps.push(app);
    withClaims(idp, { roles: ['Admin'] });
    const admin = (await signIn(app)).sessionCookie;
    const settings = await settingsOf(app, admin);
    expect(settings).toMatchObject({ enabled: true, managedBy: 'host', draft: null });
    expect(JSON.stringify(settings)).not.toContain('test-client-secret');
    for (const [url, body] of [
      ['/api/sso/test', provider()],
      ['/api/sso/off', { email: adminEmail, password: adminPassword }],
    ] as const) {
      expect((await api(app, admin, 'POST', url, body)).statusCode, url).toBe(409);
    }
  });

  it('comes before SSO set up in the app', async () => {
    await withSso();
    const app = await buildTestApp(
      {},
      {
        ...idpOptions(idp, options),
        database: DatabaseService.using(await sharedTestDb(), testConnection, silent),
      },
    );
    apps.push(app);
    withClaims(idp, { roles: ['Viewer'] });
    const viewer = (await signIn(app)).sessionCookie;
    expect((await api(app, viewer, 'GET', '/api/me')).json<MeResponse>().roles).toEqual(['Viewer']);
  });
});

it('the SSO routes are for Admins only', async () => {
  const app = await start();
  for (const [method, url] of [
    ['GET', '/api/sso'],
    ['POST', '/api/sso/test'],
    ['POST', '/api/sso/off'],
  ] as const) {
    const res = await api(app, '', method, url, method === 'POST' ? {} : undefined);
    expect(res.statusCode, url).toBe(401);
  }
});
