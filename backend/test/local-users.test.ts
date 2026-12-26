import type { LocalUser, MeResponse } from '@simplearchitecture/shared';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ignoredSettings, isLocalSignIn, loadConfig } from '../src/config.js';
import { DatabaseService } from '../src/db/service.js';
import { roleCheckIntervalMs } from '../src/mcp-auth/rules.js';
import { hashPassword, verifyPassword } from '../src/users/password.js';
import { LocalSetupError, lockMinutes, maxFailedAttempts } from '../src/users/user-service.js';
import { buildTestApp, captureLogs, sharedTestDb, webOrigin } from './helpers.js';
import {
  authorizeUrl,
  decide,
  form,
  heldId,
  loopbackRedirect,
  mcp,
  newPkce,
  registerClient,
  resource,
  type Tokens,
} from './mcp-helpers.js';
import { testConnection } from './pglite.js';

// A cheap hash, so the many sign-ins here stay fast. The app's own cost is checked on its own.
const cheap = { N: 1024, r: 8, p: 1 };
const firstPassword = 'made-up-first-password';
const adminPassword = 'made-up-admin-passphrase';
const adminEmail = 'made-up.admin@example.com';
/** The first password the app made for each user added here, by email address. */
const firstPasswords = new Map<string, string>();
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

let time = Date.parse('2026-12-01T09:00:00Z');
const now = () => time;
let app: FastifyInstance | undefined;

beforeEach(() => {
  time = Date.parse('2026-12-01T09:00:00Z');
});

afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function localApp(overrides: Record<string, unknown> = {}): Promise<FastifyInstance> {
  app = await buildTestApp(
    { OIDC_ENABLED: false, INITIAL_ADMIN_PASSWORD: firstPassword, ...overrides },
    { passwordCost: cheap, now },
  );
  return app;
}

/** POST /auth/local/login from the web app. The clock moves on, so the per-address limit holds. */
function login(target: FastifyInstance, body: object, headers: Record<string, string> = {}) {
  time += 7_000;
  return target.inject({
    method: 'POST',
    url: '/auth/local/login',
    headers: { origin: webOrigin, ...headers },
    payload: body,
  });
}

function sessionOf(res: LightMyRequestResponse): string {
  const cookie = res.cookies.find((c) => c.name.endsWith('sa_session') && c.value !== '');
  return cookie === undefined ? '' : `${cookie.name}=${cookie.value}`;
}

/** The default admin's first sign-in, choosing a new password: their session cookie. */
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
  return target.inject({
    method,
    url,
    headers: { cookie, origin: webOrigin },
    ...(payload === undefined ? {} : { payload }),
  });
}

/** `made-up-viewer` signs in as `made-up-viewer@example.com`. */
const emailOf = (key: string) => `${key}@example.com`;

async function addUser(
  target: FastifyInstance,
  cookie: string,
  user: { key: string; roles: string[]; name?: string },
): Promise<LocalUser> {
  const email = emailOf(user.key);
  const res = await api(target, cookie, 'POST', '/api/users', {
    name: user.name ?? `Made-up ${user.key}`,
    email,
    roles: user.roles,
  });
  expect(res.statusCode, res.body).toBe(201);
  const added = res.json<{ user: LocalUser; password: string }>();
  firstPasswords.set(email, added.password);
  return added.user;
}

function firstPasswordOf(key: string): string {
  const password = firstPasswords.get(emailOf(key));
  if (password === undefined) throw new Error(`no first password for ${key}`);
  return password;
}

/** A user's first sign-in with the password an Admin gave them: their session cookie. */
async function firstSignIn(target: FastifyInstance, key: string): Promise<string> {
  const res = await login(target, {
    email: emailOf(key),
    password: firstPasswordOf(key),
    setup: { newPassword: `made-up-own-password-of-${key}` },
  });
  expect(res.statusCode, res.body).toBe(200);
  return sessionOf(res);
}

const me = (target: FastifyInstance, cookie: string) => api(target, cookie, 'GET', '/api/me');

describe('the settings for local users', () => {
  const production = {
    NODE_ENV: 'production',
    APP_DOMAIN: 'architecture.example.com',
    DATABASE_URL: 'postgres://app:made-up-db-password@db/app',
    SESSION_SECRET: 'made-up-session-secret-0123456789-abcdefghij',
    OIDC_ENABLED: 'false',
  };
  const unset: Record<string, string> = { ...production };
  delete unset.OIDC_ENABLED;

  it('needs no provider settings in the image, and says which it ignores', () => {
    const config = loadConfig(production);
    expect(config.OIDC_ENABLED).toBe(false);
    expect(config.OIDC_ISSUER).toBeUndefined();
    expect(isLocalSignIn(production)).toBe(true);
    const withOld = {
      ...production,
      OIDC_ISSUER: 'https://idp.example.test/',
      OIDC_ROLE_ADMIN: 'x',
    };
    expect(loadConfig(withOld).OIDC_ISSUER).toBeUndefined();
    expect(ignoredSettings(withOld)).toEqual(['OIDC_ISSUER', 'OIDC_ROLE_ADMIN']);
    expect(ignoredSettings({ ...production, INITIAL_ADMIN_PASSWORD: firstPassword })).toEqual([]);
  });

  it('takes the empty values Docker Compose passes for the settings left out', () => {
    const oidcNames = [
      'OIDC_ISSUER',
      'OIDC_CLIENT_ID',
      'OIDC_CLIENT_SECRET',
      'OIDC_ROLES_CLAIM',
      'OIDC_ROLE_ADMIN',
      'OIDC_ROLE_MODELLER',
      'OIDC_ROLE_VIEWER',
    ];
    const local = {
      ...production,
      INITIAL_ADMIN_PASSWORD: firstPassword,
      ...Object.fromEntries(oidcNames.map((name) => [name, ''])),
    };
    expect(loadConfig(local).OIDC_ENABLED).toBe(false);
    expect(ignoredSettings(local)).toEqual([]);

    const withProvider = {
      ...production,
      OIDC_ENABLED: '',
      INITIAL_ADMIN_PASSWORD: '',
      OIDC_ISSUER: 'https://idp.example.test/tenant-a',
      OIDC_CLIENT_ID: 'made-up-client',
      OIDC_CLIENT_SECRET: 'made-up-client-secret',
      OIDC_ROLES_CLAIM: 'roles',
      OIDC_ROLE_ADMIN: 'Admin',
      OIDC_ROLE_MODELLER: 'Modeller',
      OIDC_ROLE_VIEWER: 'Viewer',
    };
    expect(loadConfig(withProvider).OIDC_ENABLED).toBe(true);
    expect(ignoredSettings(withProvider)).toEqual([]);
    // A provider setting left out is named by the app, as Compose no longer stops for it.
    expect(() => loadConfig({ ...withProvider, OIDC_ISSUER: '' })).toThrow(
      /is required[\s\S]*OIDC_ISSUER/,
    );
  });

  it('reads INITIAL_ADMIN_PASSWORD, and refuses a short one', () => {
    expect(
      loadConfig({ ...production, INITIAL_ADMIN_PASSWORD: firstPassword }).INITIAL_ADMIN_PASSWORD,
    ).toBe(firstPassword);
    for (const value of ['too-short', 'admin']) {
      expect(() => loadConfig({ ...production, INITIAL_ADMIN_PASSWORD: value })).toThrow(
        /must be 12 to 200 characters[\s\S]*INITIAL_ADMIN_PASSWORD[\s\S]*OIDC_ENABLED=false/,
      );
    }
  });

  it('still requires the database, the domain and the session secret', () => {
    const rest: Record<string, string> = { ...production };
    delete rest.SESSION_SECRET;
    expect(() => loadConfig(rest)).toThrow(/is required[\s\S]*SESSION_SECRET/);
  });

  it('works in development without the provider settings too', () => {
    const config = loadConfig({
      APP_DOMAIN: 'localhost',
      FRONTEND_PORT: '5173',
      BACKEND_PORT: '3000',
      DATABASE_URL: 'postgres://app:made-up-db-password@localhost:5432/app?sslmode=disable',
      SESSION_SECRET: production.SESSION_SECRET,
      OIDC_ENABLED: 'false',
    });
    expect(config).toMatchObject({ OIDC_ENABLED: false, NODE_ENV: 'development' });
  });

  it('refuse an OIDC_ENABLED that is not true or false', () => {
    expect(() => loadConfig({ ...production, OIDC_ENABLED: 'maybe' })).toThrow(
      /must be true or false[\s\S]*OIDC_ENABLED/,
    );
    expect(isLocalSignIn({ ...production, OIDC_ENABLED: 'true' })).toBe(false);
  });

  it('are the default when no provider setting is there', () => {
    expect(isLocalSignIn({})).toBe(true);
    for (const env of [unset, { ...unset, OIDC_ENABLED: '', OIDC_ISSUER: '' }]) {
      expect(loadConfig({ ...env, INITIAL_ADMIN_PASSWORD: firstPassword })).toMatchObject({
        OIDC_ENABLED: false,
        INITIAL_ADMIN_PASSWORD: firstPassword,
      });
    }
  });

  it('are never the default for a host with any provider setting: it is told what is missing', () => {
    for (const name of [
      'OIDC_ISSUER',
      'OIDC_ROLES_CLAIM',
      'OIDC_CLIENT_AUTH',
      'OIDC_CLIENT_ASSERTION_FILE',
      'ENTRA_TENANT_ID',
    ]) {
      const env = { ...unset, INITIAL_ADMIN_PASSWORD: firstPassword, [name]: 'made-up' };
      expect(isLocalSignIn(env), name).toBe(false);
      expect(() => loadConfig(env), name).toThrow(/is required[\s\S]*OIDC_CLIENT_ID/);
    }
    // The provider asked for by name, with nothing else.
    expect(() => loadConfig({ ...unset, OIDC_ENABLED: 'true' })).toThrow(/OIDC_ISSUER/);
  });

  it('still take LOCAL_ADMIN_PASSWORD, the older name of INITIAL_ADMIN_PASSWORD', () => {
    const older = { ...production, LOCAL_ADMIN_PASSWORD: firstPassword };
    expect(loadConfig(older).LOCAL_ADMIN_PASSWORD).toBe(firstPassword);
    expect(ignoredSettings(older)).toEqual([]);
    expect(() => loadConfig({ ...older, LOCAL_ADMIN_PASSWORD: 'short' })).toThrow(
      /LOCAL_ADMIN_PASSWORD/,
    );
  });

  it('in tests, requires the provider settings only while OIDC_ENABLED is on', () => {
    const test = {
      NODE_ENV: 'test',
      SESSION_SECRET: production.SESSION_SECRET,
      WEB_ORIGIN: webOrigin,
    };
    expect(() => loadConfig(test)).toThrow(/OIDC_ISSUER/);
    expect(loadConfig({ ...test, OIDC_ENABLED: 'false' }).OIDC_ENABLED).toBe(false);
  });
});

describe('password hashes', () => {
  it('check the password with the app’s own cost, and never hold it', async () => {
    const hash = await hashPassword('made-up-correct-horse');
    expect(hash).toMatch(/^scrypt\$32768\$8\$1\$/);
    expect(hash).not.toContain('made-up-correct-horse');
    expect(await verifyPassword('made-up-correct-horse', hash)).toBe(true);
    expect(await verifyPassword('made-up-correct-hors', hash)).toBe(false);
  });

  it('refuse a stored hash that asks for an unbounded cost, or is not one', async () => {
    const hash = await hashPassword('made-up-correct-horse', cheap);
    expect(await verifyPassword('made-up-correct-horse', hash.replace('$1024$', '$4194304$'))).toBe(
      false,
    );
    expect(await verifyPassword('made-up-correct-horse', 'plain text')).toBe(false);
  });
});

describe('the first start', () => {
  it('refuses to start with no users and no INITIAL_ADMIN_PASSWORD', async () => {
    await expect(localApp({ INITIAL_ADMIN_PASSWORD: undefined })).rejects.toThrow(LocalSetupError);
  });

  it('creates admin from LOCAL_ADMIN_PASSWORD too, the older name', async () => {
    const target = await localApp({
      INITIAL_ADMIN_PASSWORD: undefined,
      LOCAL_ADMIN_PASSWORD: firstPassword,
    });
    await signInAdmin(target);
  });

  it('creates one Admin, whose first sign-in gives a full name, an email and a new password', async () => {
    const target = await localApp();
    const first = await login(target, { password: firstPassword });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ result: 'password-change-required', profileRequired: true });
    expect(sessionOf(first)).toBe('');

    const good = { newPassword: adminPassword, name: 'Made-up Admin', email: adminEmail };
    for (const [change, message] of [
      [{ newPassword: firstPassword }, 'Choose a password other than the current one.'],
      [{ newPassword: 'short' }, 'at least 12 characters'],
      [{ newPassword: adminEmail }, 'must not be the email address'],
      [{ name: undefined }, 'Enter a full name.'],
      [{ name: '  ' }, 'Enter a full name.'],
      [{ email: undefined }, 'Enter a valid email address.'],
      [{ email: 'not-an-address' }, 'Enter a valid email address.'],
    ] as const) {
      const res = await login(target, { password: firstPassword, setup: { ...good, ...change } });
      expect(res.statusCode, message).toBe(422);
      expect(res.json<{ message: string }>().message).toContain(message);
      expect(sessionOf(res)).toBe('');
    }

    const cookie = await signInAdmin(target);
    const res = await me(target, cookie);
    expect(res.json<MeResponse>()).toEqual({
      name: 'Made-up Admin',
      email: adminEmail,
      roles: ['Admin', 'Viewer'],
      spaces: ['viewing', 'admin'],
      signIn: 'local',
    });
    // The first password no longer works, with or without an address, nor does a user name.
    for (const body of [
      { password: firstPassword },
      { email: adminEmail, password: firstPassword },
      { password: adminPassword },
      { email: 'admin', password: adminPassword },
    ]) {
      expect((await login(target, body)).statusCode).toBe(401);
    }
    await target.close();
    const db = await sharedTestDb();
    app = await buildTestApp(
      { OIDC_ENABLED: false, INITIAL_ADMIN_PASSWORD: 'made-up-other-first-password' },
      { passwordCost: cheap, now, database: DatabaseService.using(db, testConnection, silent) },
    );
    const again = await login(app, { email: adminEmail.toUpperCase(), password: adminPassword });
    expect(again.json()).toEqual({ result: 'signed-in' });
  });

  it('asks for the initial password alone only until the first sign-in is done', async () => {
    const target = await localApp();
    const method = () => target.inject({ method: 'GET', url: '/api/sign-in-method' });
    expect((await method()).json()).toEqual({ method: 'local', firstSignIn: true });
    await login(target, { password: 'made-up-wrong-password' });
    expect((await method()).json()).toEqual({ method: 'local', firstSignIn: true });
    const cookie = await signInAdmin(target);
    expect((await method()).json()).toEqual({ method: 'local', firstSignIn: false });
    // Nor for a later user who still has a first password.
    await addUser(target, cookie, { key: 'made-up-viewer', roles: ['Viewer'] });
    const res = await login(target, { password: firstPasswordOf('made-up-viewer') });
    expect(res.statusCode).toBe(401);
  });

  it('says which sign-in the page shows, and sends /auth/login back to the app', async () => {
    const target = await localApp();
    const method = await target.inject({ method: 'GET', url: '/api/sign-in-method' });
    expect(method.json()).toEqual({ method: 'local', firstSignIn: true });
    const res = await target.inject({ method: 'GET', url: '/auth/login?returnTo=/admin/users' });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`${webOrigin}/admin/users`);
    const away = await target.inject({ method: 'GET', url: '/auth/login?returnTo=//evil.example' });
    expect(away.headers.location).toBe(`${webOrigin}/`);
    // No sign-in at a provider to come back from.
    const callback = await target.inject({ method: 'GET', url: '/auth/callback' });
    expect(callback.headers.location).toBe(`${webOrigin}/?signin=failed`);
  });
});

describe('local sign-in', () => {
  it('looks the same for an unknown user, a wrong password and a disabled account', async () => {
    const target = await localApp();
    const admin = await signInAdmin(target);
    const viewer = await addUser(target, admin, { key: 'made-up-viewer', roles: ['Viewer'] });
    await api(target, admin, 'PATCH', `/api/users/${viewer.id}`, { disabled: true });
    const answers = await Promise.all([
      login(target, { email: 'nobody@example.com', password: 'made-up-anything-at-all' }),
      login(target, { email: adminEmail, password: 'made-up-wrong-password' }),
      login(target, {
        email: emailOf('made-up-viewer'),
        password: firstPasswordOf('made-up-viewer'),
      }),
    ]);
    for (const res of answers) {
      expect(res.statusCode).toBe(401);
      expect(sessionOf(res)).toBe('');
    }
    expect(new Set(answers.map((res) => res.body)).size).toBe(1);
  });

  it(`locks the account for ${String(lockMinutes)} minutes after ${String(maxFailedAttempts)} wrong passwords`, async () => {
    const target = await localApp();
    await signInAdmin(target);
    for (let attempt = 0; attempt < maxFailedAttempts; attempt += 1) {
      expect(
        (await login(target, { email: adminEmail, password: 'made-up-wrong-guess' })).statusCode,
      ).toBe(401);
    }
    expect((await login(target, { email: adminEmail, password: adminPassword })).statusCode).toBe(
      401,
    );
    time += lockMinutes * 60_000;
    const after = await login(target, { email: adminEmail, password: adminPassword });
    expect(after.statusCode).toBe(200);
  });

  it('limits attempts per network address', async () => {
    const target = await localApp();
    const answers: number[] = [];
    for (let attempt = 0; attempt < 11; attempt += 1) {
      const res = await target.inject({
        method: 'POST',
        url: '/auth/local/login',
        headers: { origin: webOrigin },
        payload: { email: 'nobody@example.com', password: 'made-up-anything-at-all' },
      });
      answers.push(res.statusCode);
    }
    expect(answers.at(-1)).toBe(429);
  });

  it('refuses a sign-in from another origin, or not as JSON', async () => {
    const target = await localApp();
    const foreign = await login(
      target,
      { password: firstPassword },
      { origin: 'https://evil.example' },
    );
    expect(foreign.statusCode).toBe(403);
    const formPost = await target.inject({
      method: 'POST',
      url: '/auth/local/login',
      headers: { origin: webOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'password=made-up',
    });
    expect(formPost.statusCode).toBe(415);
  });

  it('replaces a session the browser brought, and signs out', async () => {
    const target = await localApp();
    const first = await signInAdmin(target);
    const second = await login(
      target,
      { email: adminEmail, password: adminPassword },
      { cookie: first },
    );
    const cookie = sessionOf(second);
    expect(cookie).not.toBe(first);
    expect((await me(target, first)).statusCode).toBe(401);
    const out = await api(target, cookie, 'POST', '/auth/logout');
    expect(out.statusCode).toBe(303);
    expect(out.headers.location).toBe(`${webOrigin}/`);
    expect((await me(target, cookie)).statusCode).toBe(401);
  });

  it('never logs a password or the user name', async () => {
    const target = await localApp({ LOG_LEVEL: 'info' });
    const logs = captureLogs(target);
    await login(target, { email: 'made-up-typed-name', password: 'made-up-secret-typed' });
    await signInAdmin(target);
    const text = logs.join('\n');
    expect(text).toContain('local sign-in refused');
    expect(text).not.toContain('made-up-typed-name');
    expect(text).not.toContain('made-up-secret-typed');
    expect(text).not.toContain(adminPassword);
    expect(text).not.toContain(adminEmail);
  });
});

describe('Admin → Users', () => {
  it('adds, lists, changes, resets and removes users', async () => {
    const target = await localApp();
    const admin = await signInAdmin(target);
    const modeller = await addUser(target, admin, {
      key: 'made-up.modeller',
      roles: ['Modeller'],
      name: 'Made-up Modeller',
    });
    expect(modeller).toMatchObject({
      name: 'Made-up Modeller',
      email: 'made-up.modeller@example.com',
      signInName: 'made-up.modeller@example.com',
      roles: ['Modeller'],
      mustChangePassword: true,
      disabled: false,
    });
    expect(JSON.stringify(modeller)).not.toContain('scrypt');

    const duplicate = await api(target, admin, 'POST', '/api/users', {
      email: 'MADE-UP.MODELLER@example.com',
      name: 'Another',
      roles: ['Viewer'],
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json<{ message: string }>().message).toBe(
      'There is already a user with this email address.',
    );
    for (const body of [
      { name: 'No address', roles: ['Viewer'] },
      { name: 'Bad address', roles: ['Viewer'], email: 'made-up' },
      { name: ' ', roles: ['Viewer'], email: 'made-up.blank@example.com' },
      { name: 'Old', roles: ['Viewer'], email: 'made-up.old@example.com', userName: 'old' },
    ]) {
      expect((await api(target, admin, 'POST', '/api/users', body)).statusCode).toBe(422);
    }
    // The app makes the password: nobody chooses one for someone else.
    const chosen = await api(target, admin, 'POST', '/api/users', {
      email: 'made-up-chosen@example.com',
      name: 'Chosen',
      roles: ['Viewer'],
      password: 'made-up-chosen-password',
    });
    expect(chosen.statusCode).toBe(422);
    const unknownRole = await api(target, admin, 'POST', '/api/users', {
      email: 'made-up-root@example.com',
      name: 'Root',
      roles: ['Superuser'],
    });
    expect(unknownRole.statusCode).toBe(422);

    const list = await api(target, admin, 'GET', '/api/users');
    expect(list.json<{ users: LocalUser[] }>().users.map((user) => user.email)).toEqual([
      adminEmail,
      'made-up.modeller@example.com',
    ]);

    const cookie = await firstSignIn(target, 'made-up.modeller');
    expect((await me(target, cookie)).json<MeResponse>().roles).toEqual(['Modeller']);
    // A new role applies at once: the user signs in again.
    const changed = await api(target, admin, 'PATCH', `/api/users/${modeller.id}`, {
      roles: ['Viewer'],
      email: 'made-up.new-address@example.com',
    });
    expect(changed.json<{ user: LocalUser }>().user).toMatchObject({
      roles: ['Viewer'],
      email: 'made-up.new-address@example.com',
    });
    for (const [email, status] of [
      [adminEmail, 409],
      ['', 422],
      [null, 422],
    ] as const) {
      const res = await api(target, admin, 'PATCH', `/api/users/${modeller.id}`, { email });
      expect(res.statusCode).toBe(status);
    }
    expect((await me(target, cookie)).statusCode).toBe(401);

    const resetUrl = `/api/users/${modeller.id}/password`;
    const typed = await api(target, admin, 'POST', resetUrl, { password: 'made-up-typed-reset' });
    expect(typed.statusCode).toBe(422);
    const reset = await api(target, admin, 'POST', resetUrl);
    expect(reset.statusCode).toBe(200);
    expect(reset.headers['cache-control']).toBe('no-store');
    const { password } = reset.json<{ password: string }>();
    expect(password).not.toBe(firstPasswordOf('made-up.modeller'));
    const afterReset = await login(target, {
      email: 'made-up.new-address@example.com',
      password,
    });
    expect(afterReset.json()).toEqual({
      result: 'password-change-required',
      profileRequired: false,
    });

    expect((await api(target, admin, 'DELETE', `/api/users/${modeller.id}`)).statusCode).toBe(204);
    expect((await api(target, admin, 'DELETE', `/api/users/${modeller.id}`)).statusCode).toBe(404);
    expect(
      (await api(target, admin, 'PATCH', '/api/users/not-a-uuid', { roles: ['Viewer'] }))
        .statusCode,
    ).toBe(404);
  });

  it('always keeps an enabled Admin, and an Admin keeps their own account', async () => {
    const target = await localApp();
    const admin = await signInAdmin(target);
    const users = (await api(target, admin, 'GET', '/api/users')).json<{ users: LocalUser[] }>()
      .users;
    const self = users[0];
    if (self === undefined) throw new Error('no admin');

    const demote = await api(target, admin, 'PATCH', `/api/users/${self.id}`, {
      roles: ['Modeller'],
    });
    expect(demote.statusCode).toBe(409);
    expect(demote.json<{ message: string }>().message).toContain('last enabled Admin');
    expect(
      (await api(target, admin, 'PATCH', `/api/users/${self.id}`, { disabled: true })).statusCode,
    ).toBe(409);
    expect((await api(target, admin, 'DELETE', `/api/users/${self.id}`)).statusCode).toBe(409);
    expect((await api(target, admin, 'POST', `/api/users/${self.id}/password`)).statusCode).toBe(
      409,
    );

    // With a second Admin, the first may step down.
    const other = await addUser(target, admin, { key: 'made-up-second-admin', roles: ['Admin'] });
    expect(
      (await api(target, admin, 'PATCH', `/api/users/${self.id}`, { roles: ['Modeller'] }))
        .statusCode,
    ).toBe(200);
    expect((await me(target, admin)).statusCode).toBe(401);
    const second = await firstSignIn(target, 'made-up-second-admin');
    expect((await api(target, second, 'DELETE', `/api/users/${other.id}`)).statusCode).toBe(409);
  });

  it('gives a user several roles, at least one, and signs them out only when they change', async () => {
    const target = await localApp();
    const admin = await signInAdmin(target);
    // Each once, in a stable order, whatever was sent.
    const user = await addUser(target, admin, {
      key: 'made-up-both',
      roles: ['Viewer', 'Modeller'],
    });
    expect(user.roles).toEqual(['Modeller', 'Viewer']);
    const cookie = await firstSignIn(target, 'made-up-both');
    expect((await me(target, cookie)).json<MeResponse>()).toMatchObject({
      roles: ['Modeller', 'Viewer'],
      spaces: ['viewing', 'modelling'],
    });
    const change = (roles: unknown) =>
      api(target, admin, 'PATCH', `/api/users/${user.id}`, { roles });
    for (const roles of [[], ['Superuser'], ['Viewer', 'Superuser'], 'Viewer', null]) {
      const res = await change(roles);
      expect(res.statusCode, JSON.stringify(roles)).toBe(422);
      expect(res.json<{ message: string }>().message).toContain('Choose at least one role');
    }
    expect((await change(['Viewer', 'Modeller', 'Viewer'])).json()).toMatchObject({
      user: { roles: ['Modeller', 'Viewer'] },
    });
    expect((await me(target, cookie)).statusCode).toBe(200);
    expect((await change(['Admin', 'Viewer'])).json()).toMatchObject({
      user: { roles: ['Admin', 'Viewer'] },
    });
    expect((await me(target, cookie)).statusCode).toBe(401);
  });

  it('gives each new user a random first password, once, and never logs it', async () => {
    const target = await localApp({ LOG_LEVEL: 'info' });
    const logs = captureLogs(target);
    const admin = await signInAdmin(target);
    const answers = [];
    for (const key of ['made-up-one', 'made-up-two']) {
      const res = await api(target, admin, 'POST', '/api/users', {
        email: emailOf(key),
        name: key,
        roles: ['Viewer'],
      });
      expect(res.headers['cache-control']).toBe('no-store');
      answers.push(res.json<{ user: LocalUser; password: string }>());
    }
    const passwords = answers.map((each) => each.password);
    expect(new Set(passwords).size).toBe(2);
    for (const password of passwords) {
      expect(password).toMatch(/^[2-9a-hjkmnp-z]{5}(-[2-9a-hjkmnp-z]{5}){3}$/);
    }
    const list = await api(target, admin, 'GET', '/api/users');
    for (const password of passwords) {
      expect(list.body).not.toContain(password);
      expect(logs.join('\n')).not.toContain(password);
    }
    const first = await login(target, { email: emailOf('made-up-one'), password: passwords[0] });
    expect(first.json()).toEqual({ result: 'password-change-required', profileRequired: false });
    expect(sessionOf(first)).toBe('');
  });

  it('is for Admins only', async () => {
    const target = await localApp();
    const admin = await signInAdmin(target);
    await addUser(target, admin, { key: 'made-up-modeller', roles: ['Modeller'] });
    const modeller = await firstSignIn(target, 'made-up-modeller');
    expect((await api(target, modeller, 'GET', '/api/users')).statusCode).toBe(403);
    expect(
      (
        await api(target, modeller, 'POST', '/api/users', {
          email: 'made-up-sneaky@example.com',
          name: 'Sneaky',
          roles: ['Admin'],
        })
      ).statusCode,
    ).toBe(403);
    expect((await target.inject({ method: 'GET', url: '/api/users' })).statusCode).toBe(401);
  });
});

describe('changing one’s own password', () => {
  it('needs the current password, and ends the user’s other sessions', async () => {
    const target = await localApp();
    const admin = await signInAdmin(target);
    const other = sessionOf(await login(target, { email: adminEmail, password: adminPassword }));

    const wrong = await api(target, admin, 'POST', '/api/me/password', {
      currentPassword: 'made-up-wrong-password',
      newPassword: 'made-up-brand-new-password',
    });
    expect(wrong.statusCode).toBe(422);
    const changed = await api(target, admin, 'POST', '/api/me/password', {
      currentPassword: adminPassword,
      newPassword: 'made-up-brand-new-password',
    });
    expect(changed.statusCode).toBe(204);
    expect((await me(target, admin)).statusCode).toBe(200);
    expect((await me(target, other)).statusCode).toBe(401);
    expect(
      (await login(target, { email: adminEmail, password: 'made-up-brand-new-password' })).json(),
    ).toEqual({ result: 'signed-in' });
  });
});

describe('the routes with local users', () => {
  it('each have the access they should', async () => {
    const target = await localApp();
    const admin = await signInAdmin(target);
    await addUser(target, admin, { key: 'made-up-viewer', roles: ['Viewer'] });
    const viewer = await firstSignIn(target, 'made-up-viewer');
    const expected: [string, string, number, number, number][] = [
      // method, url, signed out, Viewer, Admin
      ['GET', '/api/users', 401, 403, 200],
      ['POST', '/api/users', 401, 403, 422],
      ['PATCH', '/api/users/11111111-1111-4111-8111-111111111111', 401, 403, 422],
      ['DELETE', '/api/users/11111111-1111-4111-8111-111111111111', 401, 403, 404],
      ['POST', '/api/users/11111111-1111-4111-8111-111111111111/password', 401, 403, 404],
      ['POST', '/api/me/password', 401, 422, 422],
    ];
    for (const [method, url, out, asViewer, asAdmin] of expected) {
      const send = (cookie: string) =>
        target.inject({
          method: method as 'GET',
          url,
          headers: { origin: webOrigin, ...(cookie === '' ? {} : { cookie }) },
          ...(method === 'GET' || method === 'DELETE' ? {} : { payload: {} }),
        });
      expect((await send('')).statusCode, `${method} ${url} signed out`).toBe(out);
      expect((await send(viewer)).statusCode, `${method} ${url} as Viewer`).toBe(asViewer);
      expect((await send(admin)).statusCode, `${method} ${url} as Admin`).toBe(asAdmin);
    }
  });

  it('need a sign-in with a provider too', async () => {
    app = await buildTestApp();
    expect((await app.inject({ method: 'GET', url: '/api/users' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/sign-in-method' })).json()).toEqual({
      method: 'oidc',
      firstSignIn: false,
    });
  });
});

describe('AI agents with local users', () => {
  /** Register, authorize as the signed-in user, Allow, and exchange the code. */
  async function connectAgent(target: FastifyInstance, cookie: string): Promise<Tokens> {
    const clientId = await registerClient(target);
    const pkce = newPkce();
    const held = await target.inject({
      method: 'GET',
      url: authorizeUrl(clientId, pkce),
      headers: { cookie },
    });
    const id = heldId(held.headers.location as string);
    if (id === undefined) throw new Error(`no consent page: ${String(held.headers.location)}`);
    const decided = await decide(target, cookie, id, true);
    expect(decided.statusCode, decided.body).toBe(200);
    // No provider: straight back to the agent, with a code.
    const back = new URL(decided.json<{ location: string }>().location);
    expect(`${back.origin}${back.pathname}`).toBe(loopbackRedirect);
    const res = await form(target, '/oauth/token', {
      grant_type: 'authorization_code',
      client_id: clientId,
      code: back.searchParams.get('code') ?? '',
      redirect_uri: loopbackRedirect,
      code_verifier: pkce.verifier,
      resource,
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<Tokens>();
  }

  it('connect without a provider, and end when the user is disabled', async () => {
    const target = await localApp();
    const admin = await signInAdmin(target);
    const user = await addUser(target, admin, { key: 'made-up-architect', roles: ['Viewer'] });
    const cookie = await firstSignIn(target, 'made-up-architect');
    const tokens = await connectAgent(target, cookie);
    expect((await mcp(target, tokens.access_token, 'tools/list')).statusCode).toBe(200);

    await api(target, admin, 'PATCH', `/api/users/${user.id}`, { disabled: true });
    time += roleCheckIntervalMs + 1;
    const ended = await mcp(target, tokens.access_token, 'tools/list');
    expect(ended.statusCode).toBe(401);
  });

  it('end when the user is removed', async () => {
    const target = await localApp();
    const admin = await signInAdmin(target);
    const user = await addUser(target, admin, { key: 'made-up-architect', roles: ['Modeller'] });
    const cookie = await firstSignIn(target, 'made-up-architect');
    const tokens = await connectAgent(target, cookie);
    await api(target, admin, 'DELETE', `/api/users/${user.id}`);
    time += roleCheckIntervalMs + 1;
    expect((await mcp(target, tokens.access_token, 'tools/list')).statusCode).toBe(401);
  });
});
