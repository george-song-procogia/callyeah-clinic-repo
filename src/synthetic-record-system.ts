import { DatabaseSync } from 'node:sqlite';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  Appointment, AppointmentType, Block, BookResult, DaySchedule, Doctor, NewPatient, Patient, PatientQuery, RecordSystem, Slot,
} from './record-system.ts';
import { addDays, addMinutes, localNow, weekday } from './time.ts';
import { digits, nameKey, phoneKey } from './text.ts';

const OFFER_MINUTES = 10;
const GRID_MINUTES = 15;

type Row = Record<string, unknown>;
type Offer = { patientId: string; doctorId: string; typeId: string; start: string; expires: number };
/** Weekday (0 = Sunday) to opening and closing time. */
export type WeeklyHours = { [weekday: number]: [string, string] };
export type Options = { path: string; offerKey: Buffer; clock: () => Date; timeZone: string };

/** Stand-in for CARLOS that holds made-up data only. */
export class SyntheticRecordSystem implements RecordSystem {
  readonly #db: DatabaseSync;
  readonly #options: Options;

  constructor(options: Options) {
    this.#options = options;
    this.#db = new DatabaseSync(options.path);
    this.#db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS doctor (id TEXT PRIMARY KEY, name TEXT NOT NULL, hours TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS appointment_type (id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS block (doctor_id TEXT NOT NULL REFERENCES doctor, start TEXT NOT NULL, end TEXT NOT NULL, reason TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS patient (
        id TEXT PRIMARY KEY, body TEXT NOT NULL, name_key TEXT NOT NULL, phone_key TEXT NOT NULL,
        health_number TEXT NOT NULL, date_of_birth TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS appointment (
        id TEXT PRIMARY KEY, patient_id TEXT NOT NULL REFERENCES patient, doctor_id TEXT NOT NULL REFERENCES doctor,
        type_id TEXT NOT NULL REFERENCES appointment_type, start TEXT NOT NULL, end TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'booked' CHECK (status IN ('booked', 'cancelled')), cancel_reason TEXT) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS one_booking_per_start ON appointment (doctor_id, start) WHERE status = 'booked';
      CREATE INDEX IF NOT EXISTS appointment_patient ON appointment (patient_id, start);
    `);
  }

  addDoctor(doctor: Doctor, hours: WeeklyHours) {
    this.#db.prepare('INSERT INTO doctor VALUES (?, ?, ?)').run(doctor.id, doctor.name, JSON.stringify(hours));
  }
  addAppointmentType(type: AppointmentType) {
    this.#db.prepare('INSERT INTO appointment_type VALUES (?, ?)').run(type.id, JSON.stringify(type));
  }
  addBlock(b: Block) {
    this.#db.prepare('INSERT INTO block VALUES (?, ?, ?, ?)').run(b.doctorId, b.start, b.end, b.reason);
  }

  async searchPatients(q: PatientQuery): Promise<Patient[]> {
    const where: string[] = [], values: string[] = [];
    const add = (sql: string, value: string) => { where.push(sql); values.push(value); };
    if (q.name) for (const word of nameKey(q.name).split(' ').filter(Boolean)) add(`instr(' ' || name_key, ' ' || ?) > 0`, word);
    if (q.phone) add('phone_key = ?', phoneKey(q.phone));
    if (q.dateOfBirth) add('date_of_birth = ?', q.dateOfBirth);
    if (q.healthNumber) add('health_number = ?', digits(q.healthNumber));
    if (!where.length) return [];
    return this.#all(`SELECT id, body FROM patient WHERE ${where.join(' AND ')} ORDER BY name_key LIMIT 50`, ...values).map(toPatient);
  }

  async getPatient(id: string) {
    const row = this.#all('SELECT id, body FROM patient WHERE id = ?', id)[0];
    return row && toPatient(row);
  }

  async createPatient(input: NewPatient): Promise<Patient> {
    const id = randomUUID();
    this.#db.prepare('INSERT INTO patient VALUES (?, ?, ?, ?, ?, ?)').run(
      id, JSON.stringify(input), nameKey(`${input.firstName} ${input.lastName}`), phoneKey(input.phone),
      digits(input.healthNumber), input.dateOfBirth);
    return { ...input, id };
  }

  async doctors() { return this.#all('SELECT id, name FROM doctor ORDER BY name').map(r => ({ id: String(r.id), name: String(r.name) })); }
  async appointmentTypes() {
    return this.#all('SELECT body FROM appointment_type ORDER BY rowid').map(r => JSON.parse(String(r.body)) as AppointmentType);
  }

  async daySchedule(date: string): Promise<DaySchedule> {
    const from = `${date}T00:00`, to = `${addDays(date, 1)}T00:00`;
    return {
      hours: this.#hours(date),
      blocks: this.#blocks(from, to),
      appointments: this.#all(`SELECT * FROM appointment WHERE start >= ? AND start < ? AND status = 'booked' ORDER BY start`, from, to).map(toAppointment),
    };
  }

  async findSlots(q: { patientId: string; typeId: string; fromDate: string; days: number; doctorId?: string }): Promise<Slot[]> {
    const type = this.#type(q.typeId);
    if (!type) return [];
    const now = localNow(this.#options.clock(), this.#options.timeZone), slots: Slot[] = [];
    for (let i = 0; i < q.days; i++) {
      const date = addDays(q.fromDate, i);
      for (const day of this.#hours(date)) {
        if (q.doctorId && day.doctorId !== q.doctorId) continue;
        for (let start = day.start; addMinutes(start, type.minutes) <= day.end; start = addMinutes(start, GRID_MINUTES)) {
          const end = addMinutes(start, type.minutes);
          if (start <= now || !this.#isFree(day.doctorId, start, end)) continue;
          const expires = this.#options.clock().getTime() + OFFER_MINUTES * 60_000;
          slots.push({ doctorId: day.doctorId, start, end, offer: this.#sign({ patientId: q.patientId, doctorId: day.doctorId, typeId: type.id, start, expires }) });
        }
      }
    }
    return slots.sort((a, b) => a.start.localeCompare(b.start) || a.doctorId.localeCompare(b.doctorId));
  }

  async book(token: string, expected: { patientId: string; typeId: string }): Promise<BookResult> {
    const offer = this.#verify(token), type = offer && this.#type(offer.typeId);
    if (!offer || !type || offer.patientId !== expected.patientId || offer.typeId !== expected.typeId) return { ok: false, reason: 'invalid_offer' };
    const end = addMinutes(offer.start, type.minutes), id = randomUUID();
    // IMMEDIATE takes the write lock before the check, so no other connection can book between check and insert.
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const open = this.#hours(offer.start.slice(0, 10)).some(h => h.doctorId === offer.doctorId && h.start <= offer.start && h.end >= end);
      const free = open && this.#isFree(offer.doctorId, offer.start, end);
      if (free) this.#db.prepare('INSERT INTO appointment (id, patient_id, doctor_id, type_id, start, end) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, offer.patientId, offer.doctorId, offer.typeId, offer.start, end);
      this.#db.exec('COMMIT');
      if (!free) return { ok: false, reason: 'slot_taken' };
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
    return { ok: true, appointment: (await this.getAppointment(id))! };
  }

  async getAppointment(id: string) {
    const row = this.#all('SELECT * FROM appointment WHERE id = ?', id)[0];
    return row && toAppointment(row);
  }
  async patientAppointments(patientId: string) {
    return this.#all('SELECT * FROM appointment WHERE patient_id = ? ORDER BY start', patientId).map(toAppointment);
  }
  async cancel(id: string, reason: string) {
    return this.#db.prepare(`UPDATE appointment SET status = 'cancelled', cancel_reason = ? WHERE id = ? AND status = 'booked'`).run(reason, id).changes === 1;
  }

  #all(sql: string, ...values: string[]): Row[] { return this.#db.prepare(sql).all(...values) as Row[]; }
  #type(id: string) {
    const row = this.#all('SELECT body FROM appointment_type WHERE id = ?', id)[0];
    return row && JSON.parse(String(row.body)) as AppointmentType;
  }
  #hours(date: string) {
    return this.#all('SELECT id, hours FROM doctor ORDER BY name').flatMap(r => {
      const h = (JSON.parse(String(r.hours)) as WeeklyHours)[weekday(date)];
      return h ? [{ doctorId: String(r.id), start: `${date}T${h[0]}`, end: `${date}T${h[1]}` }] : [];
    });
  }
  #blocks(from: string, to: string): Block[] {
    return this.#all('SELECT * FROM block WHERE start < ? AND end > ? ORDER BY start', to, from)
      .map(r => ({ doctorId: String(r.doctor_id), start: String(r.start), end: String(r.end), reason: String(r.reason) }));
  }
  #isFree(doctorId: string, start: string, end: string) {
    return this.#all(`SELECT 1 FROM appointment WHERE doctor_id = ? AND status = 'booked' AND start < ? AND end > ?
      UNION ALL SELECT 1 FROM block WHERE doctor_id = ? AND start < ? AND end > ? LIMIT 1`, doctorId, end, start, doctorId, end, start).length === 0;
  }

  #mac(body: string) { return createHmac('sha256', this.#options.offerKey).update(body).digest(); }
  #sign(offer: Offer) {
    const body = Buffer.from(JSON.stringify(offer)).toString('base64url');
    return `${body}.${this.#mac(body).toString('base64url')}`;
  }
  #verify(token: string): Offer | undefined {
    const [body, mac, extra] = token.split('.');
    if (!body || !mac || extra !== undefined) return undefined;
    const given = Buffer.from(mac, 'base64url'), expected = this.#mac(body);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
    const offer = JSON.parse(Buffer.from(body, 'base64url').toString()) as Offer;
    const now = this.#options.clock();
    return offer.expires > now.getTime() && offer.start > localNow(now, this.#options.timeZone) ? offer : undefined;
  }
}

const toPatient = (r: Row): Patient => ({ ...(JSON.parse(String(r.body)) as NewPatient), id: String(r.id) });
const toAppointment = (r: Row): Appointment => ({
  id: String(r.id), patientId: String(r.patient_id), doctorId: String(r.doctor_id), typeId: String(r.type_id),
  start: String(r.start), end: String(r.end), status: r.status === 'cancelled' ? 'cancelled' : 'booked',
  ...(r.cancel_reason == null ? {} : { cancelReason: String(r.cancel_reason) }),
});
