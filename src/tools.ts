import { CALLBACK_STATUSES, FLAG_KINDS, type Actor, type Role } from './clinic-store.ts';
import { oneAtATime, patientFrom, today, type Clinic, type Context } from './context.ts';
import type { NewPatient, Patient, PatientQuery } from './record-system.ts';
import { book, bookingStatus, cancel, describe, refuseIfMessageOnly, replyWith, reschedule } from './booking.ts';
import { Input, Refusal } from './input.ts';
import { addDays, localNow } from './time.ts';
import { fullName, nameKey, phoneKey } from './text.ts';

type Tool = { roles: readonly Role[]; run: (c: Context) => Promise<object> };

const FRONT_DESK = ['moa', 'manager', 'doctor'] as const;
const WITH_AGENT = [...FRONT_DESK, 'agent'] as const;
const STAFF = [...FRONT_DESK, 'administrator'] as const;
const VERIFIED_MS = 15 * 60_000, MAX_GUESSES = 5, MAX_CALLBACKS = 5, MAX_DAYS_AHEAD = 366;
// The call ID comes from the caller's side, so wrong guesses are also limited across all calls.
const ALL_CALLS_MS = 60 * 60_000, MAX_GUESSES_ALL_CALLS = 100;

const tooManyAttempts = () => new Refusal(429, 'too_many_attempts', 'Too many tries on this call. Someone from the clinic needs to follow up.');

/** Counted before searching, so guesses sent together can't slip past the limit. Call the result when the guess was right. */
function useGuess({ store, actor, clock }: Context) {
  const now = clock().getTime(), all = `identify ${actor.id}`;
  if (store.isPaused(all, MAX_GUESSES_ALL_CALLS, ALL_CALLS_MS, now) || !store.useCallAllowance(actor.callId!, 'guess', MAX_GUESSES)) throw tooManyAttempts();
  if (store.countFailure(all, MAX_GUESSES_ALL_CALLS, ALL_CALLS_MS, now)) console.warn('Phone identification is paused after repeated wrong guesses');
  return { correct: () => store.uncountFailure(all), returnToCall: () => store.returnCallAllowance(actor.callId!, 'guess') };
}

async function findPatient(c: Context) {
  const { input, actor, records, store } = c;
  if (actor.role === 'agent') {
    const name = input.name('name', 'Full name'), dateOfBirth = input.birthDate(today(c));
    if (!input.has('phone') && !input.has('healthNumber')) throw new Refusal(400, 'invalid', 'Phone or health number is required', { field: 'phone' });
    const query = { name, dateOfBirth, ...(input.has('phone') ? { phone: input.phone() } : {}), ...(input.has('healthNumber') ? { healthNumber: input.healthNumber() } : {}) };
    const guess = useGuess(c);
    const found = (await records.searchPatients(query)).filter(p => nameKey(fullName(p)) === nameKey(name));
    if (found.length !== 1) {
      c.note(found.length ? 'More than one match' : 'No match');
      return { match: found.length ? 'multiple' : 'none' };
    }
    const p = found[0]!;
    guess.correct();
    guess.returnToCall();
    store.verifyCaller(actor.callId!, p.id, c.clock().getTime() + VERIFIED_MS);
    c.seen.add(p.id);
    return { match: 'one', patient: { id: p.id, firstName: p.firstName } };
  }
  const query: PatientQuery = {};
  if (input.has('name')) query.name = input.text('name', 'Name');
  if (input.has('dateOfBirth')) query.dateOfBirth = input.birthDate(today(c));
  if (input.has('phone')) query.phone = input.phone();
  if (input.has('healthNumber')) query.healthNumber = input.healthNumber();
  if (!Object.keys(query).length) throw new Refusal(400, 'invalid', 'Enter a name, phone, date of birth or health number');
  const patients = await records.searchPatients(query);
  for (const p of patients) c.seen.add(p.id);
  return { patients: patients.map(p => ({ ...p, needsReview: store.needsReview(p.id) })) };
}

async function registerPatient(c: Context) {
  const { input } = c;
  const p: NewPatient = {
    firstName: input.name('firstName', 'First name'), lastName: input.name('lastName', 'Last name'), dateOfBirth: input.birthDate(today(c)),
    healthNumber: input.healthNumber(), email: input.email(), phone: input.phone(), address: input.text('address', 'Address', 300),
  };
  // "May already be registered" reveals something too, so registering uses up the same guesses as searching.
  const guess = c.actor.role === 'agent' ? useGuess(c) : undefined, result = await oneAtATime('register', () => registerIfNew(c, p));
  guess?.correct();
  return result;
}

async function registerIfNew(c: Context, p: NewPatient) {
  const { input, actor, records, store } = c, { dateOfBirth } = p;
  // First names are often spelled several ways, so a birth date with the same phone or last name is enough to ask.
  const alike = await Promise.all([{ healthNumber: p.healthNumber }, { dateOfBirth, phone: p.phone }, { dateOfBirth, name: p.lastName }].map(q => records.searchPatients(q)));
  // Searching also matches the start of a name. For the agent that would let a caller spell out a surname letter by letter.
  const sure = (x: Patient) => actor.role !== 'agent' || x.healthNumber === p.healthNumber || phoneKey(x.phone) === phoneKey(p.phone) || nameKey(x.lastName) === nameKey(p.lastName);
  const duplicates = [...new Map(alike.flat().filter(sure).map(x => [x.id, x])).values()];
  if (duplicates.length) {
    if (actor.role === 'agent') throw new Refusal(409, 'possible_duplicate', 'This person may already be registered. Create a callback for staff.');
    for (const d of duplicates) c.seen.add(d.id);
    if (!input.flag('confirmNotDuplicate')) throw new Refusal(409, 'possible_duplicate', 'This person may already be registered', { duplicates });
    c.note('Confirmed not a duplicate');
  }
  const patient = await records.createPatient(p);
  c.seen.add(patient.id);
  if (actor.role === 'agent') {
    store.setNeedsReview(patient.id, true);
    store.verifyCaller(actor.callId!, patient.id, c.clock().getTime() + VERIFIED_MS);
    return { patient: { id: patient.id, firstName: patient.firstName } };
  }
  return { patient };
}

async function getPatient(c: Context) {
  const patient = await patientFrom(c), { store } = c;
  const appointments = await Promise.all((await c.records.patientAppointments(patient.id)).map(a => describe(c, a)));
  return { patient, needsReview: store.needsReview(patient.id), flags: store.flags(patient.id), notes: store.notes(patient.id), appointments };
}

async function daySchedule(c: Context) {
  const date = c.input.date('date', 'Date'), day = await c.records.daySchedule(date);
  const appointments = await Promise.all(day.appointments.map(async a => {
    c.seen.add(a.patientId);
    const p = await c.records.getPatient(a.patientId);
    return { ...await describe(c, a), patientName: p ? fullName(p) : 'Unknown patient' };
  }));
  return { date, doctors: await c.records.doctors(), hours: day.hours, blocks: day.blocks, appointments };
}

async function findSlots(c: Context) {
  const patient = await patientFrom(c), { input } = c;
  refuseIfMessageOnly(c, patient.id);
  const fromDate = input.date('fromDate', 'From date'), days = input.get('days') ?? 7, doctorId = input.optional('doctorId', 'Doctor');
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 31) throw new Refusal(400, 'invalid', 'Days must be 1 to 31', { field: 'days' });
  // A search walks day by day, so an absurd date must never reach the record system.
  if (fromDate > addDays(today(c), MAX_DAYS_AHEAD)) throw new Refusal(400, 'invalid', 'From date must be within a year', { field: 'fromDate' });
  const names = new Map((await c.records.doctors()).map(d => [d.id, d.name]));
  const slots = await c.records.findSlots({ patientId: patient.id, typeId: input.text('typeId', 'Appointment type'), fromDate, days, ...(doctorId ? { doctorId } : {}) });
  return { slots: slots.map(s => ({ ...s, doctorName: names.get(s.doctorId) })) };
}

async function upcomingAppointments(c: Context) {
  const patient = await patientFrom(c), now = localNow(c.clock(), c.timeZone);
  refuseIfMessageOnly(c, patient.id);
  const upcoming = (await c.records.patientAppointments(patient.id)).filter(a => a.status === 'booked' && a.start > now);
  return { appointments: await Promise.all(upcoming.map(a => replyWith(c, a))) };
}

async function setFlag(c: Context) {
  const patient = await patientFrom(c), { input, store } = c;
  const kind = input.oneOf('kind', 'Flag', FLAG_KINDS), text = input.optional('note', 'Note', 500) ?? '', flagId = input.optional('flagId', 'Flag');
  if (kind === 'other' && !text) throw new Refusal(400, 'invalid', 'Note is required for this flag', { field: 'note' });
  // A patient has at most one flag per booking rule, so setting it again edits it.
  const existing = store.flags(patient.id).find(f => (flagId ? f.id === flagId && f.kind === kind : kind !== 'other' && f.kind === kind));
  if (flagId && !existing) throw new Refusal(404, 'not_found', 'Flag not found');
  c.note(existing ? `Edited ${kind}: "${existing.note}" to "${text}"` : `Added ${kind}: "${text}"`);
  if (!existing) return { flag: store.addFlag(patient.id, kind, text) };
  store.editFlag(existing.id, text);
  return { flag: { ...existing, note: text } };
}

async function removeFlag(c: Context) {
  const patient = await patientFrom(c), id = c.input.text('flagId', 'Flag');
  const flag = c.store.flags(patient.id).find(f => f.id === id);
  if (!flag) throw new Refusal(404, 'not_found', 'Flag not found');
  c.store.removeFlag(id);
  c.note(`Removed ${flag.kind}: "${flag.note}"`);
  return {};
}

async function addNote(c: Context) {
  const patient = await patientFrom(c);
  c.store.addNote(patient.id, c.clock().getTime(), c.actor.id, c.input.text('text', 'Note', 2000));
  return {};
}

async function markReviewed(c: Context) {
  c.store.setNeedsReview((await patientFrom(c)).id, false);
  return {};
}

async function createCallback(c: Context) {
  const { input } = c, patient = input.has('patientId') ? await patientFrom(c) : undefined;
  const fromAgent = c.actor.role === 'agent', callback = {
    at: c.clock().getTime(), callerName: input.text('callerName', 'Caller name'), phone: input.phone(), summary: input.text('summary', 'Summary', 1000),
    transcript: fromAgent ? input.text('transcript', 'Transcript', 50_000) : input.optional('transcript', 'Transcript', 50_000) ?? '', ...(patient ? { patientId: patient.id } : {}),
  };
  if (fromAgent && !c.store.useCallAllowance(c.actor.callId!, 'callback', MAX_CALLBACKS)) throw tooManyAttempts();
  return { callbackId: c.store.addCallback(callback) };
}

async function listCallbacks(c: Context) {
  const callbacks = c.store.callbacks();
  for (const b of callbacks) if (b.patientId) c.seen.add(b.patientId);
  return { waiting: c.store.openCallbackCount(), callbacks: callbacks.map(b => ({ ...b, needsReview: b.patientId !== null && c.store.needsReview(b.patientId) })) };
}

async function getTranscript(c: Context) {
  const id = c.input.text('callbackId', 'Callback'), transcript = c.store.transcript(id), patientId = c.store.callbackPatient(id);
  if (transcript === undefined) throw new Refusal(404, 'not_found', 'Callback not found');
  if (patientId) c.seen.add(patientId);
  return { transcript };
}

const frontDeskStaff = (c: Clinic) => c.store.users().filter(u => u.active && (FRONT_DESK as readonly Role[]).includes(u.role));

async function updateCallback(c: Context) {
  const { input } = c, id = input.text('callbackId', 'Callback'), ownerId = input.optional('ownerId', 'Owner') ?? null;
  if (ownerId && !frontDeskStaff(c).some(u => u.id === ownerId)) throw new Refusal(400, 'invalid', 'Choose an active staff member', { field: 'ownerId' });
  const status = input.oneOf('status', 'Status', CALLBACK_STATUSES), patientId = c.store.callbackPatient(id);
  if (patientId) c.seen.add(patientId);
  if (!c.store.updateCallback(id, status, ownerId)) throw new Refusal(404, 'not_found', 'Callback not found');
  c.note(`${id}: ${status}, owner ${ownerId ?? 'nobody'}`);
  return {};
}

async function options(c: Context) {
  const staff = c.actor.role === 'agent' ? {} : { staff: frontDeskStaff(c).map(u => ({ id: u.id, name: u.name })) };
  return { ...staff, doctors: await c.records.doctors(), types: await c.records.appointmentTypes(), tags: c.store.tags(), questionnaireUrl: c.questionnaireUrl, timeZone: c.timeZone };
}

async function setUserActive(c: Context) {
  const id = c.input.text('userId', 'User'), active = c.input.flag('active');
  if (id === c.actor.id && !active) throw new Refusal(409, 'own_account', 'You cannot turn off your own account');
  if (!c.store.setUserActive(id, active)) throw new Refusal(404, 'not_found', 'User not found');
  c.note(`${active ? 'Turned on' : 'Turned off'} ${id}`);
  return {};
}

function pageFrom(c: Context) {
  const before = c.input.get('before');
  return typeof before === 'number' && Number.isSafeInteger(before) ? before : undefined;
}

/** The only tools that exist, and who may use each. Anything missing here is refused for everyone. */
export const tools = new Map<string, Tool>(Object.entries({
  me: { roles: STAFF, run: async c => ({ name: c.actor.name, role: c.actor.role }) },
  options: { roles: WITH_AGENT, run: options },
  find_patient: { roles: WITH_AGENT, run: findPatient },
  register_patient: { roles: WITH_AGENT, run: registerPatient },
  get_patient: { roles: FRONT_DESK, run: getPatient },
  mark_reviewed: { roles: FRONT_DESK, run: markReviewed },
  day_schedule: { roles: FRONT_DESK, run: daySchedule },
  get_booking_status: { roles: WITH_AGENT, run: async c => bookingStatus(c, (await patientFrom(c)).id) },
  find_slots: { roles: WITH_AGENT, run: findSlots },
  upcoming_appointments: { roles: WITH_AGENT, run: upcomingAppointments },
  book: { roles: WITH_AGENT, run: book },
  reschedule: { roles: WITH_AGENT, run: reschedule },
  cancel: { roles: WITH_AGENT, run: cancel },
  set_flag: { roles: FRONT_DESK, run: setFlag },
  remove_flag: { roles: FRONT_DESK, run: removeFlag },
  add_note: { roles: FRONT_DESK, run: addNote },
  create_callback: { roles: WITH_AGENT, run: createCallback },
  list_callbacks: { roles: FRONT_DESK, run: listCallbacks },
  get_transcript: { roles: FRONT_DESK, run: getTranscript },
  update_callback: { roles: FRONT_DESK, run: updateCallback },
  callback_count: { roles: FRONT_DESK, run: async c => ({ open: c.store.openCallbackCount() }) },
  patient_activity: { roles: ['manager'], run: async c => c.store.patientActivity((await patientFrom(c)).id, pageFrom(c)) },
  sign_in_activity: { roles: ['administrator'], run: async c => c.store.signInActivity(pageFrom(c)) },
  list_users: { roles: ['administrator'], run: async c => ({ users: c.store.users() }) },
  set_user_active: { roles: ['administrator'], run: setUserActive },
} satisfies Record<string, Tool>));

/** These return no patient information. */
const UNLOGGED = new Set(['me', 'options', 'callback_count']);

/** Runs one tool as one actor and writes the activity log, whether it succeeds or is refused. */
export async function runTool(clinic: Clinic, actor: Actor, name: string, body: unknown): Promise<object> {
  const seen = new Set<string>(), notes: string[] = [], tool = tools.get(name);
  const log = (outcome: string) => {
    const entry = { at: clinic.clock().getTime(), userId: actor.id, action: tool ? name : 'unknown_tool', outcome,
      ...(actor.callId ? { callId: actor.callId } : {}), ...(notes.length ? { detail: notes.join('; ') } : {}) };
    if (!seen.size) clinic.store.log(entry);
    for (const patientId of seen) clinic.store.log({ ...entry, patientId });
  };
  try {
    if (!tool?.roles.includes(actor.role)) throw new Refusal(403, 'not_allowed', 'Your role cannot do this');
    const result = await tool.run({ ...clinic, actor, input: new Input(body), seen, note: d => void notes.push(d) });
    if (!UNLOGGED.has(name)) log('ok');
    return result;
  } catch (error) {
    log(error instanceof Refusal ? error.code : 'error');
    throw error;
  }
}
