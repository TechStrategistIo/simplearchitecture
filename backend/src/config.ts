import { maxPasswordLength, minPasswordLength, passwordProblem } from '@simplearchitecture/shared';
import { z } from 'zod';
import { parseDatabaseUrl } from './db/connection.js';
import type { WorkloadIdentity } from './db/entra-token.js';

// Says "is required" for a missing variable; other problems keep their specific message.
const required = {
  error: (issue: { input?: unknown }) => (issue.input === undefined ? 'is required' : undefined),
};
const httpUrl = z.url({ protocol: /^https?$/, ...required });
// A role value as the provider puts it in the ID token. It may hold spaces (a group name, say).
const roleMessage = 'must be one role value of 1 to 250 characters';
export const roleValue = z.string().trim().min(1, roleMessage).max(250, roleMessage);
/** In production, SESSION_SECRET needs this many different characters (it rules out "aaaa…"). */
export const minSessionSecretCharacters = 10;

// The rules (TLS for any host but this machine, no weakening sslmode) are in db/connection.ts.
// Its messages never contain the URL, which holds the password.
function checkDatabaseUrl(value: string, context: z.RefinementCtx): void {
  const parsed = parseDatabaseUrl(value);
  if (!parsed.ok) context.addIssue({ code: 'custom', message: parsed.message });
}
const databaseUrl = z.string().superRefine(checkDatabaseUrl);

// One value giving two roles would quietly hand out the higher one.
function rolesDiffer(config: {
  OIDC_ROLE_ADMIN: string;
  OIDC_ROLE_MODELLER: string;
  OIDC_ROLE_VIEWER: string;
}): boolean {
  return (
    new Set([config.OIDC_ROLE_ADMIN, config.OIDC_ROLE_MODELLER, config.OIDC_ROLE_VIEWER]).size === 3
  );
}
const rolesDifferIssue = {
  error: 'OIDC_ROLE_ADMIN, OIDC_ROLE_MODELLER and OIDC_ROLE_VIEWER must all differ',
  path: ['OIDC_ROLE_VIEWER'],
};

// The provider's issuer, kept exactly as written: a trailing slash matters to some providers, and
// the discovered issuer must equal it (auth/oidc.ts). No query, fragment or credentials (OIDC
// Discovery). Plain http only for the tests' local mock provider.
export function issuerSetting(protocol: RegExp) {
  return z.url({ protocol, ...required }).refine((value) => {
    if (!URL.canParse(value)) return true; // z.url has said so.
    const url = new URL(value);
    // On the text too: the parsed address hides an empty query, fragment or user name.
    if (/[?#]|^[^/]*\/\/[^/]*@/.test(value)) return false;
    return url.search === '' && url.hash === '' && url.username === '' && url.password === '';
  }, "must be the provider's issuer address, with no query, fragment or user name");
}

// One top-level claim, by its exact name. A long name is fine: Auth0's custom claims are addresses.
const rolesClaimMessage = 'must be the name of one claim, 1 to 250 characters';
export const rolesClaim = z
  .string(required)
  .trim()
  .min(1, rolesClaimMessage)
  .max(250, rolesClaimMessage);
// Any provider's own form: not only Entra's GUIDs.
export const clientIdSetting = z.string(required).trim().min(1, 'must not be empty');

// How the app proves itself at the provider's token endpoint. Unset or `secret`: OIDC_CLIENT_SECRET.
// `federated`: a token the platform issues to the workload, sent as a client assertion (an Entra ID
// federated credential), so there is no secret to store or rotate. OIDC_CLIENT_ASSERTION_FILE is the
// path of that token. Without it, AZURE_FEDERATED_TOKEN_FILE, which Azure Workload Identity sets.
const clientAuthSetting = z
  .enum(['secret', 'federated'], { error: 'must be secret or federated' })
  .optional();
const clientSecretSetting = z.string().min(1).optional();
// Development and the image: a required setting of its own, in its place in the list of problems,
// unless the federated credential replaces it.
function clientSecretFor(federated: boolean) {
  return federated ? clientSecretSetting : z.string(required).min(1);
}
const tokenFileSetting = z.string().trim().min(1, 'must not be empty').optional();

interface ClientAuthSettings {
  OIDC_CLIENT_AUTH?: 'secret' | 'federated' | undefined;
  OIDC_CLIENT_SECRET?: string | undefined;
  OIDC_CLIENT_ASSERTION_FILE?: string | undefined;
  AZURE_FEDERATED_TOKEN_FILE?: string | undefined;
}

/** The token file for sign-in. The database sign-in reads AZURE_FEDERATED_TOKEN_FILE only. */
function clientAssertionFile(config: ClientAuthSettings): string | undefined {
  return config.OIDC_CLIENT_ASSERTION_FILE ?? config.AZURE_FEDERATED_TOKEN_FILE;
}

// The federated credential needs the token. Runs with the other problems, so it is listed with them.
function checkFederatedTokenFile(config: ClientAuthSettings, context: z.RefinementCtx): void {
  if (config.OIDC_CLIENT_AUTH === 'federated' && clientAssertionFile(config) === undefined) {
    context.addIssue({
      code: 'custom',
      message:
        'is required when OIDC_CLIENT_AUTH is federated, unless AZURE_FEDERATED_TOKEN_FILE is set (Azure Workload Identity sets it on the pod)',
      path: ['OIDC_CLIENT_ASSERTION_FILE'],
    });
  }
}

// Tests: the client secret is required unless the federated credential is chosen.
function checkClientAuth(config: ClientAuthSettings, context: z.RefinementCtx): void {
  checkFederatedTokenFile(config, context);
  if (config.OIDC_CLIENT_AUTH !== 'federated' && config.OIDC_CLIENT_SECRET === undefined) {
    context.addIssue({ code: 'custom', message: 'is required', path: ['OIDC_CLIENT_SECRET'] });
  }
}
const alongsideOtherProblems = { when: () => true };

// Optional. `false`: no OpenID Connect provider; people sign in with an email address and password
// the app keeps (Admin → Users & SSO), and the OIDC_* settings are not read. `true`: the provider. Left out:
// the provider when any of its settings is set, else local users (see oidcEnabled).
const oidcEnabledSetting = z.stringbool({ error: 'must be true or false' });
// With local users: the first password of the first Admin, whom the app creates when it has no
// users. Read only then; that first sign-in gives a full name, an email address and a new password.
// LOCAL_ADMIN_PASSWORD is its older name, still read for hosts that set it.
const initialAdminPasswordSetting = z
  .string()
  .refine(
    (value) => passwordProblem(value) === undefined,
    `must be ${String(minPasswordLength)} to ${String(maxPasswordLength)} characters`,
  )
  .optional();

// With SSO set up in the app (Admin → Users & SSO): true turns it off at startup and keeps it off, for
// when the provider no longer works. INITIAL_ADMIN_PASSWORD then also gives a new first Admin.
const ssoRecoverySetting = z.stringbool({ error: 'must be true or false' }).optional();

/**
 * Whether the configuration signs in with an OpenID Connect provider. OIDC_ENABLED decides when it
 * is set. Without it, any provider setting, an old name included, means the provider: a host that
 * uses one keeps it, and one that is half configured is told what is missing instead of quietly
 * opening with local users. With none of them, local users, or SSO once an Admin turns it on in the
 * app (see auth/sso-service.ts).
 */
function oidcEnabled(env: NodeJS.ProcessEnv): boolean {
  const set = withoutEmpty(env);
  const value = set.OIDC_ENABLED;
  if (value === undefined) {
    return [...oidcOnlySettings, ...Object.keys(renamedSettings)].some((name) => name in set);
  }
  const parsed = oidcEnabledSetting.safeParse(value);
  // An unreadable value is reported by the OIDC schema, which reads it too.
  return !parsed.success || parsed.data;
}

// Tests: the provider settings are required while OIDC_ENABLED is on.
function checkOidcSettings(
  config: {
    OIDC_ENABLED: boolean;
    OIDC_ISSUER?: string | undefined;
    OIDC_CLIENT_ID?: string | undefined;
  },
  context: z.RefinementCtx,
): void {
  if (!config.OIDC_ENABLED) return;
  for (const name of ['OIDC_ISSUER', 'OIDC_CLIENT_ID'] as const) {
    if (config[name] === undefined) {
      context.addIssue({ code: 'custom', message: 'is required', path: [name] });
    }
  }
}

// How the app signs in to PostgreSQL. Unset or `password`: the password in DATABASE_URL. `entra`:
// Microsoft Entra sign-in (Azure Database for PostgreSQL) with an access token got through the
// workload identity, so DATABASE_URL names the Entra role and holds no password. Azure Workload
// Identity sets AZURE_CLIENT_ID, AZURE_TENANT_ID, AZURE_AUTHORITY_HOST and AZURE_FEDERATED_TOKEN_FILE.
const databaseAuthSetting = z
  .enum(['password', 'entra'], { error: 'must be password or entra' })
  .optional();
const azureIdSetting = z.string().trim().min(1, 'must not be empty').optional();
const authorityHostSetting = z.url({ protocol: /^https$/ }).optional();
const defaultAuthorityHost = 'https://login.microsoftonline.com/';
const databaseIdentitySettings = [
  'AZURE_CLIENT_ID',
  'AZURE_TENANT_ID',
  'AZURE_FEDERATED_TOKEN_FILE',
] as const;

interface DatabaseAuthSettings {
  DATABASE_URL?: string | undefined;
  DATABASE_AUTH?: 'password' | 'entra' | undefined;
  AZURE_CLIENT_ID?: string | undefined;
  AZURE_TENANT_ID?: string | undefined;
  AZURE_AUTHORITY_HOST?: string | undefined;
  AZURE_FEDERATED_TOKEN_FILE?: string | undefined;
}

function checkDatabaseAuth(config: DatabaseAuthSettings, context: z.RefinementCtx): void {
  if (config.DATABASE_AUTH !== 'entra') return;
  for (const name of databaseIdentitySettings) {
    if (config[name] === undefined) {
      context.addIssue({
        code: 'custom',
        message:
          'is required when DATABASE_AUTH is entra (Azure Workload Identity sets it on the pod)',
        path: [name],
      });
    }
  }
  const parsed =
    config.DATABASE_URL === undefined ? undefined : parseDatabaseUrl(config.DATABASE_URL);
  if (parsed?.ok && parsed.connection.password !== '') {
    context.addIssue({
      code: 'custom',
      message:
        'must not hold a password when DATABASE_AUTH is entra: the user is the Entra role, its token is the password',
      path: ['DATABASE_URL'],
    });
  }
}

/** With DATABASE_AUTH=entra, the identity whose token signs in to the database; else undefined. */
export function databaseWorkloadIdentity(
  config: DatabaseAuthSettings,
): WorkloadIdentity | undefined {
  if (config.DATABASE_AUTH !== 'entra') return undefined;
  const { AZURE_CLIENT_ID, AZURE_TENANT_ID, AZURE_FEDERATED_TOKEN_FILE } = config;
  if (
    AZURE_CLIENT_ID === undefined ||
    AZURE_TENANT_ID === undefined ||
    AZURE_FEDERATED_TOKEN_FILE === undefined
  ) {
    throw new ConfigError(`DATABASE_AUTH=entra needs ${databaseIdentitySettings.join(', ')}`);
  }
  return {
    authorityHost: config.AZURE_AUTHORITY_HOST ?? defaultAuthorityHost,
    tenantId: AZURE_TENANT_ID,
    clientId: AZURE_CLIENT_ID,
    tokenFile: AZURE_FEDERATED_TOKEN_FILE,
  };
}

const databaseAuthSettings = {
  DATABASE_AUTH: databaseAuthSetting,
  AZURE_CLIENT_ID: azureIdSetting,
  AZURE_TENANT_ID: azureIdSetting,
  AZURE_AUTHORITY_HOST: authorityHostSetting,
};

/** How the OIDC client authenticates, from validated configuration. */
export type OidcClientAuth =
  { method: 'secret'; secret: string } | { method: 'federated'; tokenFile: string };

export function oidcClientAuth(config: ClientAuthSettings): OidcClientAuth {
  if (config.OIDC_CLIENT_AUTH === 'federated') {
    const tokenFile = clientAssertionFile(config);
    if (tokenFile === undefined) {
      throw new ConfigError(
        'OIDC_CLIENT_ASSERTION_FILE or AZURE_FEDERATED_TOKEN_FILE is required when OIDC_CLIENT_AUTH is federated',
      );
    }
    return { method: 'federated', tokenFile };
  }
  if (config.OIDC_CLIENT_SECRET === undefined)
    throw new ConfigError('OIDC_CLIENT_SECRET is required');
  return { method: 'secret', secret: config.OIDC_CLIENT_SECRET };
}

/**
 * Tests only (NODE_ENV=test): everything can be set, so the suite can run the real server on a
 * free port. Development and the image read a fixed set.
 */
const testSchema = z
  .object({
    // Always test here; the other modes are the type's, for the schemas below.
    NODE_ENV: z.enum(['development', 'test', 'production']),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    // 'localhost' makes Fastify listen on both 127.0.0.1 and ::1. In a container: 0.0.0.0.
    HOST: z.string().min(1).default('localhost'),
    // How many reverse proxies (e.g. the host's TLS front end) sit in front of the API. Their
    // X-Forwarded-* headers are trusted for that many hops only. 0: none, the headers are ignored.
    TRUST_PROXY: z.coerce
      .number({ error: 'must be the number of proxies in front of the API (0 for none)' })
      .int()
      .min(0)
      .max(5)
      .default(0),
    // Optional here only: tests hand buildApp a database of their own (PGlite). The API doesn't
    // start without one.
    DATABASE_URL: databaseUrl.optional(),
    ...databaseAuthSettings,
    // How long startup waits for an unreachable database (e.g. one still starting) before giving up.
    DATABASE_WAIT_SECONDS: z.coerce.number().int().min(0).max(600).default(60),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),

    // false: local users instead of an OIDC provider (the provider settings are then optional).
    OIDC_ENABLED: oidcEnabledSetting.default(true),
    INITIAL_ADMIN_PASSWORD: initialAdminPasswordSetting,
    LOCAL_ADMIN_PASSWORD: initialAdminPasswordSetting,
    SSO_RECOVERY: ssoRecoverySetting,
    // The OIDC provider.
    OIDC_ISSUER: issuerSetting(/^https?$/).optional(),
    OIDC_CLIENT_ID: clientIdSetting.optional(),
    OIDC_CLIENT_AUTH: clientAuthSetting,
    OIDC_CLIENT_SECRET: clientSecretSetting,
    OIDC_CLIENT_ASSERTION_FILE: tokenFileSetting,
    AZURE_FEDERATED_TOKEN_FILE: tokenFileSetting,
    // Derives the key that encrypts the short-lived login-state cookie.
    SESSION_SECRET: z.string(required).min(32, 'must be at least 32 characters'),
    // The ID token claim holding the roles, and the values in it that give each role. Organisations
    // name them their own way. Matched exactly (case-sensitive).
    OIDC_ROLES_CLAIM: rolesClaim.default('roles'),
    OIDC_ROLE_ADMIN: roleValue.default('Admin'),
    OIDC_ROLE_MODELLER: roleValue.default('Modeller'),
    OIDC_ROLE_VIEWER: roleValue.default('Viewer'),

    // The web app's origin. After sign-in the API only ever redirects here.
    WEB_ORIGIN: httpUrl.refine(
      (value) => new URL(value).origin === value.replace(/\/$/, ''),
      'must be an origin only, like http://localhost:5173 (no path, query or fragment)',
    ),
    // Default: the API's own address (http://localhost:3000/auth/callback), where the web app
    // runs on its own port.
    AUTH_REDIRECT_URI: httpUrl
      .refine(
        (value) => new URL(value).pathname === '/auth/callback',
        'path must be /auth/callback',
      )
      .optional(),
    COOKIE_SECURE: z.stringbool().default(true),
    // Optional: another OEF mapping config (relative to the repo root). Default:
    // config/oef-mapping.json at the repo root.
    OEF_MAPPING_PATH: z.string().optional(),
  })
  .superRefine(checkOidcSettings, alongsideOtherProblems)
  .superRefine((config, context) => {
    if (config.OIDC_ENABLED) checkClientAuth(config, context);
  }, alongsideOtherProblems)
  .superRefine(checkDatabaseAuth, alongsideOtherProblems)
  .transform(({ WEB_ORIGIN, AUTH_REDIRECT_URI, ...rest }) => ({
    ...rest,
    WEB_ORIGIN: new URL(WEB_ORIGIN).origin,
    AUTH_REDIRECT_URI: AUTH_REDIRECT_URI ?? 'http://localhost:3000/auth/callback',
  }))
  .refine(rolesDiffer, rolesDifferIssue)
  // The callback sets the host-only session cookie, which the browser must then send to the web
  // app. So the callback must be on WEB_ORIGIN's host (the port may differ, as in development).
  .refine(
    (config) => new URL(config.AUTH_REDIRECT_URI).hostname === new URL(config.WEB_ORIGIN).hostname,
    { error: "must be on WEB_ORIGIN's host", path: ['AUTH_REDIRECT_URI'] },
  );

export type Config = z.infer<typeof testSchema>;

/**
 * The settings the hosted image reads (it sets NODE_ENV=production): exactly these, all required.
 * Everything else is fixed, so a host has nothing else to get right.
 */
export const productionSettings = [
  'APP_DOMAIN',
  'DATABASE_URL',
  'OIDC_ISSUER',
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
  'SESSION_SECRET',
  'OIDC_ROLES_CLAIM',
  'OIDC_ROLE_ADMIN',
  'OIDC_ROLE_MODELLER',
  'OIDC_ROLE_VIEWER',
] as const;

/**
 * The settings development reads from .env: the image's, plus the two local ports. Exactly these,
 * all required. The web app proxies /api and /auth to the API.
 */
export const developmentSettings = [
  ...productionSettings,
  'FRONTEND_PORT',
  'BACKEND_PORT',
] as const;

/** Settings that earlier versions read. Outside tests they are ignored, with a warning. */
const retiredSettings = [
  'WEB_ORIGIN',
  'AUTH_REDIRECT_URI',
  'AUTH_POST_LOGOUT_REDIRECT_URI',
  'TRUST_PROXY',
  'COOKIE_SECURE',
  'LOG_LEVEL',
  'DATABASE_WAIT_SECONDS',
  'DATABASE_CA_FILE',
  'DATA_DIR',
  'OEF_MAPPING_PATH',
  'PORT',
  'HOST',
];

/** Settings renamed from ENTRA_*, with no fallback. Outside tests they are ignored, with a warning. */
const renamedSettings: Record<string, string> = {
  ENTRA_TENANT_ID: 'OIDC_ISSUER',
  ENTRA_CLIENT_ID: 'OIDC_CLIENT_ID',
  ENTRA_CLIENT_SECRET: 'OIDC_CLIENT_SECRET',
  ENTRA_ROLE_ADMIN: 'OIDC_ROLE_ADMIN',
  ENTRA_ROLE_MODELLER: 'OIDC_ROLE_MODELLER',
  ENTRA_ROLE_VIEWER: 'OIDC_ROLE_VIEWER',
};

const roleSetting = z.string(required).trim().min(1, roleMessage).max(250, roleMessage);

const domainLabel = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const domainPattern = new RegExp(`^${domainLabel}(?:\\.${domainLabel})*$`);

const databaseUrlSetting = z.string(required).superRefine(checkDatabaseUrl);

// The settings development and the image both read: the ten, all required (the client secret
// unless the federated credential replaces it), then the optional ones.
function sharedSettingsFor(federated: boolean) {
  return {
    // The domain only, e.g. architecture.example.com. A pasted https:// or trailing / is removed.
    APP_DOMAIN: z
      .string(required)
      .transform((value) =>
        value
          .trim()
          .replace(/^https:\/\//i, '')
          .replace(/\/$/, '')
          .toLowerCase(),
      )
      .refine(
        (value) => value.length <= 253 && domainPattern.test(value),
        'must be the domain only, like architecture.example.com (no http://, path or port)',
      ),
    DATABASE_URL: databaseUrlSetting,
    OIDC_ISSUER: issuerSetting(/^https$/),
    OIDC_CLIENT_ID: clientIdSetting,
    OIDC_CLIENT_SECRET: clientSecretFor(federated),
    SESSION_SECRET: z.string(required).min(32, 'must be at least 32 characters'),
    OIDC_ROLES_CLAIM: rolesClaim,
    OIDC_ROLE_ADMIN: roleSetting,
    OIDC_ROLE_MODELLER: roleSetting,
    OIDC_ROLE_VIEWER: roleSetting,
    // Optional (see clientAuthSetting): OIDC_CLIENT_AUTH=federated reads a token file instead
    // of OIDC_CLIENT_SECRET.
    OIDC_CLIENT_AUTH: clientAuthSetting,
    OIDC_CLIENT_ASSERTION_FILE: tokenFileSetting,
    AZURE_FEDERATED_TOKEN_FILE: tokenFileSetting,
    // Optional (see databaseAuthSetting): DATABASE_AUTH=entra signs in with the workload identity.
    ...databaseAuthSettings,
    // Optional: true, or left out.
    OIDC_ENABLED: oidcEnabledSetting.optional(),
  };
}

// With local users: no provider settings. INITIAL_ADMIN_PASSWORD is checked here when set; the app
// requires it at startup only while it has no users.
function localSettings() {
  return {
    APP_DOMAIN: sharedSettingsFor(false).APP_DOMAIN,
    DATABASE_URL: databaseUrlSetting,
    SESSION_SECRET: z.string(required).min(32, 'must be at least 32 characters'),
    OIDC_ENABLED: oidcEnabledSetting.optional(),
    INITIAL_ADMIN_PASSWORD: initialAdminPasswordSetting,
    LOCAL_ADMIN_PASSWORD: initialAdminPasswordSetting,
    SSO_RECOVERY: ssoRecoverySetting,
    AZURE_FEDERATED_TOKEN_FILE: tokenFileSetting,
    ...databaseAuthSettings,
  };
}

// The provider settings a configuration without a provider still carries (they are never used).
const localSignIn = {
  OIDC_ENABLED: false,
  OIDC_ROLES_CLAIM: 'roles',
  OIDC_ROLE_ADMIN: 'Admin',
  OIDC_ROLE_MODELLER: 'Modeller',
  OIDC_ROLE_VIEWER: 'Viewer',
} as const;

// Fixed in development and in the image.
const fixed = { LOG_LEVEL: 'info', DATABASE_WAIT_SECONDS: 60 } as const;

const portSetting = z
  .string(required)
  .regex(/^\d{1,5}$/, 'must be a port number, like 3000')
  .transform(Number)
  .refine((port) => port >= 1 && port <= 65535, 'must be a port number from 1 to 65535');

// Development's fixed values, from the domain and the two ports.
function developmentRuntime(domain: string, frontendPort: number, backendPort: number) {
  return {
    ...fixed,
    NODE_ENV: 'development' as const,
    // The web app on Vite; the sign-in callback on the API, which sets the session cookie for
    // APP_DOMAIN (cookies ignore the port). Plain http: providers allow it for localhost only.
    // Normalised as browsers send them: port 80 is left out of the Origin header.
    WEB_ORIGIN: new URL(`http://${domain}:${String(frontendPort)}`).origin,
    AUTH_REDIRECT_URI: new URL(`http://${domain}:${String(backendPort)}/auth/callback`).href,
    PORT: backendPort,
    HOST: 'localhost',
    TRUST_PROXY: 0,
    // Plain http: every browser accepts these only without Secure.
    COOKIE_SECURE: false,
  };
}

const portsDiffer = [
  (settings: { FRONTEND_PORT: number; BACKEND_PORT: number }) =>
    settings.FRONTEND_PORT !== settings.BACKEND_PORT,
  { error: 'must differ from FRONTEND_PORT', path: ['BACKEND_PORT'] },
] as [
  (settings: { FRONTEND_PORT: number; BACKEND_PORT: number }) => boolean,
  { error: string; path: string[] },
];

function developmentSchemaFor(federated: boolean) {
  return z
    .object({
      FRONTEND_PORT: portSetting,
      BACKEND_PORT: portSetting,
      ...sharedSettingsFor(federated),
    })
    .superRefine(checkFederatedTokenFile, alongsideOtherProblems)
    .superRefine(checkDatabaseAuth, alongsideOtherProblems)
    .refine(rolesDiffer, rolesDifferIssue)
    .refine(...portsDiffer)
    .transform(({ APP_DOMAIN, FRONTEND_PORT, BACKEND_PORT, ...settings }): Config => ({
      ...settings,
      ...developmentRuntime(APP_DOMAIN, FRONTEND_PORT, BACKEND_PORT),
      OIDC_ENABLED: true,
    }));
}

function localDevelopmentSchema() {
  return z
    .object({ FRONTEND_PORT: portSetting, BACKEND_PORT: portSetting, ...localSettings() })
    .superRefine(checkDatabaseAuth, alongsideOtherProblems)
    .refine(...portsDiffer)
    .transform(({ APP_DOMAIN, FRONTEND_PORT, BACKEND_PORT, ...settings }): Config => ({
      ...settings,
      ...developmentRuntime(APP_DOMAIN, FRONTEND_PORT, BACKEND_PORT),
      ...localSignIn,
    }));
}

// Optional in the image: how many proxies sit in front of it, each adding its X-Forwarded-* values.
// 1 (the default) for one https proxy (App Service, Container Apps, Caddy, ...); 2 behind a CDN or
// front door that reaches an ingress over http, as on AKS behind Azure Front Door.
const productionTrustProxySetting = z.coerce
  .number({ error: 'must be the number of proxies in front of the API, 1 to 5' })
  .int()
  .min(1, 'must be the number of proxies in front of the API, 1 to 5')
  .max(5, 'must be the number of proxies in front of the API, 1 to 5')
  .optional();
/** Settings the image reads when they are set. */
export const optionalProductionSettings = ['TRUST_PROXY', 'OIDC_ENABLED'] as const;

/**
 * With local users, the settings the image requires: no provider settings. INITIAL_ADMIN_PASSWORD
 * is for the first start (required by the app only while it has no users).
 */
export const localProductionSettings = ['APP_DOMAIN', 'DATABASE_URL', 'SESSION_SECRET'] as const;
export const localDevelopmentSettings = [
  ...localProductionSettings,
  'FRONTEND_PORT',
  'BACKEND_PORT',
] as const;
/** Settings local sign-in reads when they are set. */
const optionalLocalSettings = [
  'OIDC_ENABLED',
  'INITIAL_ADMIN_PASSWORD',
  'LOCAL_ADMIN_PASSWORD',
  'SSO_RECOVERY',
];
/** The provider settings, not read with local users. */
const oidcOnlySettings = [
  'OIDC_ISSUER',
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
  'OIDC_CLIENT_AUTH',
  'OIDC_CLIENT_ASSERTION_FILE',
  'OIDC_ROLES_CLAIM',
  'OIDC_ROLE_ADMIN',
  'OIDC_ROLE_MODELLER',
  'OIDC_ROLE_VIEWER',
];

// The image's fixed values, from the domain and the number of proxies.
function productionRuntime(domain: string, trustProxy: number | undefined) {
  const origin = `https://${domain}`;
  return {
    ...fixed,
    NODE_ENV: 'production' as const,
    WEB_ORIGIN: origin,
    AUTH_REDIRECT_URI: `${origin}/auth/callback`,
    // The image's port, behind https proxies (one unless TRUST_PROXY says otherwise).
    PORT: 8080,
    HOST: '0.0.0.0',
    TRUST_PROXY: trustProxy ?? 1,
    COOKIE_SECURE: true,
  };
}

// Not obviously guessable. A random secret (`openssl rand -base64 48`, or even hex) has far more
// different characters than this.
const strongSessionSecret = [
  (config: { SESSION_SECRET: string }) =>
    new Set(config.SESSION_SECRET).size >= minSessionSecretCharacters,
  {
    error: `is too weak: use a random value (at least ${String(minSessionSecretCharacters)} different characters)`,
    path: ['SESSION_SECRET'],
  },
] as [(config: { SESSION_SECRET: string }) => boolean, { error: string; path: string[] }];

function productionSchemaFor(federated: boolean) {
  return z
    .object({ ...sharedSettingsFor(federated), TRUST_PROXY: productionTrustProxySetting })
    .superRefine(checkFederatedTokenFile, alongsideOtherProblems)
    .superRefine(checkDatabaseAuth, alongsideOtherProblems)
    .refine(rolesDiffer, rolesDifferIssue)
    .refine(...strongSessionSecret)
    .refine((config) => config.SESSION_SECRET !== config.OIDC_CLIENT_SECRET, {
      error: 'must not be the same as OIDC_CLIENT_SECRET',
      path: ['SESSION_SECRET'],
    })
    .transform(({ APP_DOMAIN, TRUST_PROXY, ...settings }): Config => ({
      ...settings,
      ...productionRuntime(APP_DOMAIN, TRUST_PROXY),
      OIDC_ENABLED: true,
    }));
}

function localProductionSchema() {
  return z
    .object({ ...localSettings(), TRUST_PROXY: productionTrustProxySetting })
    .superRefine(checkDatabaseAuth, alongsideOtherProblems)
    .refine(...strongSessionSecret)
    .refine(
      (config) =>
        config.SESSION_SECRET !== config.INITIAL_ADMIN_PASSWORD &&
        config.SESSION_SECRET !== config.LOCAL_ADMIN_PASSWORD,
      { error: 'must not be the same as INITIAL_ADMIN_PASSWORD', path: ['SESSION_SECRET'] },
    )
    .transform(({ APP_DOMAIN, TRUST_PROXY, ...settings }): Config => ({
      ...settings,
      ...productionRuntime(APP_DOMAIN, TRUST_PROXY),
      ...localSignIn,
    }));
}

// With a provider, and without OIDC_CLIENT_AUTH=federated, exactly the schemas of the ten required
// settings.
const schemas = {
  development: {
    standard: developmentSchemaFor(false),
    federated: developmentSchemaFor(true),
    local: localDevelopmentSchema(),
  },
  production: {
    standard: productionSchemaFor(false),
    federated: productionSchemaFor(true),
    local: localProductionSchema(),
  },
};

/** OIDC_CLIENT_AUTH=federated: the client secret is not read. */
function isFederated(env: NodeJS.ProcessEnv): boolean {
  return withoutEmpty(env).OIDC_CLIENT_AUTH === 'federated';
}

/** Which schema reads the settings: without a provider, with its secret, or federated. */
function signInKind(env: NodeJS.ProcessEnv): 'standard' | 'federated' | 'local' {
  if (!oidcEnabled(env)) return 'local';
  return isFederated(env) ? 'federated' : 'standard';
}

/** Whether the settings sign in with local users: OIDC_ENABLED=false, or no provider settings. */
export function isLocalSignIn(env: NodeJS.ProcessEnv = process.env): boolean {
  return !oidcEnabled(env);
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

// Treat empty strings as unset (e.g. `DATABASE_URL=` in a .env file).
function withoutEmpty(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== ''),
  );
}

function parseEnv<T extends z.ZodType>(schema: T, env: NodeJS.ProcessEnv, hint = ''): z.infer<T> {
  const result = schema.safeParse(withoutEmpty(env));
  if (!result.success) {
    // prettifyError names the field and the rule, never the received value, so secrets stay out.
    throw new ConfigError(`Invalid configuration:\n${z.prettifyError(result.error)}${hint}`);
  }
  return result.data;
}

const modes = ['development', 'test', 'production'] as const;
type Mode = (typeof modes)[number];

// Unset means development (npm run dev); the image sets production and the test runner test.
function modeOf(env: NodeJS.ProcessEnv): Mode {
  const mode = env.NODE_ENV === undefined || env.NODE_ENV === '' ? 'development' : env.NODE_ENV;
  if (!(modes as readonly string[]).includes(mode)) {
    throw new ConfigError(
      'Invalid configuration:\n✖ must be development, test or production\n  → at NODE_ENV',
    );
  }
  return mode as Mode;
}

/** Each old setting that is still set and its replacement. Names only, never values. */
export function replacedSettings(
  env: NodeJS.ProcessEnv = process.env,
): { setting: string; replacement: string }[] {
  if (modeOf(env) === 'test') return [];
  const set = withoutEmpty(env);
  return Object.entries(renamedSettings)
    .filter(([setting]) => setting in set)
    .map(([setting, replacement]) => ({ setting, replacement }));
}

// A host still on the old names sees exactly what to change, next to the "is required" problems.
function renameHint(env: NodeJS.ProcessEnv): string {
  return replacedSettings(env)
    .map(({ setting, replacement }) =>
      setting === 'ENTRA_TENANT_ID'
        ? `\n${setting} is no longer read: set ${replacement} to the full address, for Entra ID https://login.microsoftonline.com/<tenant id>/v2.0.`
        : `\n${setting} is no longer read: set ${replacement}.`,
    )
    .join('');
}

// Only for a host that chose one of them: a standard configuration's messages stay as they were.
function alternativeSignInHint(env: NodeJS.ProcessEnv): string {
  const set = withoutEmpty(env);
  if (set.OIDC_CLIENT_AUTH === undefined && set.DATABASE_AUTH === undefined) return '';
  return (
    '\nWith OIDC_CLIENT_AUTH=federated, the token file in OIDC_CLIENT_ASSERTION_FILE (or else AZURE_FEDERATED_TOKEN_FILE) replaces OIDC_CLIENT_SECRET.' +
    '\nWith DATABASE_AUTH=entra, DATABASE_URL holds no password: AZURE_CLIENT_ID, AZURE_TENANT_ID and AZURE_FEDERATED_TOKEN_FILE sign in.'
  );
}

// How the settings came to mean local users, for a host that meant to use its provider.
const localSignInHint = 'With local users (OIDC_ENABLED=false, or no OIDC_* settings),';

/** Validates configuration from environment variables. Throws a ConfigError listing every problem. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const mode = modeOf(env);
  if (mode === 'test') return parseEnv(testSchema, env);
  const kind = signInKind(env);
  if (mode === 'development') {
    if (kind === 'local') {
      return parseEnv(
        schemas.development.local,
        env,
        `\n${localSignInHint} development reads these settings from .env, all required: ${localDevelopmentSettings.join(', ')}; and INITIAL_ADMIN_PASSWORD while there are no users.${alternativeSignInHint(env)}`,
      );
    }
    return parseEnv(
      schemas.development[kind],
      env,
      `${renameHint(env)}\nDevelopment reads exactly these settings from .env, all required: ${developmentSettings.join(', ')}.${alternativeSignInHint(env)}`,
    );
  }
  if (kind === 'local') {
    return parseEnv(
      schemas.production.local,
      env,
      `\n${localSignInHint} the image reads these settings, all required: ${localProductionSettings.join(', ')}; and INITIAL_ADMIN_PASSWORD while there are no users.${alternativeSignInHint(env)}`,
    );
  }
  const moved =
    env.APP_DOMAIN === undefined && env.WEB_ORIGIN !== undefined
      ? '\nWEB_ORIGIN is no longer read: set APP_DOMAIN to the domain only, like architecture.example.com.'
      : '';
  return parseEnv(
    schemas.production[kind],
    env,
    `${moved}${renameHint(env)}\nThe image reads exactly these settings, all required: ${productionSettings.join(', ')}.${alternativeSignInHint(env)}`,
  );
}

/** Outside tests: the settings that are set but not read, so startup can say they are ignored. */
export function ignoredSettings(env: NodeJS.ProcessEnv = process.env): string[] {
  const mode = modeOf(env);
  if (mode === 'test') return [];
  const local = !oidcEnabled(env);
  const clientAuth = ['OIDC_CLIENT_AUTH', 'OIDC_CLIENT_ASSERTION_FILE'];
  let read: readonly string[];
  if (local) {
    read =
      mode === 'production'
        ? [...localProductionSettings, ...optionalLocalSettings, 'TRUST_PROXY']
        : [...localDevelopmentSettings, ...optionalLocalSettings];
  } else {
    read =
      mode === 'production'
        ? [...productionSettings, ...optionalProductionSettings, ...clientAuth]
        : [...developmentSettings, 'OIDC_ENABLED', ...clientAuth];
  }
  const set = withoutEmpty(env);
  // Only one of the two is used: the federated credential's token file, or the client secret.
  const unused = isFederated(env) ? 'OIDC_CLIENT_SECRET' : 'OIDC_CLIENT_ASSERTION_FILE';
  const candidates = new Set([
    ...developmentSettings,
    ...retiredSettings,
    ...oidcOnlySettings,
    'INITIAL_ADMIN_PASSWORD',
    'LOCAL_ADMIN_PASSWORD',
    'SSO_RECOVERY',
  ]);
  return [...candidates].filter((name) => name in set && (!read.includes(name) || name === unused));
}

export type DatabaseConfig = Pick<
  Config,
  | 'DATABASE_URL'
  | 'DATABASE_WAIT_SECONDS'
  | 'DATABASE_AUTH'
  | 'AZURE_CLIENT_ID'
  | 'AZURE_TENANT_ID'
  | 'AZURE_AUTHORITY_HOST'
  | 'AZURE_FEDERATED_TOKEN_FILE'
>;

/** The database settings only, for the `db:*` commands. Throws a ConfigError. */
export function loadDatabaseConfig(env: NodeJS.ProcessEnv = process.env): DatabaseConfig {
  return parseEnv(
    z
      .object({
        DATABASE_URL: databaseUrlSetting,
        ...databaseAuthSettings,
        AZURE_FEDERATED_TOKEN_FILE: tokenFileSetting,
      })
      .superRefine(checkDatabaseAuth, alongsideOtherProblems)
      .transform((settings) => ({
        ...settings,
        DATABASE_WAIT_SECONDS: fixed.DATABASE_WAIT_SECONDS,
      })),
    env,
  );
}
