import type { Role } from './auth.js';

/**
 * How people sign in: `oidc` with the organisation's OpenID Connect provider, or `local` with a
 * user name and password kept by the app (the default without provider settings).
 */
export type SignInMethod = 'oidc' | 'local';

/** Response body of the public `GET /api/sign-in-method`. */
export interface SignInMethodResponse {
  method: SignInMethod;
}

/** The shortest and longest password the app accepts. */
export const minPasswordLength = 12;
export const maxPasswordLength = 200;
/** The longest user name and display name. */
export const maxUserNameLength = 100;
export const maxDisplayNameLength = 200;

/**
 * What is wrong with a new password, or undefined when it is fine. Only length and not being the
 * user name: long passphrases beat composition rules.
 */
export function passwordProblem(password: string, userName?: string): string | undefined {
  // In characters, not UTF-16 units: an emoji counts once.
  const length = Array.from(password).length;
  if (length < minPasswordLength) {
    return `The password needs at least ${String(minPasswordLength)} characters.`;
  }
  if (length > maxPasswordLength) {
    return `The password can have at most ${String(maxPasswordLength)} characters.`;
  }
  if (userName !== undefined && password.trim().toLowerCase() === userName.trim().toLowerCase()) {
    return 'The password must not be the user name.';
  }
  return undefined;
}

/** A local user as Admin → Users shows them. Never holds the password or its hash. */
export interface LocalUser {
  id: string;
  /** What the user types to sign in, in lower case. */
  userName: string;
  /** The name the app shows, and records as the author of changes. */
  name: string;
  email: string | null;
  role: Role;
  disabled: boolean;
  /** The next sign-in must choose a new password (a new user, or a reset). */
  mustChangePassword: boolean;
  /** Locked after too many wrong passwords, until this time (ISO 8601); null when not locked. */
  lockedUntil: string | null;
  createdAt: string;
}

export interface LocalUserList {
  users: LocalUser[];
}

export interface LocalUserResult {
  user: LocalUser;
}

/** `POST /api/users`: the app makes the first password (see NewLocalUserResult). */
export interface NewLocalUserRequest {
  userName: string;
  name: string;
  email?: string | null;
  role: Role;
}

/**
 * A random first password, in the answer to the Admin's request only: the app keeps just its hash,
 * and the user chooses their own at their next sign-in.
 */
export interface FirstPasswordResult {
  password: string;
}

/** The answer to `POST /api/users`: the new user, and their first password this once. */
export interface NewLocalUserResult extends LocalUserResult, FirstPasswordResult {}

/** `PATCH /api/users/:id`: only the fields sent change. */
export interface UpdateLocalUserRequest {
  name?: string;
  email?: string | null;
  role?: Role;
  disabled?: boolean;
}

/** `POST /api/me/password`: a signed-in local user changes their own password. */
export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
}

/**
 * `POST /auth/local/login`. `newPassword` is sent only when the answer asked for one: the first
 * sign-in of a new user, or after a reset. `email` goes with it when the answer said
 * `emailRequired`.
 */
export interface LocalSignInRequest {
  userName: string;
  password: string;
  newPassword?: string;
  email?: string;
}

export type LocalSignInResult =
  | { result: 'signed-in' }
  /**
   * The password was right, and a new one must be chosen before the user is signed in. An Admin
   * without an email address must give one too (`emailRequired`).
   */
  | { result: 'password-change-required'; emailRequired: boolean };
