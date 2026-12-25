import { roles, type Role } from '@simplearchitecture/shared';
import type { Config } from '../config.js';
import type { IdTokenClaims } from './oidc.js';
import type { SessionUser } from './sessions.js';

/** The claim value that gives each role (OIDC_ROLE_* in the configuration). */
export function roleClaimValues(config: Config): Record<Role, string> {
  return {
    Admin: config.OIDC_ROLE_ADMIN,
    Modeller: config.OIDC_ROLE_MODELLER,
    Viewer: config.OIDC_ROLE_VIEWER,
  };
}

export function userFromClaims(
  claims: IdTokenClaims,
  rolesClaim: string,
  roleValues: Record<Role, string>,
): SessionUser {
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() !== '' ? value : undefined;
  // One top-level claim by its exact name, a list or a single text (never split). Own properties
  // only, so a name like `constructor` finds nothing. Anything else matches no role.
  const value = Object.hasOwn(claims, rolesClaim) ? claims[rolesClaim] : undefined;
  const claimed: unknown[] = Array.isArray(value) ? value : [value];
  const email = text(claims.email) ?? text(claims.preferred_username) ?? null;
  return {
    id: text(claims.oid) ?? claims.sub,
    name: text(claims.name) ?? email ?? 'Signed-in user',
    email,
    // Known roles only, in a stable order. Unknown roles are ignored (no access).
    roles: roles.filter((role) => claimed.includes(roleValues[role])),
  };
}

/** Names openid-client errors in logs without dumping response bodies or claims. */
export function describeError(error: unknown): { name: string; code?: unknown; message: string } {
  if (error instanceof Error) {
    return { name: error.name, code: (error as { code?: unknown }).code, message: error.message };
  }
  return { name: 'UnknownError', message: 'non-Error thrown' };
}
