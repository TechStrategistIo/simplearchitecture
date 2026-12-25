import { randomBytes, randomUUID } from 'node:crypto';
import {
  maxDisplayNameLength,
  maxPasswordLength,
  maxUserNameLength,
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
/** The user the app creates when there are none, with INITIAL_ADMIN_PASSWORD as its first password. */
export const defaultAdminUserName = 'admin';
const defaultAdminName = 'Administrator';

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

/** Ends a user's sessions, so a new role, a disabled account or a new password apply at once. */
export interface SessionEnder {
  destroyForUser(userId: string, keepSessionId?: string): Promise<number>;
}

export type SignInOutcome =
  | { kind: 'signed-in'; user: SessionUser }
  /** The password was right; a new one must be chosen first, and `emailRequired` one given. */
  | { kind: 'change-required'; emailRequired: boolean }
  | { kind: 'setup-refused'; message: string }
  /** Unknown user, wrong password, disabled or locked: all look the same to the caller. */
  | { kind: 'refused' };

interface UserRow {
  id: string;
  user_name: string;
  display_name: string;
  email: string | null;
  role: string;
  password_hash: string;
  must_change_password: boolean;
  disabled: boolean;
  failed_attempts: number;
  locked_until: Date | null;
  created_at: Date;
}

const columns =
  'id, user_name, display_name, email, role, password_hash, must_change_password, disabled, failed_attempts, locked_until, created_at';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A user name as stored: trimmed, in lower case. */
export function userNameKey(userName: string): string {
  return userName.trim().toLowerCase();
}

const userNameSchema = z
  .string({ error: 'Enter a user name.' })
  .trim()
  .toLowerCase()
  .min(1, 'Enter a user name.')
  .max(maxUserNameLength, `The user name can have at most ${String(maxUserNameLength)} characters.`)
  .regex(
    /^[\p{L}\p{N}._@+-]+$/u,
    'The user name may hold letters, digits and . _ @ + - only (an email address works).',
  );
const nameSchema = z
  .string({ error: 'Enter a name.' })
  .trim()
  .min(1, 'Enter a name.')
  .max(
    maxDisplayNameLength,
    `The name can have at most ${String(maxDisplayNameLength)} characters.`,
  );
const emailAddress = (error: string) => z.email(error).max(254, 'The email address is too long.');
const emailSchema = z
  .union([z.string(), z.null()], { error: 'Enter a valid email address, or leave it empty.' })
  .transform((value) => (value === null || value.trim() === '' ? null : value.trim()))
  .pipe(z.union([z.null(), emailAddress('Enter a valid email address, or leave it empty.')]));
const ownEmailSchema = z.string().trim().pipe(emailAddress('Enter a valid email address.'));
const roleSchema = z.enum(roles, { error: 'Choose the role: Admin, Modeller or Viewer.' });
const passwordSchema = z
  .string({ error: 'Enter a password.' })
  .max(maxPasswordLength * 4, 'The password is too long.');

const newUserSchema = z.strictObject({
  userName: userNameSchema,
  name: nameSchema,
  email: emailSchema.optional(),
  role: roleSchema,
});
const updateSchema = z
  .strictObject({
    name: nameSchema.optional(),
    email: emailSchema.optional(),
    role: roleSchema.optional(),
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

function checkPassword(password: string, userName: string): void {
  const problem = passwordProblem(password, userName);
  if (problem !== undefined) throw new UserRequestError(422, problem);
}

function roleOf(row: UserRow): Role {
  return (roles as readonly string[]).includes(row.role) ? (row.role as Role) : 'Viewer';
}

function sessionUserOf(row: UserRow): SessionUser {
  return { id: row.id, name: row.display_name, email: row.email, roles: [roleOf(row)] };
}

/**
 * Whether a first sign-in must also give an email address: an Admin's without one, as the `admin`
 * the app creates is. An Admin's account can then always be traced to a person.
 */
function needsEmail(row: UserRow): boolean {
  return row.email === null && roleOf(row) === 'Admin';
}

export class LocalUserService {
  readonly #db: Db;
  readonly #now: () => number;
  readonly #sessions: SessionEnder;
  readonly #cost: PasswordCost;
  #dummyHash: Promise<string> | undefined;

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
      userName: row.user_name,
      name: row.display_name,
      email: row.email,
      role: roleOf(row),
      disabled: row.disabled,
      mustChangePassword: row.must_change_password,
      lockedUntil: locked && row.locked_until !== null ? row.locked_until.toISOString() : null,
      createdAt: row.created_at.toISOString(),
    };
  }

  /**
   * At startup: with no users, creates `admin` (role Admin) with `initialPassword`, to be changed
   * at its first sign-in. Throws LocalSetupError when there are no users and no usable password.
   */
  async ensureDefaultAdmin(initialPassword: string | undefined): Promise<'created' | 'exists'> {
    const [row] = await this.#db.query<{ count: number }>(
      'select count(*)::int as count from local_users',
    );
    if ((row?.count ?? 0) > 0) return 'exists';
    if (initialPassword === undefined) {
      throw new LocalSetupError(
        'Local sign-in has no users yet. Set INITIAL_ADMIN_PASSWORD to the first password of the user "admin" and start again.',
      );
    }
    const problem = passwordProblem(initialPassword, defaultAdminUserName);
    if (problem !== undefined) throw new LocalSetupError(`INITIAL_ADMIN_PASSWORD: ${problem}`);
    // Another instance may be doing the same: the first one wins, the other changes nothing.
    await this.#db.query(
      `insert into local_users (id, user_name, display_name, email, role, password_hash, must_change_password)
       values ($1::uuid, $2, $3, null, 'Admin', $4, true)
       on conflict (user_name) do nothing`,
      [
        randomUUID(),
        defaultAdminUserName,
        defaultAdminName,
        await hashPassword(initialPassword, this.#cost),
      ],
    );
    return 'created';
  }

  async list(): Promise<LocalUser[]> {
    const rows = await this.#db.query<UserRow>(
      `select ${columns} from local_users order by user_name`,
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
        `insert into local_users (id, user_name, display_name, email, role, password_hash, must_change_password)
         values ($1::uuid, $2, $3, $4, $5, $6, true)
         returning ${columns}`,
        [randomUUID(), input.userName, input.name, input.email ?? null, input.role, hash],
      );
      if (row === undefined) throw new Error('insert returned no row');
      return { user: this.#toLocalUser(row), password };
    } catch (error) {
      if (codeOf(error) === '23505') {
        throw new UserRequestError(409, 'There is already a user with this user name.');
      }
      throw error;
    }
  }

  /**
   * The last enabled Admin can't lose the role, be disabled or be removed: someone must always be
   * able to manage the users. Locks the Admins' rows, so two changes can't each take one away.
   */
  async #keepAnAdmin(tx: Queryable, id: string): Promise<void> {
    const others = await tx.query<{ id: string }>(
      `select id from local_users where role = 'Admin' and not disabled and id <> $1::uuid for update`,
      [id],
    );
    if (others.length === 0) {
      throw new UserRequestError(
        409,
        'This is the last enabled Admin. Make another user an Admin first.',
      );
    }
  }

  /** An Admin changes a user's name, email, role or whether they can sign in. */
  async update(id: string, body: unknown, actorId: string): Promise<LocalUser> {
    const change = parsed(updateSchema, body);
    if (id === actorId && change.disabled === true) {
      throw new UserRequestError(409, "You can't disable your own account.");
    }
    const { row, endSessions } = await this.#db.transaction(async (tx) => {
      const current = await this.#get(tx, id, true);
      const role = change.role ?? roleOf(current);
      const disabled = change.disabled ?? current.disabled;
      const wasActiveAdmin = roleOf(current) === 'Admin' && !current.disabled;
      if (wasActiveAdmin && (role !== 'Admin' || disabled)) await this.#keepAnAdmin(tx, id);
      const [updated] = await tx.query<UserRow>(
        `update local_users
         set display_name = $2, email = $3, role = $4, disabled = $5, updated_at = now()
         where id = $1::uuid
         returning ${columns}`,
        [
          id,
          change.name ?? current.display_name,
          change.email === undefined ? current.email : change.email,
          role,
          disabled,
        ],
      );
      if (updated === undefined) throw new UserRequestError(404, 'This user no longer exists.');
      return {
        row: updated,
        // A new role or a disabled account applies at once: the user signs in again.
        endSessions: role !== roleOf(current) || (disabled && !current.disabled),
      };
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
      if (roleOf(current) === 'Admin' && !current.disabled) await this.#keepAnAdmin(tx, id);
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
   * Checks a user name and password. A wrong password counts towards the lock; the account locks
   * for `lockMinutes` after `maxFailedAttempts` in a row. A user who must choose a new password
   * is signed in only together with a good `newPassword`, and an Admin without an email address
   * only together with a valid `email`.
   */
  async signIn(
    userName: string,
    password: string,
    setup: { newPassword?: string | undefined; email?: string | undefined } = {},
  ): Promise<SignInOutcome> {
    const { newPassword } = setup;
    const key = userNameKey(userName);
    const [row] =
      key === '' || key.length > maxUserNameLength
        ? []
        : await this.#db.query<UserRow>(`select ${columns} from local_users where user_name = $1`, [
            key,
          ]);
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
      const emailRequired = needsEmail(row);
      if (newPassword === undefined) return { kind: 'change-required', emailRequired };
      const problem =
        passwordProblem(newPassword, row.user_name) ??
        (newPassword === password ? 'Choose a password other than the current one.' : undefined);
      if (problem !== undefined) return { kind: 'setup-refused', message: problem };
      let email = row.email;
      if (emailRequired) {
        const given = ownEmailSchema.safeParse(setup.email ?? '');
        if (!given.success) {
          return {
            kind: 'setup-refused',
            message: given.error.issues[0]?.message ?? 'Enter a valid email address.',
          };
        }
        email = given.data;
      }
      await this.#db.query(
        `update local_users
         set password_hash = $2, email = $3, must_change_password = false, failed_attempts = 0,
             locked_until = null, updated_at = now()
         where id = $1::uuid`,
        [row.id, await hashPassword(newPassword, this.#cost), email],
      );
      return { kind: 'signed-in', user: sessionUserOf({ ...row, email }) };
    }
    if (row.failed_attempts > 0 || row.locked_until !== null) {
      await this.#db.query(
        'update local_users set failed_attempts = 0, locked_until = null where id = $1::uuid',
        [row.id],
      );
    }
    return { kind: 'signed-in', user: sessionUserOf(row) };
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
    checkPassword(input.newPassword, row.user_name);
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
          user: { id: row.id, name: row.display_name, roles: row.disabled ? [] : [roleOf(row)] },
          refreshToken: userId,
        };
      },
    };
  }
}
