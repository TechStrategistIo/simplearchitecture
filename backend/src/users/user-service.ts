import { randomBytes, randomUUID } from 'node:crypto';
import {
  knownRoles,
  maxDisplayNameLength,
  maxPasswordLength,
  passwordProblem,
  roles,
  type LocalUser,
  type Role,
} from '@simplearchitecture/shared';
import { z } from 'zod';
import { OidcGrantRefused } from '../auth/oidc.js';
import type { SessionUser } from '../auth/sessions.js';
import { codeOf, type Db, type Queryable } from '../db/db.js';
import type { RoleSource } from '../mcp-auth/oauth-service.js';
import {
  defaultPasswordCost,
  generatePassword,
  hashPassword,
  verifyPassword,
  type PasswordCost,
} from './password.js';

/**
 * Local users, for teams that sign in without an OpenID Connect provider: the default.
 * The REST routes, the local sign-in and the MCP connections all go through this service.
 */

/** Wrong passwords in a row before the account locks, and for how long. */
export const maxFailedAttempts = 5;
export const lockMinutes = 15;
/**
 * The Admin the app creates when there are no users, with INITIAL_ADMIN_PASSWORD as the first
 * password. Until their first sign-in gives an email address, this old-style user name marks the
 * row (and is unique, so two instances starting at once create one).
 */
const initialAdminMark = 'admin';
const defaultAdminName = 'Administrator';
/** Viewer too: every user gets it unless someone chooses otherwise. */
const initialAdminRoles: readonly Role[] = ['Admin', 'Viewer'];

/** A refused request, with a message for the user (never internals). */
export class UserRequestError extends Error {
  override name = 'UserRequestError';
  constructor(
    readonly statusCode: 404 | 409 | 422,
    message: string,
  ) {
    super(message);
  }
}

/** Local sign-in can't start: there are no users and no usable INITIAL_ADMIN_PASSWORD. */
export class LocalSetupError extends Error {
  override name = 'LocalSetupError';
}

/** Ends a user's sessions, so new roles, a disabled account or a new password apply at once. */
export interface SessionEnder {
  destroyForUser(userId: string, keepSessionId?: string): Promise<number>;
}

export type SignInOutcome =
  | { kind: 'signed-in'; user: SessionUser }
  /** The password was right; a new one must be chosen first, and `profileRequired` a name and email. */
  | { kind: 'change-required'; profileRequired: boolean }
  | { kind: 'setup-refused'; message: string }
  /** Unknown user, wrong password, disabled or locked: all look the same to the caller. */
  | { kind: 'refused' };

/** What a first sign-in sends along (LocalSignInSetup), as parsed. */
interface SetupInput {
  newPassword: string;
  name?: string | undefined;
  email?: string | undefined;
}

interface UserRow {
  id: string;
  /** Only for users from before email sign-in, and the initial Admin until their first one. */
  user_name: string | null;
  display_name: string;
  email: string | null;
  roles: string[];
  password_hash: string;
  must_change_password: boolean;
  disabled: boolean;
  failed_attempts: number;
  locked_until: Date | null;
  created_at: Date;
}

const columns =
  'id, user_name, display_name, email, roles, password_hash, must_change_password, disabled, failed_attempts, locked_until, created_at';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const nameSchema = z
  .string({ error: 'Enter a full name.' })
  .trim()
  .min(1, 'Enter a full name.')
  .max(
    maxDisplayNameLength,
    `The name can have at most ${String(maxDisplayNameLength)} characters.`,
  );
const maxEmailLength = 254;
const emailSchema = z
  .string({ error: 'Enter a valid email address.' })
  .trim()
  .pipe(
    z.email('Enter a valid email address.').max(maxEmailLength, 'The email address is too long.'),
  );
const profileSchema = z.object({ name: nameSchema, email: emailSchema });
const roleMessage = 'Choose at least one role: Admin, Modeller or Viewer.';
const rolesSchema = z
  .array(z.enum(roles, { error: roleMessage }), { error: roleMessage })
  .min(1, roleMessage)
  .max(roles.length, roleMessage)
  // Each once, in a stable order.
  .transform((chosen) => knownRoles(chosen));
const passwordSchema = z
  .string({ error: 'Enter a password.' })
  .max(maxPasswordLength * 4, 'The password is too long.');

const newUserSchema = z.strictObject({
  name: nameSchema,
  email: emailSchema,
  roles: rolesSchema,
});
const updateSchema = z
  .strictObject({
    name: nameSchema.optional(),
    email: emailSchema.optional(),
    roles: rolesSchema.optional(),
    disabled: z.boolean({ error: 'disabled must be true or false.' }).optional(),
  })
  .refine((change) => Object.keys(change).length > 0, 'Send at least one field to change.');

// A reset takes no fields. A tab from before the app made the passwords still sends one: refused,
// so nobody passes on a password that was never set.
const resetSchema = z.strictObject({}).nullish();

function parsed<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new UserRequestError(422, result.error.issues[0]?.message ?? 'The request is not valid.');
  }
  return result.data;
}

function checkPassword(password: string, signInName: string): void {
  const problem = passwordProblem(password, signInName);
  if (problem !== undefined) throw new UserRequestError(422, problem);
}

function isActiveAdmin(row: UserRow): boolean {
  return row.roles.includes('Admin') && !row.disabled;
}

function sessionUserOf(row: UserRow): SessionUser {
  return { id: row.id, name: row.display_name, email: row.email, roles: knownRoles(row.roles) };
}

/** What the user signs in with: the email address, else the user name from before those. */
function signInNameOf(row: UserRow): string {
  return row.email ?? row.user_name ?? '';
}

/** The answer when two users would share an email address; undefined for any other error. */
function emailTaken(error: unknown): UserRequestError | undefined {
  return codeOf(error) === '23505'
    ? new UserRequestError(409, 'There is already a user with this email address.')
    : undefined;
}

export class LocalUserService {
  readonly #db: Db;
  readonly #now: () => number;
  readonly #sessions: SessionEnder;
  readonly #cost: PasswordCost;
  #dummyHash: Promise<string> | undefined;
  /** Set once someone has signed in: from then on that never changes back. */
  #firstSignInDone = false;

  constructor(options: {
    db: Db;
    sessions: SessionEnder;
    now?: () => number;
    /** Tests only: a cheaper hash. */
    passwordCost?: PasswordCost;
  }) {
    this.#db = options.db;
    this.#sessions = options.sessions;
    this.#now = options.now ?? Date.now;
    this.#cost = options.passwordCost ?? defaultPasswordCost;
  }

  #toLocalUser(row: UserRow): LocalUser {
    const locked = row.locked_until !== null && row.locked_until.getTime() > this.#now();
    return {
      id: row.id,
      name: row.display_name,
      email: row.email,
      signInName: signInNameOf(row),
      roles: knownRoles(row.roles),
      disabled: row.disabled,
      mustChangePassword: row.must_change_password,
      lockedUntil: locked && row.locked_until !== null ? row.locked_until.toISOString() : null,
      createdAt: row.created_at.toISOString(),
    };
  }

  /**
   * At startup: with no users, creates the first Admin with `initialPassword`, to be changed at
   * their first sign-in. Throws LocalSetupError when there are no users and no usable password.
   * `recovery` (SSO_RECOVERY) creates one next to the users there are, for when no Admin knows a
   * local password any more: they sign in as `admin`.
   */
  async ensureDefaultAdmin(
    initialPassword: string | undefined,
    recovery = false,
  ): Promise<'created' | 'exists'> {
    const [row] = await this.#db.query<{ count: number }>(
      'select count(*)::int as count from local_users',
    );
    const first = (row?.count ?? 0) === 0;
    if (!first && (!recovery || initialPassword === undefined)) return 'exists';
    if (initialPassword === undefined) {
      throw new LocalSetupError(
        'Local sign-in has no users yet. Set INITIAL_ADMIN_PASSWORD to the first password of the first Admin and start again.',
      );
    }
    const problem = passwordProblem(initialPassword);
    if (problem !== undefined) throw new LocalSetupError(`INITIAL_ADMIN_PASSWORD: ${problem}`);
    // Another instance may be doing the same: the first one wins, the other changes nothing.
    // A recovery takes over an `admin` that is still there, so the password on the host always works.
    await this.#db.query(
      `insert into local_users (id, user_name, display_name, email, roles, password_hash, must_change_password)
       values ($1::uuid, $2, $3, null, $5::text[], $4, true)
       on conflict (user_name) do ${
         recovery
           ? `update set password_hash = excluded.password_hash, roles = excluded.roles,
                must_change_password = true, disabled = false, failed_attempts = 0,
                locked_until = null, updated_at = now()`
           : 'nothing'
       }`,
      [
        randomUUID(),
        initialAdminMark,
        defaultAdminName,
        await hashPassword(initialPassword, this.#cost),
        initialAdminRoles,
      ],
    );
    return 'created';
  }

  /**
   * The initial Admin while nobody has signed in yet: the only user, without an email address and
   * with INITIAL_ADMIN_PASSWORD still to change. They sign in with that password alone.
   */
  async #initialAdmin(): Promise<UserRow | undefined> {
    if (this.#firstSignInDone) return undefined;
    const rows = await this.#db.query<UserRow>(`select ${columns} from local_users limit 2`);
    const [row] = rows;
    if (
      rows.length === 1 &&
      row !== undefined &&
      row.user_name === initialAdminMark &&
      row.email === null &&
      row.must_change_password
    ) {
      return row;
    }
    this.#firstSignInDone = rows.length > 0;
    return undefined;
  }

  /** Whether the sign-in page asks for the initial admin password alone. */
  async awaitsFirstSignIn(): Promise<boolean> {
    return (await this.#initialAdmin()) !== undefined;
  }

  /** By email address, else by the user name of a user from before email sign-in. */
  async #findBySignInName(typed: string): Promise<UserRow | undefined> {
    const name = typed.trim();
    if (name === '' || name.length > maxEmailLength) return undefined;
    const [row] = await this.#db.query<UserRow>(
      `select ${columns} from local_users
       where lower(email) = lower($1) or user_name = $2
       order by (lower(email) = lower($1)) desc nulls last
       limit 1`,
      [name, name.toLowerCase()],
    );
    return row;
  }

  async list(): Promise<LocalUser[]> {
    const rows = await this.#db.query<UserRow>(
      `select ${columns} from local_users order by lower(display_name), created_at, id`,
    );
    return rows.map((row) => this.#toLocalUser(row));
  }

  async #find(db: Queryable, id: string, lock = false): Promise<UserRow | undefined> {
    if (!uuidPattern.test(id)) return undefined;
    const [row] = await db.query<UserRow>(
      `select ${columns} from local_users where id = $1::uuid${lock ? ' for update' : ''}`,
      [id],
    );
    return row;
  }

  async #get(db: Queryable, id: string, lock = false): Promise<UserRow> {
    const row = await this.#find(db, id, lock);
    if (row === undefined) throw new UserRequestError(404, 'This user no longer exists.');
    return row;
  }

  /**
   * An Admin adds a user, with a random first password the user changes at their first sign-in.
   * The password is returned here once, for the Admin to pass on, and kept only as a hash.
   */
  async create(body: unknown): Promise<{ user: LocalUser; password: string }> {
    const input = parsed(newUserSchema, body);
    const password = generatePassword();
    const hash = await hashPassword(password, this.#cost);
    try {
      const [row] = await this.#db.query<UserRow>(
        `insert into local_users (id, display_name, email, roles, password_hash, must_change_password)
         values ($1::uuid, $2, $3, $4::text[], $5, true)
         returning ${columns}`,
        [randomUUID(), input.name, input.email, input.roles, hash],
      );
      if (row === undefined) throw new Error('insert returned no row');
      return { user: this.#toLocalUser(row), password };
    } catch (error) {
      throw emailTaken(error) ?? error;
    }
  }

  /**
   * The last enabled Admin can't lose the role, be disabled or be removed: someone must always be
   * able to manage the users. Locks the Admins' rows, so two changes can't each take one away.
   */
  async #keepAnAdmin(tx: Queryable, id: string): Promise<void> {
    const others = await tx.query<{ id: string }>(
      `select id from local_users where 'Admin' = any(roles) and not disabled and id <> $1::uuid for update`,
      [id],
    );
    if (others.length === 0) {
      throw new UserRequestError(
        409,
        'This is the last enabled Admin. Make another user an Admin first.',
      );
    }
  }

  /** An Admin changes a user's name, email, roles or whether they can sign in. */
  async update(id: string, body: unknown, actorId: string): Promise<LocalUser> {
    const change = parsed(updateSchema, body);
    if (id === actorId && change.disabled === true) {
      throw new UserRequestError(409, "You can't disable your own account.");
    }
    const saving = this.#db.transaction(async (tx) => {
      const current = await this.#get(tx, id, true);
      const before = knownRoles(current.roles);
      const after = change.roles ?? before;
      const disabled = change.disabled ?? current.disabled;
      if (isActiveAdmin(current) && (!after.includes('Admin') || disabled)) {
        await this.#keepAnAdmin(tx, id);
      }
      const [updated] = await tx.query<UserRow>(
        `update local_users
         set display_name = $2, email = $3, roles = $4::text[], disabled = $5, updated_at = now()
         where id = $1::uuid
         returning ${columns}`,
        [id, change.name ?? current.display_name, change.email ?? current.email, after, disabled],
      );
      if (updated === undefined) throw new UserRequestError(404, 'This user no longer exists.');
      return {
        row: updated,
        // New roles or a disabled account apply at once: the user signs in again.
        endSessions: after.join() !== before.join() || (disabled && !current.disabled),
      };
    });
    const { row, endSessions } = await saving.catch((error: unknown) => {
      throw emailTaken(error) ?? error;
    });
    if (endSessions) await this.#sessions.destroyForUser(id);
    return this.#toLocalUser(row);
  }

  /**
   * An Admin gives a user a new random first password, which the user changes at their next
   * sign-in. Returned once, as for a new user.
   */
  async resetPassword(id: string, body: unknown, actorId: string): Promise<string> {
    parsed(resetSchema, body);
    if (id === actorId) {
      throw new UserRequestError(409, 'Change your own password from the account menu.');
    }
    await this.#get(this.#db, id);
    const password = generatePassword();
    const hash = await hashPassword(password, this.#cost);
    const updated = await this.#db.query<{ id: string }>(
      `update local_users
       set password_hash = $2, must_change_password = true, failed_attempts = 0,
           locked_until = null, updated_at = now()
       where id = $1::uuid
       returning id`,
      [id, hash],
    );
    if (updated.length === 0) throw new UserRequestError(404, 'This user no longer exists.');
    await this.#sessions.destroyForUser(id);
    return password;
  }

  /** An Admin removes a user. Their models and changes keep the name they were made under. */
  async remove(id: string, actorId: string): Promise<void> {
    if (id === actorId) throw new UserRequestError(409, "You can't remove your own account.");
    await this.#db.transaction(async (tx) => {
      const current = await this.#get(tx, id, true);
      if (isActiveAdmin(current)) await this.#keepAnAdmin(tx, id);
      await tx.query('delete from local_users where id = $1::uuid', [id]);
    });
    await this.#sessions.destroyForUser(id);
  }

  /** A hash to check against when there is no user, so an unknown name takes as long as a known one. */
  #dummy(): Promise<string> {
    this.#dummyHash ??= hashPassword(randomBytes(32).toString('base64url'), this.#cost);
    return this.#dummyHash;
  }

  async #refuse(): Promise<SignInOutcome> {
    await verifyPassword(randomBytes(16).toString('base64url'), await this.#dummy());
    return { kind: 'refused' };
  }

  /**
   * Checks an email address and password; without an address, the initial Admin's password. A wrong
   * password counts towards the lock; the account locks for `lockMinutes` after `maxFailedAttempts`
   * in a row. A user who must choose a new password is signed in only together with a good one in
   * `setup`, and one without an email address only with their full name and address there too.
   */
  async signIn(
    signInName: string | undefined,
    password: string,
    setup?: SetupInput,
  ): Promise<SignInOutcome> {
    const row =
      signInName === undefined
        ? await this.#initialAdmin()
        : await this.#findBySignInName(signInName);
    if (row === undefined || row.disabled) return this.#refuse();
    if (row.locked_until !== null && row.locked_until.getTime() > this.#now()) {
      return this.#refuse();
    }
    if (!(await verifyPassword(password, row.password_hash))) {
      const lockUntil = new Date(this.#now() + lockMinutes * 60_000);
      // Counted in the database, so attempts at the same moment all count.
      await this.#db.query(
        `update local_users
         set failed_attempts = case when failed_attempts + 1 >= $2 then 0 else failed_attempts + 1 end,
             locked_until = case when failed_attempts + 1 >= $2 then $3 else locked_until end
         where id = $1::uuid`,
        [row.id, maxFailedAttempts, lockUntil],
      );
      return { kind: 'refused' };
    }
    if (row.must_change_password) {
      const profileRequired = row.email === null;
      if (setup === undefined) return { kind: 'change-required', profileRequired };
      return this.#completeSetup(row, password, setup, profileRequired);
    }
    if (row.failed_attempts > 0 || row.locked_until !== null) {
      await this.#db.query(
        'update local_users set failed_attempts = 0, locked_until = null where id = $1::uuid',
        [row.id],
      );
    }
    return { kind: 'signed-in', user: sessionUserOf(row) };
  }

  /** The end of a first sign-in: the new password, and with `profileRequired` a name and address. */
  async #completeSetup(
    row: UserRow,
    password: string,
    setup: SetupInput,
    profileRequired: boolean,
  ): Promise<SignInOutcome> {
    const refused = (message: string): SignInOutcome => ({ kind: 'setup-refused', message });
    let updated = row;
    if (profileRequired) {
      const profile = profileSchema.safeParse(setup);
      if (!profile.success) {
        return refused(
          profile.error.issues[0]?.message ?? 'Enter your full name and email address.',
        );
      }
      // The email address takes the place of the old user name.
      updated = {
        ...row,
        display_name: profile.data.name,
        email: profile.data.email,
        user_name: null,
      };
    }
    const { newPassword } = setup;
    const problem =
      passwordProblem(newPassword, signInNameOf(updated)) ??
      (newPassword === password ? 'Choose a password other than the current one.' : undefined);
    if (problem !== undefined) return refused(problem);
    try {
      await this.#db.query(
        `update local_users
         set password_hash = $2, display_name = $3, email = $4, user_name = $5,
             must_change_password = false, failed_attempts = 0, locked_until = null,
             updated_at = now()
         where id = $1::uuid`,
        [
          row.id,
          await hashPassword(newPassword, this.#cost),
          updated.display_name,
          updated.email,
          updated.user_name,
        ],
      );
    } catch (error) {
      const taken = emailTaken(error);
      if (taken === undefined) throw error;
      return refused(taken.message);
    }
    return { kind: 'signed-in', user: sessionUserOf(updated) };
  }

  /**
   * A signed-in user changes their own password. Their other sessions end; `sessionId` (this one)
   * stays.
   */
  async changeOwnPassword(userId: string, body: unknown, sessionId: string): Promise<void> {
    const input = parsed(
      z.strictObject({ currentPassword: passwordSchema, newPassword: passwordSchema }),
      body,
    );
    const row = await this.#find(this.#db, userId);
    if (row === undefined || row.disabled) {
      throw new UserRequestError(404, 'This account no longer exists.');
    }
    if (!(await verifyPassword(input.currentPassword, row.password_hash))) {
      throw new UserRequestError(422, 'The current password is not right.');
    }
    checkPassword(input.newPassword, signInNameOf(row));
    if (input.newPassword === input.currentPassword) {
      throw new UserRequestError(422, 'Choose a password other than the current one.');
    }
    await this.#db.query(
      `update local_users
       set password_hash = $2, must_change_password = false, updated_at = now()
       where id = $1::uuid`,
      [userId, await hashPassword(input.newPassword, this.#cost)],
    );
    await this.#sessions.destroyForUser(userId, sessionId);
  }

  /** The user as a session names them, or undefined when they are removed or disabled. */
  async sessionUser(id: string): Promise<SessionUser | undefined> {
    const row = await this.#find(this.#db, id);
    return row === undefined || row.disabled ? undefined : sessionUserOf(row);
  }

  /**
   * The roles of an AI agent's connection, read again while it is used (see mcp-auth/). The
   * "refresh token" is the user's id. A removed user ends the connection; a disabled one has no
   * role, which ends it too.
   */
  roleSource(): RoleSource {
    return {
      refresh: async (userId) => {
        const row = await this.#find(this.#db, userId);
        if (row === undefined) throw new OidcGrantRefused('the local user no longer exists');
        return {
          user: {
            id: row.id,
            name: row.display_name,
            roles: row.disabled ? [] : knownRoles(row.roles),
          },
          refreshToken: userId,
        };
      },
    };
  }
}
