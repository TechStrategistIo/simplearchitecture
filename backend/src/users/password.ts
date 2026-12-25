import { randomBytes, randomInt, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';

/**
 * Password hashes with scrypt (Node's own, no extra package). Stored as
 * `scrypt$<N>$<r>$<p>$<salt>$<hash>`, salt and hash base64url, so the cost can rise later and
 * older hashes still check. Only the hash is ever stored or compared.
 */

/** The cost for new hashes: N = 2^15, r = 8, p = 1 (OWASP's scrypt baseline or stronger). */
export interface PasswordCost {
  N: number;
  r: number;
  p: number;
}
export const defaultPasswordCost: PasswordCost = { N: 2 ** 15, r: 8, p: 1 };

const keyLength = 32;
const saltLength = 16;
// The largest cost a stored hash may ask for, so a changed row can't make a check take forever.
const maxN = 2 ** 20;
const maxR = 16;
const maxP = 4;

function scryptAsync(password: string, salt: Buffer, cost: PasswordCost): Promise<Buffer> {
  const options: ScryptOptions = {
    N: cost.N,
    r: cost.r,
    p: cost.p,
    // scrypt uses 128 * N * r bytes; Node refuses anything over maxmem.
    maxmem: 256 * cost.N * cost.r,
  };
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLength, options, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

/** The same password typed on any device: one Unicode form for the same characters. */
function normalised(password: string): string {
  return password.normalize('NFC');
}

// No 0, 1, i, l or o: the password is read out or typed over from a note.
const generatedCharacters = '23456789abcdefghjkmnpqrstuvwxyz';
const generatedGroups = 4;
const generatedGroupLength = 5;

/**
 * A random first password for a new user or a reset, such as `k7mpx-4wq2e-9ahtn-c3vry`: 20
 * characters from 31, so about 99 bits.
 */
export function generatePassword(): string {
  const group = () =>
    Array.from(
      { length: generatedGroupLength },
      () => generatedCharacters[randomInt(generatedCharacters.length)],
    ).join('');
  return Array.from({ length: generatedGroups }, group).join('-');
}

export async function hashPassword(
  password: string,
  cost: PasswordCost = defaultPasswordCost,
): Promise<string> {
  const salt = randomBytes(saltLength);
  const key = await scryptAsync(normalised(password), salt, cost);
  return [
    'scrypt',
    String(cost.N),
    String(cost.r),
    String(cost.p),
    salt.toString('base64url'),
    key.toString('base64url'),
  ].join('$');
}

function parse(stored: string): { cost: PasswordCost; salt: Buffer; key: Buffer } | undefined {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return undefined;
  const [, n, r, p, salt, key] = parts as [string, string, string, string, string, string];
  const cost = { N: Number(n), r: Number(r), p: Number(p) };
  const isPowerOfTwo = Number.isInteger(cost.N) && cost.N > 1 && (cost.N & (cost.N - 1)) === 0;
  if (!isPowerOfTwo || cost.N > maxN) return undefined;
  if (!Number.isInteger(cost.r) || cost.r < 1 || cost.r > maxR) return undefined;
  if (!Number.isInteger(cost.p) || cost.p < 1 || cost.p > maxP) return undefined;
  const keyBytes = Buffer.from(key, 'base64url');
  if (keyBytes.length !== keyLength) return undefined;
  return { cost, salt: Buffer.from(salt, 'base64url'), key: keyBytes };
}

/** Whether `password` matches the stored hash. False for a hash that can't be read. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parse(stored);
  if (parsed === undefined) return false;
  const key = await scryptAsync(normalised(password), parsed.salt, parsed.cost);
  return timingSafeEqual(key, parsed.key);
}
