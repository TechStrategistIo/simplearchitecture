import type { Role } from './auth.js';

/**
 * How people sign in: `oidc` with the organisation's OpenID Connect provider, or `local` with a
 * email address and password kept by the app (the default without provider settings).
 */
export type SignInMethod = 'oidc' | 'local';

/** Response body of the public `GET /api/sign-in-method`. */
export interface SignInMethodResponse {
  method: SignInMethod;
  /**
   * Local users only: nobody has signed in yet. The page asks for the initial admin password alone,
   * as the first Admin has no email address until then.
   */
  firstSignIn: boolean;
}

/** The shortest and longest password the app accepts. */
export const minPasswordLength = 12;
export const maxPasswordLength = 200;
/** The longest full name. */
export const maxDisplayNameLength = 200;

/**
 * What is wrong with a new password, or undefined when it is fine. Only length and not being the
 * email address: long passphrases beat composition rules.
 */
export function passwordProblem(password: string, signInName?: string): string | undefined {
  // In characters, not UTF-16 units: an emoji counts once.
  const length = Array.from(password).length;
  if (length < minPasswordLength) {
    return `The password needs at least ${String(minPasswordLength)} characters.`;
  }
  if (length > maxPasswordLength) {
    return `The password can have at most ${String(maxPasswordLength)} characters.`;
  }
  if (
    signInName !== undefined &&
    password.trim().toLowerCase() === signInName.trim().toLowerCase()
  ) {
    return 'The password must not be the email address.';
  }
  return undefined;
}

/** A local user as Admin → Users & SSO shows them. Never holds the password or its hash. */
export interface LocalUser {
  id: string;
  /** The full name: the app shows it, and records it as the author of changes. */
  name: string;
  /** What the user signs in with. Null for a user from before that, until one is given. */
  email: string | null;
  /** The email address, or without one the user name they had before. For display. */
  signInName: string;
  /** One or more, in the order of `roles`. They add up. */
  roles: Role[];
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
  /** The full name. */
  name: string;
  email: string;
  /** At least one. */
  roles: Role[];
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
  email?: string;
  roles?: Role[];
  disabled?: boolean;
}

/** `POST /api/me/password`: a signed-in local user changes their own password. */
export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
}

/**
 * `POST /auth/local/login`. `email` is left out only for the very first sign-in (`firstSignIn`).
 * `setup` is sent only when the answer asked for it: the first sign-in of a user, or after a reset.
 */
export interface LocalSignInRequest {
  email?: string;
  password: string;
  setup?: LocalSignInSetup;
}

export interface LocalSignInSetup {
  newPassword: string;
  /** The full name and email address, when the answer said `profileRequired`. */
  name?: string;
  email?: string;
}

export type LocalSignInResult =
  | { result: 'signed-in' }
  /**
   * The password was right, and a new one must be chosen before the user is signed in. A user
   * without an email address also gives their full name and email address (`profileRequired`).
   */
  | { result: 'password-change-required'; profileRequired: boolean };
