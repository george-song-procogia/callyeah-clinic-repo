import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { ClinicStore } from './clinic-store.ts';

const COST = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
// An address is paused for one account long before the account is paused for everyone, so a stranger can't easily keep staff out.
const MAX_FROM_ADDRESS = 5, MAX_FOR_ACCOUNT = 20, PAUSE_MS = 15 * 60_000, STEP_SECONDS = 30;

const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((ok, fail) => scrypt(password, salt, 32, COST, (e, key) => (e ? fail(e) : ok(key))));
export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return `${salt.toString('base64url')}.${(await derive(password, salt)).toString('base64url')}`;
}
async function passwordMatches(password: string, stored: string) {
  const [salt, key] = stored.split('.').map(x => Buffer.from(x, 'base64url'));
  return timingSafeEqual(await derive(password, salt!), key!);
}

/** RFC 6238 time-based one-time code: SHA-1, 30 seconds, 6 digits, as authenticator apps expect. */
export function totp(secret: Buffer, at: Date, stepOffset = 0) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(stepOf(at) + stepOffset));
  const mac = createHmac('sha1', secret).update(counter).digest(), i = mac[19]! & 15;
  return String((mac.readUInt32BE(i) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
const stepOf = (at: Date) => Math.floor(at.getTime() / 1000 / STEP_SECONDS);

// Checked when the username is unknown, so the reply takes as long as for a real account.
const decoy = hashPassword(randomBytes(16).toString('hex'));

/** Returns a token when every check passes. `userId` is for the log only: callers must not reveal it, or which check failed, or that the account is paused. */
export async function signIn(store: ClinicStore, now: Date, address: string, username: string, password: string, code: string): Promise<{ userId?: string; token?: string; paused?: boolean }> {
  const user = store.credentials(username);
  const passwordOk = await passwordMatches(password, user?.passwordHash ?? await decoy);
  // Read again: failures from parallel attempts may have paused the account while the password was being checked.
  if (!user || !store.credentials(username)) return {};
  const at = now.getTime(), account = `sign-in ${user.id}`, fromHere = `${account} from ${address}`;
  if (store.isPaused(fromHere, MAX_FROM_ADDRESS, PAUSE_MS, at) || store.isPaused(account, MAX_FOR_ACCOUNT, PAUSE_MS, at)) return { userId: user.id, paused: true };
  const offset = [0, -1, 1].find(o => sameText(totp(user.totpSecret, now, o), code));
  if (passwordOk && offset !== undefined && store.useCode(user.id, stepOf(now) + offset)) {
    // The account-wide count stays, so a busy day of real sign-ins doesn't give a guesser more tries.
    store.forgetFailures(fromHere);
    return { token: store.openSession(user.id, at), userId: user.id };
  }
  const pausedHere = store.countFailure(fromHere, MAX_FROM_ADDRESS, PAUSE_MS, at), pausedEverywhere = store.countFailure(account, MAX_FOR_ACCOUNT, PAUSE_MS, at);
  return { userId: user.id, paused: pausedHere || pausedEverywhere };
}
function sameText(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
