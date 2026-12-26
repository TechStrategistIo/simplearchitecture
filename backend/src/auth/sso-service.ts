import { randomUUID } from 'node:crypto';
import {
  roles,
  type Role,
  type SsoSettings,
  type SsoTestOutcome,
} from '@simplearchitecture/shared';
import { z } from 'zod';
import { clientIdSetting, issuerSetting, roleValue, rolesClaim } from '../config.js';
import type { Db, Queryable } from '../db/db.js';
import type { RoleSource } from '../mcp-auth/oauth-service.js';
import type { LocalUserService } from '../users/user-service.js';
import { describeError, userFromClaims } from './claims.js';
import { clientRefused, OidcClient, type LoginChecks } from './oidc.js';
import { Sealer } from './seal.js';
import type { SessionUser } from './sessions.js';

/**
 * How people sign in, which can change while the app runs: with an OpenID Connect provider (SSO) or
 * with local users, never both. The host's OIDC_* settings come first. Without them, an Admin sets
 * SSO up in the app and it is kept in the database, so every instance follows the same choice.
 *
 * Neither direction can lock everyone out. SSO is turned on (or its settings changed) only with
 * settings that a test sign-in at the provider just gave the Admin role with. The test itself changes
 * nothing for anyone; putting the settings in use is a second step. SSO is turned off only with a
 * local Admin's password. SSO_RECOVERY is the host's way back in when the provider no longer works.
 */

/** A provider people can sign in with. */
export interface Provider {
  issuer: string;
  clientId: string;
  rolesClaim: string;
  /** The claim value that gives each role. */
  roleValues: Record<Role, string>;
  oidc: OidcClient;
}

/** `revision` changes whenever the way of signing in does, so a sign-in begun before is refused. */
export type ActiveSignIn =
  | { method: 'local'; revision: string }
  /** `provider` is undefined when its client secret can't be read (SESSION_SECRET was changed). */
  | { method: 'oidc'; revision: string; provider: Provider | undefined };

/** A refused request, with a message for the user (never internals). */
export class SsoRequestError extends Error {
  override name = 'SsoRequestError';
  constructor(
    readonly statusCode: 409 | 422,
    message: string,
  ) {
    super(message);
  }
}

export interface SsoLog {
  info(details: object, message: string): void;
  warn(details: object, message: string): void;
  error(details: object, message: string): void;
}

export interface SsoOptions {
  db: Db;
  log: SsoLog;
  users: LocalUserService;
  /** From the host's OIDC_* settings: used instead of anything set up in the app. */
  hostProvider?: Provider | undefined;
  /** SSO_RECOVERY: SSO set up in the app stays off. */
  recovery: boolean;
  /** SESSION_SECRET: the client secret is stored encrypted with a key from it. */
  sessionSecret: string;
  redirectUri: string;
  now: () => number;
  /** Tests only: a mock provider over plain http. */
  allowInsecureRequests?: boolean;
}

interface Actor {
  id: string;
  name: string;
}

interface Row {
  enabled: boolean;
  revision: number;
  settings: unknown;
  client_secret: string | null;
  draft_id: string | null;
  draft: unknown;
  draft_secret: string | null;
  /** The draft that was last tested with success: this draft only when it equals `draft_id`. */
  tested_id: string | null;
  tested_at: Date | null;
  /** The provider's id of the person who signed in for the test. */
  tested_as: string | null;
}

const columns =
  'enabled, revision, settings, client_secret, draft_id, draft, draft_secret, tested_id, tested_at, tested_as';

/** How long after a successful test its settings can be put in use. */
const testUsableMs = 60 * 60 * 1000;

const maxAddressLength = 2000;
const maxClientIdLength = 500;
const maxSecretLength = 2000;

/** The rules are the OIDC_* settings' own, with messages for a form. */
function settingsSchema(allowHttp: boolean) {
  const issuer = issuerSetting(allowHttp ? /^https?$/ : /^https$/);
  const issuerMessage =
    "Enter the provider's issuer address: https, with no query, fragment or user name.";
  const clientIdMessage = 'Enter the client ID.';
  const value = (role: Role) => {
    const message = `Enter the value that gives the ${role} role, 1 to 250 characters.`;
    return z.string({ error: message }).trim().refine(passes(roleValue), message);
  };
  const claimMessage = 'Enter the name of the roles claim, 1 to 250 characters.';
  return z.strictObject({
    issuer: z
      .string({ error: issuerMessage })
      .trim()
      .max(maxAddressLength, issuerMessage)
      .refine(passes(issuer), issuerMessage),
    clientId: z
      .string({ error: clientIdMessage })
      .trim()
      .max(maxClientIdLength, 'The client ID is too long.')
      .refine(passes(clientIdSetting), clientIdMessage),
    rolesClaim: z.string({ error: claimMessage }).trim().refine(passes(rolesClaim), claimMessage),
    roleValues: z
      .strictObject({ Admin: value('Admin'), Modeller: value('Modeller'), Viewer: value('Viewer') })
      // One value giving two roles would quietly hand out the higher one.
      .refine(
        (values) => new Set(Object.values(values)).size === roles.length,
        'The values for Admin, Modeller and Viewer must all differ.',
      ),
  });
}

function passes(schema: z.ZodType): (value: unknown) => boolean {
  return (value) => schema.safeParse(value).success;
}

const onSchema = z.strictObject({ testId: z.uuid({ error: 'Give the id of the test.' }) });

const offSchema = z.strictObject({
  email: z.string({ error: 'Enter an email address.' }).max(1000),
  password: z.string({ error: 'Enter a password.' }).max(1000),
});

const insertAudit = `insert into audit (action, user_id, user_name, details)
  values ($1, $2, $3, $4::text::jsonb)`;

export const ssoHostMessage = "SSO is set by the host's OIDC_* settings and can't be changed here.";
export const ssoNotTestedMessage =
  "This test can't be used any more: it is over an hour old, or something changed since. Test the settings again.";
export const ssoRecoveryMessage =
  'The app was started with SSO_RECOVERY, which keeps SSO off. Remove it from the host and start the app again first.';

export class SsoService {
  readonly #options: SsoOptions;
  readonly #sealer: Sealer;
  readonly #schema: ReturnType<typeof settingsSchema>;
  /** The provider in use, made once for each revision (it caches the provider's discovery). */
  #active: Extract<ActiveSignIn, { method: 'oidc' }> | undefined;

  constructor(options: SsoOptions) {
    this.#options = options;
    this.#sealer = new Sealer(options.sessionSecret, 'sso-client-secret');
    this.#schema = settingsSchema(options.allowInsecureRequests === true);
  }

  async #row(db: Queryable, lock = false): Promise<Row | undefined> {
    const [row] = await db.query<Row>(
      `select ${columns} from sso_settings where id = 1${lock ? ' for update' : ''}`,
    );
    return row;
  }

  /** Bound to the issuer and the client id: a secret is never sent to any other provider. */
  #secretContext(settings: { issuer: string; clientId: string }): string {
    return JSON.stringify([settings.issuer, settings.clientId]);
  }

  #unseal(sealed: string | null | undefined, settings: { issuer: string; clientId: string }) {
    if (sealed == null) return undefined;
    const secret = this.#sealer.unseal(sealed, this.#secretContext(settings));
    return typeof secret === 'string' ? secret : undefined;
  }

  #provider(settings: Omit<Provider, 'oidc'>, secret: string): Provider {
    return {
      ...settings,
      oidc: new OidcClient({
        issuer: settings.issuer,
        clientId: settings.clientId,
        clientAuth: { method: 'secret', secret },
        redirectUri: this.#options.redirectUri,
        allowInsecureRequests: this.#options.allowInsecureRequests ?? false,
      }),
    };
  }

  /** How people sign in now. Read from the database each time: another instance may change it. */
  async current(): Promise<ActiveSignIn> {
    const { hostProvider } = this.#options;
    if (hostProvider !== undefined) {
      return { method: 'oidc', revision: 'host', provider: hostProvider };
    }
    const row = await this.#row(this.#options.db);
    if (row?.enabled !== true) {
      return { method: 'local', revision: `local:${String(row?.revision ?? 0)}` };
    }
    const revision = `sso:${String(row.revision)}`;
    if (this.#active?.revision === revision) return this.#active;
    const settings = this.#schema.safeParse(row.settings);
    const secret = settings.success ? this.#unseal(row.client_secret, settings.data) : undefined;
    if (!settings.success || secret === undefined) {
      this.#options.log.error(
        { revision },
        "SSO: the stored client secret can't be read (was SESSION_SECRET changed?). An Admin who is still signed in can enter it again; otherwise start with SSO_RECOVERY=true",
      );
    }
    this.#active = {
      method: 'oidc',
      revision,
      provider:
        settings.success && secret !== undefined
          ? this.#provider(settings.data, secret)
          : undefined,
    };
    return this.#active;
  }

  /** The provider people sign in with now, or undefined with local users. */
  async provider(): Promise<Provider | undefined> {
    const active = await this.current();
    return active.method === 'oidc' ? active.provider : undefined;
  }

  /** Reads an AI agent user's roles again, from the provider or from the local users. */
  roleSource(): RoleSource {
    const local = this.#options.users.roleSource();
    return {
      refresh: async (token) => {
        const active = await this.current();
        if (active.method === 'local') return local.refresh(token);
        const { provider } = active;
        // Not a refusal: the roles last read stand for a while, as when a provider is down.
        if (provider === undefined) throw new Error('the SSO client secret can not be read');
        const tokens = await provider.oidc.refresh(token);
        return {
          user: userFromClaims(tokens.claims, provider.rolesClaim, provider.roleValues),
          refreshToken: tokens.refreshToken ?? token,
        };
      },
    };
  }

  /** What Admin → Users & SSO shows. Never holds a client secret. */
  async settings(): Promise<SsoSettings> {
    const { hostProvider, recovery, redirectUri } = this.#options;
    if (hostProvider !== undefined) {
      const { issuer, clientId, rolesClaim: claim, roleValues } = hostProvider;
      return {
        enabled: true,
        managedBy: 'host',
        recovery: false,
        settings: { issuer, clientId, rolesClaim: claim, roleValues },
        hasClientSecret: true,
        draft: null,
        test: null,
        redirectUri,
      };
    }
    const row = await this.#row(this.#options.db);
    const settings = this.#schema.safeParse(row?.settings);
    const draft = this.#schema.safeParse(row?.draft);
    const tested = recovery ? undefined : this.#tested(row);
    return {
      enabled: row?.enabled === true,
      managedBy: 'app',
      recovery,
      settings: settings.success ? settings.data : null,
      hasClientSecret:
        settings.success && this.#unseal(row?.client_secret, settings.data) !== undefined,
      draft: draft.success ? draft.data : null,
      test: tested
        ? {
            id: tested.id,
            expiresAt: new Date(tested.expiresAt).toISOString(),
            signsOut: tested.signsOut,
          }
        : null,
      redirectUri,
    };
  }

  #changeable(): void {
    if (this.#options.hostProvider !== undefined) throw new SsoRequestError(409, ssoHostMessage);
    if (this.#options.recovery) throw new SsoRequestError(409, ssoRecoveryMessage);
  }

  /**
   * An Admin tries settings: keeps them as the draft and gives the provider's address for a
   * sign-in with them. Nothing changes for anyone until turnOn.
   */
  async startTest(body: unknown): Promise<{ location: URL; checks: LoginChecks; draftId: string }> {
    this.#changeable();
    const input = this.#schema
      .extend({
        clientSecret: z
          .string({ error: 'Enter the client secret.' })
          .trim()
          .max(maxSecretLength, 'The client secret is too long.')
          .optional(),
      })
      .safeParse(body);
    if (!input.success) {
      throw new SsoRequestError(
        422,
        input.error.issues[0]?.message ?? 'The settings are not valid.',
      );
    }
    const { clientSecret, ...settings } = input.data;
    const row = await this.#row(this.#options.db);
    const secret =
      clientSecret === undefined || clientSecret === ''
        ? (this.#unseal(row?.draft_secret, settings) ?? this.#unseal(row?.client_secret, settings))
        : clientSecret;
    if (secret === undefined) throw new SsoRequestError(422, 'Enter the client secret.');

    // Only the last test counts: one that can't even reach the provider ends the one before it too.
    await this.#options.db.query(
      'update sso_settings set tested_id = null, tested_at = null, tested_as = null where id = 1',
    );
    let start: Awaited<ReturnType<OidcClient['startLogin']>>;
    try {
      start = await this.#provider(settings, secret).oidc.startLogin();
    } catch (error) {
      this.#options.log.warn({ reason: describeError(error) }, 'SSO test: provider not usable');
      throw new SsoRequestError(
        422,
        "Couldn't use the provider at this issuer address. Enter it exactly as the provider names it, a / at the end included. The log says more.",
      );
    }
    const draftId = randomUUID();
    await this.#options.db.query(
      `insert into sso_settings (id, draft_id, draft, draft_secret)
       values (1, $1::uuid, $2::text::jsonb, $3)
       on conflict (id) do update
       set draft_id = excluded.draft_id, draft = excluded.draft,
           draft_secret = excluded.draft_secret, updated_at = now()`,
      [draftId, JSON.stringify(settings), this.#sealer.seal(secret, this.#secretContext(settings))],
    );
    return { location: start.url, checks: start.checks, draftId };
  }

  /**
   * The end of a test sign-in. With the Admin role, the draft counts as tested, so turnOn takes it
   * for an hour. Nothing changes for anyone.
   */
  async finishTest(
    draftId: string,
    callbackSearch: string,
    checks: LoginChecks,
    actor: Actor,
  ): Promise<SsoTestOutcome> {
    const { db, log } = this.#options;
    const row = await this.#row(db);
    const settings = this.#schema.safeParse(row?.draft);
    const secret = settings.success ? this.#unseal(row?.draft_secret, settings.data) : undefined;
    if (
      this.#options.hostProvider !== undefined ||
      this.#options.recovery ||
      row?.draft_id !== draftId ||
      !settings.success ||
      secret === undefined
    ) {
      return 'expired';
    }
    const provider = this.#provider(settings.data, secret);
    let user: SessionUser;
    try {
      const { claims } = await provider.oidc.finishLogin(callbackSearch, checks);
      user = userFromClaims(claims, provider.rolesClaim, provider.roleValues);
    } catch (error) {
      log.warn({ reason: describeError(error) }, 'SSO test: sign-in rejected');
      return clientRefused(error) ? 'client' : 'sign-in';
    }
    if (!user.roles.includes('Admin')) {
      log.warn({ roles: user.roles }, 'SSO test: the sign-in gave no Admin role');
      return 'not-admin';
    }

    // Marked once, and only while no newer test took its place.
    const marked = await db.query(
      `update sso_settings set tested_id = draft_id, tested_at = $2::timestamptz, tested_as = $3
       where id = 1 and draft_id = $1::uuid and tested_id is distinct from draft_id returning id`,
      [draftId, new Date(this.#options.now()).toISOString(), user.id],
    );
    if (marked.length === 0) return 'expired';
    log.info({ userId: actor.id, signedInAs: user.id }, 'SSO settings tested');
    return 'tested';
  }

  /** The draft, when a test of it worked and can still be used. */
  #tested(row: Row | undefined) {
    if (row === undefined || row.draft_id === null || row.tested_id !== row.draft_id) {
      return undefined;
    }
    if (row.tested_at === null) return undefined;
    const expiresAt = new Date(row.tested_at).getTime() + testUsableMs;
    const settings = this.#schema.safeParse(row.draft);
    if (
      this.#options.now() > expiresAt ||
      !settings.success ||
      this.#unseal(row.draft_secret, settings.data) === undefined
    ) {
      return undefined;
    }
    const inUse = row.enabled ? this.#schema.safeParse(row.settings).data : undefined;
    return {
      id: row.draft_id,
      issuer: settings.data.issuer,
      testedAs: row.tested_as,
      expiresAt,
      signsOut: !this.#sameProvider(inUse, settings.data),
    };
  }

  /**
   * Puts the settings of a successful test in use: SSO is on. They come from the draft, never from
   * the request, so they are exactly what was tested. The sessions and AI agent connections from
   * before end, the Admin's own included, unless only the client secret changed. Says whether they
   * did.
   */
  async turnOn(body: unknown, actor: Actor): Promise<boolean> {
    this.#changeable();
    const input = onSchema.safeParse(body);
    if (!input.success) {
      throw new SsoRequestError(422, input.error.issues[0]?.message ?? 'The request is not valid.');
    }
    const { db, log } = this.#options;
    const { action, tested } = await db.transaction(async (tx) => {
      const before = await this.#row(tx, true);
      const tested = this.#tested(before);
      if (before === undefined || tested?.id !== input.data.testId) {
        throw new SsoRequestError(409, ssoNotTestedMessage);
      }
      await tx.query(
        `update sso_settings
         set enabled = true, revision = revision + 1, settings = draft, client_secret = draft_secret,
             draft_id = null, draft = null, draft_secret = null,
             tested_id = null, tested_at = null, tested_as = null, updated_at = now()
         where id = 1`,
      );
      if (tested.signsOut) await this.#signEveryoneOut(tx);
      const action = before.enabled ? 'sso-changed' : 'sso-turned-on';
      await tx.query(insertAudit, [
        action,
        actor.id,
        actor.name,
        JSON.stringify({ issuer: tested.issuer, signedInAs: tested.testedAs }),
      ]);
      return { action, tested };
    });
    if (tested.signsOut) await this.#signEveryoneOut(db);
    log.info(
      { audit: action, userId: actor.id, signedInAs: tested.testedAs },
      action === 'sso-turned-on' ? 'SSO turned on' : 'SSO settings changed',
    );
    return tested.signsOut;
  }

  #sameProvider(a: Omit<Provider, 'oidc'> | undefined, b: Omit<Provider, 'oidc'>): boolean {
    return (
      a !== undefined &&
      a.issuer === b.issuer &&
      a.clientId === b.clientId &&
      a.rolesClaim === b.rolesClaim &&
      roles.every((role) => a.roleValues[role] === b.roleValues[role])
    );
  }

  /**
   * Sessions and connections hold a user and roles from the way of signing in that ends. Done with
   * the change, and again after it for one made in that moment (a sign-in checks the revision after
   * making its session, so one made later still ends itself).
   */
  async #signEveryoneOut(db: Queryable): Promise<void> {
    await db.query('delete from sessions');
    await db.query('delete from mcp_codes');
    await db.query('delete from mcp_connections');
  }

  /** A test doesn't outlive the way of signing in it was made in. */
  async #off(actor: Actor | undefined, action: string): Promise<boolean> {
    const { db } = this.#options;
    const changed = await db.transaction(async (tx) => {
      const rows = await tx.query<{ revision: number }>(
        `update sso_settings set enabled = false, revision = revision + 1, updated_at = now(),
             tested_id = null, tested_at = null, tested_as = null
         where id = 1 and enabled returning revision`,
      );
      if (rows.length === 0) return false;
      await this.#signEveryoneOut(tx);
      await tx.query(insertAudit, [action, actor?.id ?? null, actor?.name ?? null, '{}']);
      return true;
    });
    if (changed) await this.#signEveryoneOut(db);
    return changed;
  }

  /**
   * Turns SSO off, back to local users: only with a local Admin's email address and password, so
   * someone can sign in afterwards. The settings are kept for the next time. Gives that Admin.
   */
  async turnOff(body: unknown, actor: Actor): Promise<SessionUser> {
    this.#changeable();
    const input = offSchema.safeParse(body);
    if (!input.success) {
      throw new SsoRequestError(422, input.error.issues[0]?.message ?? 'The request is not valid.');
    }
    if ((await this.current()).method === 'local') {
      throw new SsoRequestError(409, 'SSO is already off. Reload the page.');
    }
    const signIn = await this.#options.users.signIn(input.data.email, input.data.password);
    if (signIn.kind === 'change-required') {
      throw new SsoRequestError(
        422,
        'This local user has not chosen their own password yet. Use another local Admin.',
      );
    }
    if (signIn.kind !== 'signed-in') {
      throw new SsoRequestError(
        422,
        'The email address or password of the local Admin is not right.',
      );
    }
    if (!signIn.user.roles.includes('Admin')) {
      throw new SsoRequestError(422, 'This local user is not an Admin.');
    }
    if (!(await this.#off(actor, 'sso-turned-off'))) {
      throw new SsoRequestError(409, 'SSO is already off. Reload the page.');
    }
    this.#options.log.info(
      { audit: 'sso-turned-off', userId: actor.id, signedInAs: signIn.user.id },
      'SSO turned off',
    );
    return signIn.user;
  }

  /** At startup with SSO_RECOVERY: turns SSO off. The settings are kept. */
  async recover(): Promise<boolean> {
    return this.#off(undefined, 'sso-turned-off-by-host');
  }
}
