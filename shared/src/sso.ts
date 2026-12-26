import type { Role } from './auth.js';

/** The provider's settings as an Admin fills them in under Admin → Users & SSO. No secret. */
export interface SsoProviderSettings {
  /** The provider's issuer address, exactly as it names itself. */
  issuer: string;
  clientId: string;
  /** The ID token claim that holds a person's roles or groups. */
  rolesClaim: string;
  /** The value in that claim that gives each role. */
  roleValues: Record<Role, string>;
}

/** Response body of `GET /api/sso` (Admin). The client secret itself is never sent. */
export interface SsoSettings {
  /** Whether people sign in with the provider. Local users can't sign in or be changed then. */
  enabled: boolean;
  /** `host`: the host's OIDC_* settings are used, and nothing can be changed here. */
  managedBy: 'app' | 'host';
  /** The host started the app with SSO_RECOVERY: SSO is off and can't be turned on. */
  recovery: boolean;
  /** In use now, or when SSO was last on. Null when it never was. */
  settings: SsoProviderSettings | null;
  /** Whether a usable client secret is kept for `settings`. */
  hasClientSecret: boolean;
  /** What was last tried and is not in use. */
  draft: SsoProviderSettings | null;
  /** The successful test of `draft`, while `POST /api/sso/on` accepts it. Null otherwise. */
  test: SsoUsableTest | null;
  /** The address to register at the provider. */
  redirectUri: string;
}

/** A test sign-in that gave the Admin role, so its settings can be put in use. */
export interface SsoUsableTest {
  id: string;
  /** From then on, the settings must be tested again (ISO 8601). */
  expiresAt: string;
  /** Whether everyone is signed out when they go in use: not when only the client secret changes. */
  signsOut: boolean;
}

/**
 * `POST /api/sso/test`: tries these settings with a sign-in at the provider. That changes nothing
 * for anyone: `POST /api/sso/on` puts them in use. `clientSecret` is left out to keep the one the
 * app has for the same issuer and client id.
 */
export interface SsoTestRequest extends SsoProviderSettings {
  clientSecret?: string;
}

/** Where the browser goes for the test sign-in. */
export interface SsoTestResult {
  location: string;
}

/**
 * `POST /api/sso/on`: puts the tested settings in use, exactly as they were tested. That turns SSO
 * on, or changes its settings.
 */
export interface SsoOnRequest {
  /** `SsoSettings.test.id`. */
  testId: string;
}

export interface SsoOnResult {
  /** Everyone was signed out, the Admin who did it included. */
  signedOut: boolean;
}

/** `POST /api/sso/off`: a local Admin's sign-in, to be sure that someone can sign in afterwards. */
export interface SsoOffRequest {
  email: string;
  password: string;
}

/** How a test sign-in ended: the `sso` value in the address the browser comes back to. */
export const ssoTestOutcomes = ['tested', 'expired', 'client', 'sign-in', 'not-admin'] as const;
export type SsoTestOutcome = (typeof ssoTestOutcomes)[number];
