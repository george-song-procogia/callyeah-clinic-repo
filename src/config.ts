import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClinicStore } from './clinic-store.ts';
import { SyntheticRecordSystem } from './synthetic-record-system.ts';

export const dataDir = process.env.CLINIC_DATA_DIR ?? fileURLToPath(new URL('../data', import.meta.url));
export const timeZone = 'America/Vancouver';
export const credentialsFile = join(dataDir, 'dev-credentials.json');
export const clock = () => new Date();

/** Opens the data folder, readable only by the account running the service. */
export function openData() {
  process.umask(0o077);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700); // The folder may have existed already.
  const keyFile = join(dataDir, 'offer.key');
  if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  const offerKey = readFileSync(keyFile);
  // An empty key would let anyone forge a time slot.
  if (offerKey.length !== 32) throw new Error('offer.key is damaged. Delete it and start again; times already offered will need a new search.');
  return {
    store: new ClinicStore(join(dataDir, 'clinic.db')),
    records: new SyntheticRecordSystem({ path: join(dataDir, 'records.db'), offerKey, clock, timeZone }),
  };
}
