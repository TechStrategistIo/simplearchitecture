import { STATUS_CODES } from 'node:http';
import fastifyHelmet from '@fastify/helmet';
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyPluginAsync,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import helmet from 'helmet';
import type { AboutResponse } from '@simplearchitecture/shared';
import { AboutService, loadAbout } from './about/about-service.js';
import { registerAuth } from './auth/auth.js';
import { roleClaimValues } from './auth/claims.js';
import { OidcClient } from './auth/oidc.js';
import { PostgresSessionStore } from './auth/postgres-sessions.js';
import { defaultSessionTimeouts, type SessionTimeouts } from './auth/sessions.js';
import { SsoService, type Provider } from './auth/sso-service.js';
import { ConfigError, oidcClientAuth, type Config } from './config.js';
import { DatabaseService } from './db/service.js';
import { errorBody } from './errors.js';
import { loadOefMapping, type OefMapping } from './oef/mapping-config.js';
import { exchangeRoutes } from './routes/exchange.js';
import { aboutRoutes } from './routes/about.js';
import { healthRoutes } from './routes/health.js';
import { meRoutes } from './routes/me.js';
import { brandingRoutes } from './routes/branding.js';
import { databaseRoutes } from './routes/database.js';
import { elementRoutes } from './routes/elements.js';
import { relationshipRoutes } from './routes/relationships.js';
import { propertyRoutes } from './routes/properties.js';
import { PropertyService } from './properties/property-service.js';
import { viewRoutes } from './routes/views.js';
import { modelRoutes } from './routes/models.js';
import { spaceRoutes } from './routes/spaces.js';
import { webAppRoutes } from './web-app.js';
import { BrandingService } from './branding/branding-service.js';
import { ElementService } from './editing/element-service.js';
import { RelationshipService } from './editing/relationship-service.js';
import { ViewService } from './views/view-service.js';
import type { ModelStore } from './storage/model-store.js';
import { PostgresModelStore } from './storage/postgres-model-store.js';
import { ModelService } from './models/model-service.js';
import { newModelLimit, uploadLimit } from './rate-limit.js';
import { AgentService, type EntraAgents } from './mcp-auth/agent-service.js';
import { EntraGraph, graphBaseFor, graphScope } from './mcp-auth/entra-graph.js';
import { mcpTokenGuard } from './mcp-auth/guard.js';
import { OAuthService } from './mcp-auth/oauth-service.js';
import { McpReadService } from './mcp/read-service.js';
import { McpWriteService } from './mcp/write-service.js';
import { mcpRoutes } from './routes/mcp.js';
import { agentRoutes } from './routes/agents.js';
import { oauthRoutes } from './routes/oauth.js';
import { logRoutes } from './routes/logs.js';
import { ssoRoutes } from './routes/sso.js';
import { userRoutes } from './routes/users.js';
import { LocalUserService } from './users/user-service.js';
import type { PasswordCost } from './users/password.js';
import { AppLogSink } from './logs/log-sink.js';
import { LogService } from './logs/log-service.js';

/** The provider from the host's OIDC_* settings, or undefined without them. */
function hostProvider(config: Config, options: AppOptions): Provider | undefined {
  if (!config.OIDC_ENABLED) return undefined;
  const issuer = options.oidcIssuer ?? config.OIDC_ISSUER;
  const clientId = config.OIDC_CLIENT_ID;
  if (issuer === undefined || clientId === undefined) {
    throw new ConfigError('OIDC_ISSUER and OIDC_CLIENT_ID are required');
  }
  return {
    issuer,
    clientId,
    rolesClaim: config.OIDC_ROLES_CLAIM,
    roleValues: roleClaimValues(config),
    oidc: new OidcClient({
      issuer,
      clientId,
      clientAuth: oidcClientAuth(config),
      redirectUri: config.AUTH_REDIRECT_URI,
      allowInsecureRequests: options.allowInsecureOidcRequests ?? false,
    }),
  };
}

/**
 * What autonomous agents need while people sign in with Entra ID, or undefined (no agents) for any
 * other provider. Made once for each provider: it caches Graph's token and the app's roles.
 */
function entraAgents(
  sso: SsoService,
  options: AppOptions,
  now: () => number,
): () => Promise<EntraAgents | undefined> {
  const made = new WeakMap<Provider, EntraAgents>();
  return async () => {
    const provider = await sso.provider();
    if (provider === undefined) return undefined;
    const known = made.get(provider);
    if (known !== undefined) return known;
    const { issuer, clientId, oidc, roleValues } = provider;
    const graphBase = options.graphBase ?? graphBaseFor(issuer);
    if (graphBase === undefined) return undefined;
    const scope = graphScope(graphBase);
    const entra: EntraAgents = {
      issuer,
      clientId,
      jwksUri: () => oidc.jwksUri(),
      directory: new EntraGraph({
        graphBase,
        clientId,
        token: () => oidc.clientCredentials(scope),
        now,
        ...(options.graphFetch === undefined ? {} : { fetch: options.graphFetch }),
      }),
      roleValues,
    };
    made.set(provider, entra);
    return entra;
  };
}

/** How long one request may take in all, body included. */
export const requestTimeoutMs = 120_000;

export interface AppOptions {
  /** Overrides OIDC_ISSUER, e.g. with a local mock provider in tests. */
  oidcIssuer?: string;
  /** Tests only: allow plain-HTTP calls to a local mock provider. */
  allowInsecureOidcRequests?: boolean;
  /**
   * Tests only: Microsoft Graph's address for a mock provider, whose issuer isn't Entra ID's, so
   * autonomous agents are accepted. Without it, Graph's address follows from OIDC_ISSUER.
   */
  graphBase?: string;
  /** Tests only: a fake Microsoft Graph. */
  graphFetch?: typeof fetch;
  sessionTimeouts?: SessionTimeouts;
  /** Clock, for tests of the session timeouts. */
  now?: () => number;
  /** Tests only: routes registered exactly like the app's own, after auth. */
  extraRoutes?: FastifyPluginAsync;
  /** Tests only: told of every route as it registers, so a test can walk them all. */
  onRoute?: (route: { method: string | string[]; url: string }) => void;
  /** The validated OEF mapping. Without it, buildApp loads it (OEF_MAPPING_PATH or the default). */
  oefMapping?: OefMapping;
  /** Where models are stored. Without it: PostgreSQL, in the database. */
  modelStore?: ModelStore;
  /**
   * An open, migrated database (tests: PGlite). Without it, buildApp connects with DATABASE_URL.
   * The caller closes a database it passes in.
   */
  database?: DatabaseService;
  /** The built web app (see web-app.ts), served for every path outside /api and /auth. */
  webApp?: Parameters<typeof webAppRoutes>[0];
  /** Tests only: the code version to serve. Without it, buildApp works it out (see about/). */
  about?: AboutResponse;
  /**
   * Where the log lines are kept for Admin → Logs (see logs/log-sink.ts). Without it, a new sink
   * on the app's database; `false` keeps none (the logs still go to standard output).
   */
  appLogs?: AppLogSink | false;
  /** Tests only: a cheaper password hash for local users. */
  passwordCost?: PasswordCost;
}

/**
 * One helmet policy for every response. The CSP suits the web app served from this origin: its
 * scripts are files (no inline script, the service worker registration included), React Flow
 * positions with inline styles, and the only form posts to /auth/logout on this origin, which
 * leaves for the provider through a page of its own (see auth/auth.ts), not a form redirect.
 */
function securityHeaders(config: Config) {
  return {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        scriptSrc: ["'self'"],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        fontSrc: ["'self'"],
        connectSrc: ["'self'"],
        workerSrc: ["'self'"],
        manifestSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        // Only where the site is https: on plain-http development it would break every request.
        upgradeInsecureRequests: config.NODE_ENV === 'production' ? [] : null,
      },
    },
    // Not helmet's no-referrer: under it a browser sends `Origin: null` with the sign-out form, and
    // the CSRF check refuses that. This sends nothing to other sites either.
    referrerPolicy: { policy: 'same-origin' as const },
    // Two years, as the HSTS preload list asks. Browsers ignore it on plain http.
    strictTransportSecurity: { maxAge: 63_072_000, includeSubDomains: true },
  };
}

/**
 * The protocol the client used, as the outermost trusted proxy saw it. Each proxy adds one
 * X-Forwarded-Proto value, the nearest last, so with N trusted proxies it is the Nth from the end
 * (the last one with one proxy, as Fastify's request.protocol). Behind Azure Front Door and an
 * ingress, the ingress reached over http says http and Front Door's https comes before it.
 */
export function clientProtocol(header: string | string[], trustedProxies: number): string {
  const values = (Array.isArray(header) ? header.join(',') : header)
    .split(',')
    .map((value) => value.trim().toLowerCase());
  return values[Math.max(values.length - Math.max(trustedProxies, 1), 0)] ?? '';
}

/**
 * Behind the host's TLS proxy in production: a request that reached the proxy over plain http is
 * sent to the https web origin (GET, HEAD) or refused. Requests straight to the container (the
 * health probe) carry no X-Forwarded-Proto and pass.
 */
function requireHttps(config: Config) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const forwarded = request.headers['x-forwarded-proto'];
    if (forwarded === undefined || clientProtocol(forwarded, config.TRUST_PROXY) === 'https')
      return;
    // Only an origin-form target (a path) can follow WEB_ORIGIN; absolute-form or `*` can't.
    if (!request.url.startsWith('/')) return reply.code(400).send(errorBody(400, 'Bad Request'));
    if (request.method === 'GET' || request.method === 'HEAD') {
      return reply.redirect(`${config.WEB_ORIGIN}${request.url}`, 301);
    }
    return reply.code(403).send(errorBody(403, 'HTTPS required'));
  };
}

/** Browser features the app never uses, switched off for it and anything it might load. */
export const permissionsPolicy = 'camera=(), microphone=(), geolocation=(), payment=(), usb=()';

/**
 * Never log the query of /auth, /oauth and /agents URLs, nor the id in /api/agents/requests/:id:
 * the callback carries the authorization code, an agent's authorize request its state, and the
 * consent page the id of the request it shows.
 */
function loggedUrl(url: string): string {
  if (url.startsWith('/api/agents/requests/')) return '/api/agents/requests/[Redacted]';
  const queryStart = url.indexOf('?');
  if (queryStart === -1 || !/^\/(o?auth|agents)\//.test(url)) return url;
  return `${url.slice(0, queryStart)}?[Redacted]`;
}

/**
 * Builds the Fastify app without listening, so tests can use `app.inject()`.
 * Plugin order matters: security headers first, then auth, then routes.
 */
export async function buildApp(config: Config, options: AppOptions = {}): Promise<FastifyInstance> {
  const isDevelopment = config.NODE_ENV === 'development';
  const now = options.now ?? Date.now;
  const oefMapping = options.oefMapping ?? loadOefMapping(config.OEF_MAPPING_PATH);
  const helmetOptions = securityHeaders(config);
  const applySecurityHeaders = helmet(helmetOptions);
  const appLogs = options.appLogs ?? new AppLogSink();

  const app = Fastify({
    // X-Forwarded-* only from the configured number of proxies, so request.ip and
    // request.protocol are the client's, not the proxy's.
    // (Fastify's own number form isn't in its types; this is the same rule.)
    trustProxy: config.TRUST_PROXY === 0 ? false : (_address, hop) => hop < config.TRUST_PROXY,
    // A request (an upload sent very slowly, say) may take this long in all. 0, Fastify's
    // default, would also switch off Node's own limit. Enough for a 10 MB OEF upload.
    requestTimeout: requestTimeoutMs,
    logger: {
      level: config.LOG_LEVEL,
      serializers: {
        req: (request: FastifyRequest) => ({
          method: request.method,
          url: loggedUrl(request.url),
          host: request.host,
          remoteAddress: request.ip,
          ...(request.socket.remotePort === undefined
            ? {}
            : { remotePort: request.socket.remotePort }),
        }),
      },
      // Defence in depth: the default serializers don't log headers, but never let credentials
      // into logs, wherever a headers object is logged (top level or one level down).
      redact: {
        paths: [
          'headers.authorization',
          'headers.cookie',
          'headers["set-cookie"]',
          '*.headers.authorization',
          '*.headers.cookie',
          '*.headers["set-cookie"]',
          // The database URL holds its password: never log either.
          'DATABASE_URL',
          '*.DATABASE_URL',
          'password',
          '*.password',
          'connectionString',
          '*.connectionString',
        ],
        censor: '[Redacted]',
      },
      // Each line, as written (redacted), is also queued for the database (Admin → Logs).
      ...(appLogs === false ? {} : { hooks: { streamWrite: appLogs.hook } }),
    },
    // Errors Fastify raises before routing (e.g. a malformed URL) skip every hook, so add the
    // security headers here and answer with the standard error body (no echo of the URL).
    frameworkErrors: (error, request, reply) => {
      applySecurityHeaders(request.raw, reply.raw, () => undefined);
      reply.raw.setHeader('permissions-policy', permissionsPolicy);
      const statusCode =
        error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500
          ? error.statusCode
          : 400;
      request.log.info({ code: error.code }, 'request rejected before routing');
      // The handler is generic over the route's types; this one has none.
      void (reply as FastifyReply)
        .code(statusCode)
        .send(errorBody(statusCode, STATUS_CODES[statusCode] ?? 'Error'));
    },
  });

  // 1. Security headers.
  await app.register(fastifyHelmet, helmetOptions);
  // Set first, so every answer has it: routes, errors and not-found alike.
  app.addHook('onRequest', async (_request, reply) => {
    void reply.header('permissions-policy', permissionsPolicy);
  });
  if (config.NODE_ENV === 'production' && config.TRUST_PROXY > 0) {
    app.addHook('onRequest', requireHttps(config));
  }

  // 2. Error and not-found handlers. They must be set before any plugin registers routes:
  //    a route keeps the error handler that was in place when its plugin loaded.
  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send(errorBody(404, 'Not Found'));
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const statusCode =
      error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 600
        ? error.statusCode
        : 500;

    if (statusCode >= 500) {
      request.log.error({ err: error }, 'request failed');
    } else {
      request.log.info({ err: error }, 'request rejected');
    }

    // Client errors (validation, bad JSON) carry safe, Fastify-generated messages.
    // Server errors only reveal their message in development. Stack traces never leave the server.
    const message = statusCode < 500 || isDevelopment ? error.message : 'Internal Server Error';
    return reply.code(statusCode).send(errorBody(statusCode, message));
  });

  // PostgreSQL for models and sessions, migrated before the API listens. Throws
  // DatabaseStartError (DATABASE_URL missing too) or MigrationError, so the API doesn't start.
  const database = options.database ?? (await DatabaseService.connect(config, app.log));
  if (options.database === undefined) app.addHook('onClose', () => database.close());
  const { db } = database;
  if (appLogs !== false) {
    appLogs.attach(db);
    // Added after the database's: onClose hooks run last-added first, so the queue is written
    // before the database closes.
    app.addHook('onClose', () => appLogs.close());
  }
  const logs = new LogService(db, app.log, now);
  const modelStore = options.modelStore ?? (await PostgresModelStore.open(db, { log: app.log }));

  if (options.onRoute) {
    const { onRoute } = options;
    app.addHook('onRoute', (route) => {
      onRoute({ method: route.method, url: route.url });
    });
  }

  const timeouts = options.sessionTimeouts ?? defaultSessionTimeouts;
  const sessions = new PostgresSessionStore(db, { timeouts, now, log: app.log });

  // How people sign in: with the provider in the host's OIDC_* settings, or else as an Admin chose
  // in the app: local users (the start), whose first Admin is made here from
  // INITIAL_ADMIN_PASSWORD, or SSO with the settings in the database.
  const users = new LocalUserService({
    db,
    sessions,
    now,
    ...(options.passwordCost === undefined ? {} : { passwordCost: options.passwordCost }),
  });
  const recovery = !config.OIDC_ENABLED && config.SSO_RECOVERY === true;
  const sso = new SsoService({
    db,
    log: app.log,
    users,
    hostProvider: hostProvider(config, options),
    recovery,
    sessionSecret: config.SESSION_SECRET,
    redirectUri: config.AUTH_REDIRECT_URI,
    now,
    allowInsecureRequests: options.allowInsecureOidcRequests ?? false,
  });
  if (!config.OIDC_ENABLED) {
    if (recovery) {
      app.log.warn(
        { audit: 'sso-recovery', turnedOff: await sso.recover() },
        'SSO_RECOVERY: SSO is off and stays off, people sign in with local users; remove the setting when an Admin can sign in',
      );
    }
    // LOCAL_ADMIN_PASSWORD: the setting's older name.
    const initialPassword = config.INITIAL_ADMIN_PASSWORD ?? config.LOCAL_ADMIN_PASSWORD;
    const setup = await users.ensureDefaultAdmin(initialPassword, recovery);
    if (setup === 'created') {
      app.log.warn(
        { audit: 'default-admin-created' },
        'local sign-in: created an Admin with INITIAL_ADMIN_PASSWORD; their first sign-in gives a full name, an email address and a new password',
      );
    } else if (initialPassword !== undefined) {
      app.log.info(
        'local sign-in: INITIAL_ADMIN_PASSWORD (or LOCAL_ADMIN_PASSWORD) is not used (there are users) and can be removed',
      );
    }
  }

  // AI agents (MCP) connect through the app's own OAuth server. The user's roles are read again
  // while an agent is connected: from the sign-in provider, or from the local users.
  const oauth = new OAuthService({
    db,
    webOrigin: config.WEB_ORIGIN,
    now,
    log: app.log,
    sessionSecret: config.SESSION_SECRET,
    provider: sso.roleSource(),
  });
  oauth.startSweeping();
  app.addHook('onClose', () => {
    oauth.close();
  });

  // Autonomous agents (an Entra Agent ID, or another service principal with client credentials)
  // call /mcp with Entra's own tokens: only when people sign in with Entra ID. Each is checked at
  // Microsoft Graph, with the app's own client credentials (see mcp-auth/agent-service.ts).
  const agents = new AgentService({
    db,
    now,
    log: app.log,
    entra: entraAgents(sso, options, now),
  });
  agents.startSweeping();
  app.addHook('onClose', () => {
    agents.close();
  });

  // 3. Auth: sessions, the CSRF check and the access guard on every route, and /auth/*.
  sessions.startSweeping();
  app.addHook('onClose', () => sessions.close());
  const { startAgentSignIn, startSession, clearSession, startSsoTest } = await registerAuth(app, {
    config,
    sso,
    users,
    sessions,
    now,
    mcpGuard: mcpTokenGuard(oauth, now, agents),
    oauth,
  });

  // 4. Routes. Each declares its access rule (see auth/access.ts).
  await app.register(healthRoutes);
  const about = options.about ?? loadAbout({ nodeEnv: config.NODE_ENV });
  app.log.info(about, 'code version');
  await app.register(aboutRoutes(new AboutService(about)));
  await app.register(meRoutes(sso));
  await app.register(userRoutes(users, sso, now));
  await app.register(ssoRoutes(sso, { startSession, clearSession, startSsoTest }, now));
  await app.register(spaceRoutes);
  // One upload budget per user across all upload routes (see rate-limit.ts).
  const uploads = uploadLimit(now);
  await app.register(exchangeRoutes(oefMapping, uploads));
  await app.register(
    modelRoutes({
      store: modelStore,
      service: new ModelService(modelStore),
      mapping: oefMapping,
      uploadLimit: uploads,
      newModelLimit: newModelLimit(now),
    }),
  );
  const properties = new PropertyService(db);
  await app.register(propertyRoutes(properties));
  const elementService = new ElementService(modelStore);
  const relationshipService = new RelationshipService(modelStore);
  await app.register(elementRoutes(elementService));
  await app.register(relationshipRoutes(relationshipService));
  const views = new ViewService(modelStore, properties);
  await app.register(viewRoutes(views));
  await app.register(databaseRoutes(database, now));
  await app.register(logRoutes(logs));
  await app.register(brandingRoutes(new BrandingService(db), uploads));
  await app.register(
    oauthRoutes({
      service: oauth,
      webOrigin: config.WEB_ORIGIN,
      now,
    }),
  );
  await app.register(agentRoutes(oauth, startAgentSignIn, agents, now));
  await app.register(
    mcpRoutes({
      service: new McpReadService(modelStore, properties, views),
      writes: new McpWriteService(elementService, relationshipService, now),
      logs,
      resource: oauth.addresses.resource,
      now,
    }),
  );
  if (options.extraRoutes) await app.register(options.extraRoutes);
  // Last: the web app answers only what no API route does.
  if (options.webApp) await app.register(webAppRoutes(options.webApp));

  return app;
}
