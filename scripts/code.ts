/** Stands in for an authenticator app: prints the current one-time code for a made-up user. */
import { readFileSync } from 'node:fs';
import { totp } from '../src/auth.ts';
import { credentialsFile } from '../src/config.ts';

const { staff } = JSON.parse(readFileSync(credentialsFile, 'utf8')) as { staff: { username: string; oneTimeCodeSecretHex: string }[] };
const user = staff.find(s => s.username === process.argv[2]);
if (!user) throw new Error(`Choose one of: ${staff.map(s => s.username).join(', ')}`);
console.log(totp(Buffer.from(user.oneTimeCodeSecretHex, 'hex'), new Date()));
