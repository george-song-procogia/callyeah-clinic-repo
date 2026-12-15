import type { Actor, ClinicStore } from './clinic-store.ts';
import type { Patient, RecordSystem } from './record-system.ts';
import { Refusal, type Input } from './input.ts';
import { localNow } from './time.ts';

export type Clinic = { store: ClinicStore; records: RecordSystem; clock: () => Date; timeZone: string; questionnaireUrl: string };
/** `seen` collects the patients a request touched, so each one gets a line in the activity log. */
export type Context = Clinic & { actor: Actor; input: Input; seen: Set<string>; note: (detail: string) => void };

export const today = (c: Clinic) => localNow(c.clock(), c.timeZone).slice(0, 10);

/** Loads the patient named in the request. The voice agent only reaches a patient it has identified on this call. */
export async function patientFrom(c: Context): Promise<Patient> {
  const id = c.input.text('patientId', 'Patient');
  if (c.actor.role === 'agent' && !c.store.isVerified(c.actor.callId!, id, c.clock().getTime()))
    throw new Refusal(403, 'caller_not_verified', 'Identify the caller with find_patient first');
  const patient = await c.records.getPatient(id);
  if (!patient) throw new Refusal(404, 'not_found', 'Patient not found');
  c.seen.add(id);
  return patient;
}

const waiting = new Map<string, Promise<unknown>>();
/** Runs work for one key strictly one at a time, for checks that must still hold when the write happens. One service process only. */
export async function oneAtATime<T>(key: string, work: () => Promise<T>): Promise<T> {
  const mine = (waiting.get(key) ?? Promise.resolve()).then(work, work);
  waiting.set(key, mine);
  try { return await mine; } finally { if (waiting.get(key) === mine) waiting.delete(key); }
}
