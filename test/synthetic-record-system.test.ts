import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordSystemContract } from './record-system.contract.ts';
import { SyntheticRecordSystem } from '../src/synthetic-record-system.ts';

recordSystemContract('Synthetic record system', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'clinic-')), 'records.db');
  let now = new Date('2030-01-06T20:00:00Z'); // Sunday noon in Vancouver
  const options = { path, offerKey: Buffer.alloc(32, 7), clock: () => now, timeZone: 'America/Vancouver' };
  const system = new SyntheticRecordSystem(options);
  system.addDoctor({ id: 'd1', name: 'Dr. Sample' }, { 1: ['09:00', '12:00'] });
  system.addAppointmentType({ id: 'visit', name: 'Visit', minutes: 15 });
  system.addBlock({ doctorId: 'd1', start: '2030-01-07T10:00', end: '2030-01-07T10:30', reason: 'Meeting' });
  return {
    system, second: new SyntheticRecordSystem(options), workday: '2030-01-07', dayOff: '2030-01-08', doctorId: 'd1', typeId: 'visit',
    advance: m => { now = new Date(now.getTime() + m * 60_000); },
  };
});
