import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
  const keyFile = join(dataDir, 'offer.key');
  if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  return {
    store: new ClinicStore(join(dataDir, 'clinic.db')),
    records: new SyntheticRecordSystem({ path: join(dataDir, 'records.db'), offerKey: readFileSync(keyFile), clock, timeZone }),
  };
}
