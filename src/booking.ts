import { setTimeout as wait } from 'node:timers/promises';
import type { Appointment, AppointmentType, Patient } from './record-system.ts';
import { oneAtATime, patientFrom, type Clinic, type Context } from './context.ts';
import { Refusal } from './input.ts';
import { fullName } from './text.ts';
import { localNow } from './time.ts';

const RELEASE_DELAYS_MS = [0, 100, 400];

/** Safe for the agent to read aloud: it must never reveal that a flag exists, or why. */
const AGENT_WORDING = {
  blocked: 'The clinic needs to follow up before this can be booked. Offer to have someone call back.',
  message_only: 'Offer to take a message for the clinic team.',
} as const;

export function bookingStatus(c: Context, patientId: string): { status: 'allowed' | 'blocked' | 'message_only'; say?: string } {
  const kinds = new Set(c.store.flags(patientId).map(f => f.kind));
  const status = kinds.has('message_only') ? 'message_only' : kinds.has('unpaid_balance') ? 'blocked' : 'allowed';
  return status === 'allowed' ? { status } : { status, say: AGENT_WORDING[status] };
}

export function refuseIfMessageOnly(c: Context, patientId: string) {
  if (c.actor.role === 'agent' && bookingStatus(c, patientId).status === 'message_only')
    throw new Refusal(409, 'message_only', AGENT_WORDING.message_only);
}

/** B1, B2 and B4. Staff may override them with a reason, which is returned. The agent never can. */
function checkOverridableRules(c: Context, patientId: string, type?: AppointmentType): string | undefined {
  const { status } = bookingStatus(c, patientId), questionnaireUrl = c.questionnaireUrl;
  if (c.actor.role === 'agent') {
    if (status !== 'allowed') throw new Refusal(409, status, AGENT_WORDING[status]);
    if (type?.familyDoctorRequest) throw new Refusal(409, 'questionnaire', 'Direct the caller to the website questionnaire', { questionnaireUrl });
    return undefined;
  }
  const kinds = new Set(c.store.flags(patientId).map(f => f.kind)), rules: { rule: string; message: string }[] = [];
  if (kinds.has('unpaid_balance')) rules.push({ rule: 'B1', message: 'This patient has an unpaid balance.' });
  if (kinds.has('message_only')) rules.push({ rule: 'B2', message: 'This patient is flagged as message only.' });
  if (type?.familyDoctorRequest) rules.push({ rule: 'B4', message: 'Send the website questionnaire for family doctor requests.' });
  if (!rules.length) return undefined;
  const given = c.input.get('overrideReason'), reason = typeof given === 'string' && given.trim() ? c.input.text('overrideReason', 'Override reason', 500) : undefined;
  if (!reason) throw new Refusal(409, 'rule', rules.map(r => r.message).join(' '), { rules, questionnaireUrl });
  c.note(`Overrode ${rules.map(r => r.rule).join(', ')}: "${reason}"`);
  return reason;
}

export async function book(c: Context) {
  const { input, records, store } = c, patient = await patientFrom(c), typeId = input.text('typeId', 'Appointment type');
  const type = (await records.appointmentTypes()).find(t => t.id === typeId);
  if (!type) throw new Refusal(400, 'invalid', 'Unknown appointment type', { field: 'typeId' });
  const overrideReason = checkOverridableRules(c, patient.id, type);

  const tags = tagsFrom(c);
  const feeConfirmed = input.flag('feeConfirmed'); // B5
  if (type.feeCents && !feeConfirmed)
    throw new Refusal(409, 'fee_not_confirmed', 'State the fee and get a yes before booking', { field: 'feeConfirmed', feeCents: type.feeCents });

  const appointment = c.actor.role === 'agent' && store.needsReview(patient.id)
    ? await oneAtATime(patient.id, () => claimFirst(c, patient.id, typeId)) : await claim(c, patient.id, typeId);
  store.saveBooking(appointment.id, { tags, feeConfirmed, ...(overrideReason ? { overrideReason } : {}) });
  c.note(`Booked ${appointment.start}`);
  return { appointment: await replyWith(c, appointment) };
}

/** B3. This one cannot be overridden. */
function tagsFrom(c: Context): string[] {
  const approved = c.store.tags(), given = c.input.get('tags');
  if (!Array.isArray(given) || !given.length || !given.every(t => approved.includes(t)))
    throw new Refusal(409, 'tag_required', 'Choose at least one tag from the list', { field: 'tags', tags: approved });
  return [...new Set(given as string[])];
}

/** Someone the agent has just registered can hold one booking, so an unchecked record can't fill the schedule or avoid a flag for long. */
async function claimFirst(c: Context, patientId: string, typeId: string) {
  const now = localNow(c.clock(), c.timeZone);
  if ((await c.records.patientAppointments(patientId)).some(a => a.status === 'booked' && a.start > now))
    throw new Refusal(409, 'needs_review', 'The clinic needs to check the new registration before booking again. Offer a callback.');
  return claim(c, patientId, typeId);
}

export async function reschedule(c: Context) {
  const { store } = c, { patient, appointment: old } = await upcomingFrom(c);
  const overrideReason = checkOverridableRules(c, patient.id);
  const { cancelledBy: _, ...details } = store.booking(old.id);
  // Appointments made directly in the record system have no tag yet.
  if (!details.tags.length) details.tags = tagsFrom(c);
  const fresh = await claim(c, patient.id, old.typeId);
  store.saveBooking(fresh.id, { ...details, ...(overrideReason ? { overrideReason } : {}) });

  const released = await release(c, old, `Moved to ${spoken(fresh.start)}`);
  if (released === 'already_cancelled') {
    // Someone else cancelled or moved it meanwhile. Keep their change and give back the time taken here.
    if (await release(c, fresh, 'Original was changed by someone else') === 'failed')
      alertStaff(c, patient, `Cancel this time by hand: ${spoken(fresh.start)}. It was taken while moving an appointment that someone else had already changed, and could not be released.`);
    throw notActive();
  }
  if (released === 'failed')
    alertStaff(c, patient, `Cancel the old time by hand: ${spoken(old.start)}. The patient was moved to ${spoken(fresh.start)}, but the old time could not be released.`);
  c.note(`Moved ${old.start} to ${fresh.start}${released === 'failed' ? ', old time NOT released' : ''}`);
  return { appointment: await replyWith(c, fresh), oldTimeReleased: released === 'done' };
}

export async function cancel(c: Context) {
  const { appointment } = await upcomingFrom(c), reason = c.input.text('reason', 'Reason', 500);
  if (!await c.records.cancel(appointment.id, reason)) throw notActive();
  c.store.markCancelled(appointment.id, c.actor.id);
  c.note(`Cancelled ${appointment.start}: "${reason}"`);
  return {};
}

/** Adds names, and the details the record system does not hold. */
export async function describe(c: Clinic, a: Appointment) {
  const [doctors, types] = [await c.records.doctors(), await c.records.appointmentTypes()];
  return { ...a, ...c.store.booking(a.id), doctorName: doctors.find(d => d.id === a.doctorId)?.name ?? 'Unknown doctor', typeName: types.find(t => t.id === a.typeId)?.name ?? 'Unknown type' };
}

/** The agent gets only what a caller needs to hear. Override reasons and tags can hint at why a patient was flagged. */
export async function replyWith(c: Context, a: Appointment) {
  const full = await describe(c, a), { id, start, end, doctorName, typeName } = full;
  return c.actor.role === 'agent' ? { id, start, end, doctorName, typeName } : full;
}

const spoken = (start: string) => start.replace('T', ' at ');
const alertStaff = (c: Context, p: Patient, summary: string) =>
  c.store.addCallback({ at: c.clock().getTime(), callerName: fullName(p), phone: p.phone, patientId: p.id, transcript: '', summary });

const notActive = () => new Refusal(409, 'not_active', 'This appointment was already cancelled, moved or has passed');

async function upcomingFrom(c: Context) {
  const patient = await patientFrom(c);
  refuseIfMessageOnly(c, patient.id);
  const appointment = await c.records.getAppointment(c.input.text('appointmentId', 'Appointment'));
  if (!appointment || appointment.patientId !== patient.id) throw new Refusal(404, 'not_found', 'Appointment not found');
  if (appointment.status !== 'booked' || appointment.start <= localNow(c.clock(), c.timeZone)) throw notActive();
  return { patient, appointment };
}

async function claim(c: Context, patientId: string, typeId: string) {
  const result = await c.records.book(c.input.text('offer', 'Time', 2000), { patientId, typeId });
  if (result.ok) return result.appointment;
  throw result.reason === 'slot_taken'
    ? new Refusal(409, 'slot_taken', 'That time is no longer available. Choose another.')
    : new Refusal(409, 'invalid_offer', 'That time has expired. Search again.');
}

async function release(c: Context, old: Appointment, reason: string): Promise<'done' | 'already_cancelled' | 'failed'> {
  for (const [attempt, delay] of RELEASE_DELAYS_MS.entries()) {
    if (delay) await wait(delay);
    try {
      // After an error, "already cancelled" most likely means the earlier attempt worked but its reply was lost.
      if (!await c.records.cancel(old.id, reason) && attempt === 0) return 'already_cancelled';
      c.store.markCancelled(old.id, c.actor.id);
      return 'done';
    } catch (error) {
      console.error('Could not release the old time:', error instanceof Error ? error.message : 'unknown');
    }
  }
  return 'failed';
}
