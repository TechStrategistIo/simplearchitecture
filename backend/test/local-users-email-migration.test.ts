import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import { loadMigrations, migrate } from '../src/db/migrate.js';
import { hashPassword } from '../src/users/password.js';
import { LocalUserService } from '../src/users/user-service.js';
import { pgliteDb, type TestDb } from './pglite.js';

// Local users from before email sign-in (a database that had run 001 to 025), brought up to date:
// nobody may be locked out. Made-up people.

const all = loadMigrations();
const through025 = all.filter((migration) => migration.version <= '025');
const cheap = { N: 1024, r: 8, p: 1 };
const password = 'made-up-old-passphrase';

let db: TestDb | undefined;

afterEach(async () => {
  await db?.close();
  db = undefined;
});

interface OldUser {
  userName: string;
  email: string | null;
  mustChange?: boolean;
}

async function upgraded(users: OldUser[]): Promise<LocalUserService> {
  db = pgliteDb(new PGlite());
  await migrate(db, through025);
  const hash = await hashPassword(password, cheap);
  for (const [index, user] of users.entries()) {
    await db.query(
      `insert into local_users (id, user_name, display_name, email, role, password_hash, must_change_password, created_at)
       values ($1::uuid, $2, $3, $4, 'Admin', $5, $6, $7)`,
      [
        `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        user.userName,
        `Made-up ${user.userName}`,
        user.email,
        hash,
        user.mustChange ?? false,
        new Date(Date.parse('2026-12-01T09:00:00Z') + index * 1000),
      ],
    );
  }
  await migrate(db, all);
  return new LocalUserService({
    db,
    sessions: { destroyForUser: () => Promise.resolve(0) },
    passwordCost: cheap,
  });
}

describe('local users from before email sign-in', () => {
  it('sign in with their old user name, and with their email address if they have one', async () => {
    const users = await upgraded([
      { userName: 'admin', email: null },
      { userName: 'both', email: 'Made-Up.Both@example.com' },
      { userName: 'made-up.name@example.com', email: null },
    ]);
    expect(await users.awaitsFirstSignIn()).toBe(false);
    for (const name of ['admin', 'Both', 'made-up.both@example.com', 'made-up.name@example.com']) {
      expect((await users.signIn(name, password)).kind, name).toBe('signed-in');
    }
    expect((await users.list()).map((user) => user.roles)).toEqual([
      ['Admin'],
      ['Admin'],
      ['Admin'],
    ]);
    expect((await users.list()).map(({ email, signInName }) => [email, signInName])).toEqual([
      [null, 'admin'],
      ['Made-Up.Both@example.com', 'Made-Up.Both@example.com'],
      ['made-up.name@example.com', 'made-up.name@example.com'],
    ]);
  });

  it('that share an address leave it to one of them, and the others keep their user name', async () => {
    const shared = 'made-up.team@example.com';
    const users = await upgraded([
      { userName: 'first', email: shared },
      { userName: 'second', email: 'MADE-UP.TEAM@example.com' },
      { userName: shared, email: shared },
    ]);
    for (const name of ['first', 'second', shared]) {
      const outcome = await users.signIn(name, password);
      expect(outcome).toMatchObject({ kind: 'signed-in', user: { name: `Made-up ${name}` } });
    }
    const emails = (await users.list()).map((user) => user.email);
    expect(emails.filter((email) => email !== null)).toEqual([shared]);
  });

  it('without an address, give one with their next new password, and it replaces the user name', async () => {
    const users = await upgraded([
      { userName: 'other', email: 'made-up.other@example.com' },
      { userName: 'reset', email: null, mustChange: true },
    ]);
    expect(await users.signIn('reset', password)).toEqual({
      kind: 'change-required',
      profileRequired: true,
    });
    const setup = { newPassword: 'made-up-new-passphrase', name: 'Made-up Reset' };
    expect(
      await users.signIn('reset', password, { ...setup, email: 'Made-up.Other@example.com' }),
    ).toEqual({
      kind: 'setup-refused',
      message: 'There is already a user with this email address.',
    });
    const email = 'made-up.reset@example.com';
    expect(await users.signIn('reset', password, { ...setup, email })).toMatchObject({
      kind: 'signed-in',
      user: { name: 'Made-up Reset', email },
    });
    expect((await users.signIn('reset', setup.newPassword)).kind).toBe('refused');
    expect((await users.signIn(email, setup.newPassword)).kind).toBe('signed-in');
  });

  it('keep an unused initial Admin waiting for the first sign-in', async () => {
    const users = await upgraded([{ userName: 'admin', email: null, mustChange: true }]);
    expect(await users.awaitsFirstSignIn()).toBe(true);
    expect(await users.signIn(undefined, password)).toEqual({
      kind: 'change-required',
      profileRequired: true,
    });
  });
});
