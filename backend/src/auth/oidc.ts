import { readFile } from 'node:fs/promises';
import * as client from 'openid-client';
import type { OidcClientAuth } from '../config.js';

export interface OidcOptions {
  /** The issuer exactly as configured. Metadata is discovered from it, and must name it back. */
  issuer: string;
  clientId: string;
  /** The client secret, or the file holding the platform's token for a federated credential. */
  clientAuth: OidcClientAuth;
  redirectUri: string;
  /** Tests only: lets the client talk to a local mock provider over plain HTTP. */
  allowInsecureRequests?: boolean;
}

/** Per-login secrets kept (sealed) in the browser between /auth/login and /auth/callback. */
export interface LoginChecks {
  codeVerifier: string;
  state: string;
  nonce: string;
}

/** The ID token claims the app uses. All of them are validated by openid-client first. */
export interface IdTokenClaims {
  sub: string;
  oid?: unknown;
  name?: unknown;
  email?: unknown;
  preferred_username?: unknown;
  /** The roles claim has the name set in OIDC_ROLES_CLAIM. */
  [claim: string]: unknown;
}

/** The provider can't be used as configured. The message holds no secret or token. */
export class OidcProviderRefused extends Error {
  override name = 'OidcProviderRefused';
}

const scope = 'openid profile email';
/** For an AI agent's connection: a refresh token too, to read the user's roles again later. */
const refreshScope = `${scope} offline_access`;

/** What the provider gave at the end of a sign-in, or for a refresh token. */
export interface ProviderTokens {
  /** The ID token's claims, validated. */
  claims: IdTokenClaims;
  /** The provider's refresh token, when it gave one. Never sent to the browser or logged. */
  refreshToken: string | undefined;
}

/** The provider refused a refresh token (invalid_grant): it was revoked, or the user is gone. */
export class OidcGrantRefused extends Error {
  override name = 'OidcGrantRefused';
}

/**
 * The provider answered a refresh token with no ID token, so the user's roles can't be read: a
 * setting at the provider (it must return an ID token on refresh, with the roles claim), not an
 * outage. The message holds no token.
 */
export class OidcNoIdTokenOnRefresh extends Error {
  override name = 'OidcNoIdTokenOnRefresh';
}

/** The provider refused the app's own token request. `code` is its OAuth error code, for the log. */
export class OidcTokenRefused extends Error {
  override name = 'OidcTokenRefused';
  readonly code: string;
  constructor(code: string) {
    super('the provider refused the token request');
    // An OAuth error code is a short word; anything else isn't repeated.
    this.code = /^[a-z_]{1,40}$/.test(code) ? code : 'unknown';
  }
}

/** The provider asks for the user (login, consent or a choice of account): no silent sign-in. */
export function needsInteraction(error: unknown): boolean {
  return (
    error instanceof client.AuthorizationResponseError &&
    [
      'login_required',
      'consent_required',
      'interaction_required',
      'account_selection_required',
    ].includes(error.error)
  );
}

/** The provider refused the app itself: a wrong or expired client secret, or an unknown client id. */
export function clientRefused(error: unknown): boolean {
  return (
    error instanceof client.WWWAuthenticateChallengeError ||
    (error instanceof client.ResponseBodyError &&
      ['invalid_client', 'unauthorized_client'].includes(error.error))
  );
}

type SecretMethod = 'client_secret_post' | 'client_secret_basic';

/**
 * How to send the client secret, from what the provider advertises. An absent list means
 * client_secret_basic (the OIDC Discovery default). Undefined: neither is offered.
 */
function secretMethod(metadata: client.ServerMetadata): SecretMethod | undefined {
  const offered: unknown = metadata.token_endpoint_auth_methods_supported;
  if (offered === undefined) return 'client_secret_basic';
  if (!Array.isArray(offered)) return undefined;
  if (offered.includes('client_secret_post')) return 'client_secret_post';
  return offered.includes('client_secret_basic') ? 'client_secret_basic' : undefined;
}

function offersPrivateKeyJwt(metadata: client.ServerMetadata): boolean {
  const offered: unknown = metadata.token_endpoint_auth_methods_supported;
  return Array.isArray(offered) && offered.includes('private_key_jwt');
}

/** Sends the client secret the way the provider advertises (see secretMethod). */
function secretAuth(clientSecret: string): client.ClientAuth {
  const post = client.ClientSecretPost(clientSecret);
  const basic = client.ClientSecretBasic(clientSecret);
  return (as, c, body, headers) => {
    (secretMethod(as) === 'client_secret_post' ? post : basic)(as, c, body, headers);
  };
}

const jwtBearer = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';

/**
 * A federated credential: the token the platform issues to the workload (on Kubernetes, the pod's
 * service account token) is the client assertion. The provider trusts that token's issuer for this
 * client (in Entra ID, a federated identity credential), so no secret exists. The file is
 * read for every request: the platform replaces the token before it expires.
 */
function federatedAuth(tokenFile: string): client.ClientAuth {
  // openid-client awaits the method (its own PrivateKeyJwt is async too); its type only says void.
  // eslint-disable-next-line @typescript-eslint/no-misused-promises
  return async (_as, c, body) => {
    const assertion = (await readFile(tokenFile, 'utf8')).trim();
    body.set('client_id', c.client_id);
    body.set('client_assertion_type', jwtBearer);
    body.set('client_assertion', assertion);
  };
}

/** OIDC relying party: authorization code flow with PKCE, state and nonce. */
export class OidcClient {
  #configuration: Promise<client.Configuration> | undefined;

  constructor(private readonly options: OidcOptions) {}

  /** Discovers provider metadata on first use and caches it. A failed discovery is retried next time. */
  #config(): Promise<client.Configuration> {
    this.#configuration ??= this.#discover().catch((error: unknown) => {
      this.#configuration = undefined;
      throw error;
    });
    return this.#configuration;
  }

  async #discover(): Promise<client.Configuration> {
    const auth = this.options.clientAuth;
    const config = await client.discovery(
      new URL(this.options.issuer),
      this.options.clientId,
      undefined,
      auth.method === 'federated' ? federatedAuth(auth.tokenFile) : secretAuth(auth.secret),
      {
        execute: [
          // Validate the ID token's signature against the provider's JWKS, not just TLS.
          client.enableNonRepudiationChecks,
          // Tests only (local mock provider); production always requires HTTPS.
          // eslint-disable-next-line @typescript-eslint/no-deprecated
          ...(this.options.allowInsecureRequests ? [client.allowInsecureRequests] : []),
        ],
      },
    );
    const metadata = config.serverMetadata();
    // Exact, and needed on top of the library's own check, which waves through login.microsoftonline.com
    // and *.b2clogin.com addresses and ignores a root path's slash. Entra's /common and /organizations
    // would otherwise take a token from any tenant.
    if (metadata.issuer !== this.options.issuer) {
      throw new OidcProviderRefused(
        `the provider names its issuer as ${metadata.issuer}, which is not exactly the issuer set (OIDC_ISSUER, or the issuer in Admin → Users & SSO)`,
      );
    }
    if (auth.method === 'federated') {
      if (!offersPrivateKeyJwt(metadata)) {
        throw new OidcProviderRefused(
          'the provider does not offer private_key_jwt, which a federated credential needs',
        );
      }
    } else if (secretMethod(metadata) === undefined) {
      throw new OidcProviderRefused(
        'the provider offers neither client_secret_post nor client_secret_basic',
      );
    }
    return config;
  }

  /**
   * The address to send the browser to for a sign-in. `refreshScope` asks for a refresh token too
   * (offline_access), for an AI agent's connection; `silent` asks the provider not to show a page
   * (prompt=none), where the user has just signed in.
   */
  async startLogin(
    options: { refreshScope?: boolean; silent?: boolean } = {},
  ): Promise<{ url: URL; checks: LoginChecks }> {
    const config = await this.#config();
    const checks: LoginChecks = {
      codeVerifier: client.randomPKCECodeVerifier(),
      state: client.randomState(),
      nonce: client.randomNonce(),
    };
    const url = client.buildAuthorizationUrl(config, {
      redirect_uri: this.options.redirectUri,
      response_type: 'code',
      // Query mode: the callback is a top-level GET, so the SameSite=Lax login cookie is sent.
      response_mode: 'query',
      scope: options.refreshScope === true ? refreshScope : scope,
      ...(options.silent === true ? { prompt: 'none' } : {}),
      code_challenge: await client.calculatePKCECodeChallenge(checks.codeVerifier),
      code_challenge_method: 'S256',
      state: checks.state,
      nonce: checks.nonce,
    });
    return { url, checks };
  }

  /**
   * Exchanges the code and validates the ID token (issuer, audience, signature, expiry, nonce)
   * and the state. Throws on any mismatch. Only a refresh token is returned with the claims: the
   * app keeps one for an AI agent's connection only, and no other token.
   */
  async finishLogin(callbackSearch: string, checks: LoginChecks): Promise<ProviderTokens> {
    const config = await this.#config();
    // Build the URL from configuration, never from the request's Host header.
    const currentUrl = new URL(this.options.redirectUri);
    currentUrl.search = callbackSearch;
    const tokens = await client.authorizationCodeGrant(config, currentUrl, {
      pkceCodeVerifier: checks.codeVerifier,
      expectedState: checks.state,
      expectedNonce: checks.nonce,
      idTokenExpected: true,
    });
    const claims = tokens.claims();
    if (!claims) throw new Error('ID token missing');
    return { claims, refreshToken: tokens.refresh_token };
  }

  /**
   * A refresh token grant: the new ID token's claims (validated as at sign-in, except the nonce)
   * and the next refresh token (the same one when the provider doesn't rotate them). Throws
   * OidcGrantRefused when the provider refuses the token; anything else means it can't be used now.
   */
  async refresh(refreshToken: string): Promise<ProviderTokens> {
    const config = await this.#config();
    let tokens: Awaited<ReturnType<typeof client.refreshTokenGrant>>;
    try {
      tokens = await client.refreshTokenGrant(config, refreshToken);
    } catch (error) {
      if (error instanceof client.ResponseBodyError && error.error === 'invalid_grant') {
        throw new OidcGrantRefused('the provider refused the refresh token');
      }
      throw error;
    }
    const claims = tokens.claims();
    if (!claims) {
      throw new OidcNoIdTokenOnRefresh('the provider sent no ID token for the refresh token');
    }
    return { claims, refreshToken: tokens.refresh_token ?? refreshToken };
  }

  /** The address of the provider's signing keys (`jwks_uri` in its discovery document). */
  async jwksUri(): Promise<URL> {
    const config = await this.#config();
    const uri = config.serverMetadata().jwks_uri;
    if (uri === undefined) throw new OidcProviderRefused('the provider names no jwks_uri');
    return new URL(uri);
  }

  /**
   * A client credentials grant: an access token for the app itself, for `scope` (Microsoft Graph,
   * to check autonomous agents). The client authenticates as at sign-in. Throws OidcTokenRefused
   * when the provider refuses the app; anything else means it can't be used now.
   */
  async clientCredentials(scope: string): Promise<{ accessToken: string; expiresIn?: number }> {
    const config = await this.#config();
    try {
      const tokens = await client.clientCredentialsGrant(config, { scope });
      return {
        accessToken: tokens.access_token,
        ...(tokens.expires_in === undefined ? {} : { expiresIn: tokens.expires_in }),
      };
    } catch (error) {
      if (error instanceof client.ResponseBodyError) throw new OidcTokenRefused(error.error);
      throw error;
    }
  }

  /**
   * The provider's end-session URL, or null if it has none. No ID token hint: it would put a token
   * in the browser's address bar. No return address: the provider shows its own signed-out page,
   * so nothing more is registered there.
   */
  async logoutUrl(): Promise<URL | null> {
    const config = await this.#config();
    if (config.serverMetadata().end_session_endpoint === undefined) return null;
    return client.buildEndSessionUrl(config, {
      client_id: this.options.clientId,
    });
  }
}
