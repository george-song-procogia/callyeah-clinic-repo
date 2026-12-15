import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

export type Role = 'moa' | 'manager' | 'doctor' | 'administrator' | 'agent';
export type Actor = { id: string; name: string; role: Role; /** Set for the voice agent: one value per phone call. */ callId?: string };
const LOG_PAGE = 200, FINISHED_SHOWN = 50, WAITING_SHOWN = 500;
type Row = Record<string, unknown>;
export type LogEntry = { at: number; userId: string; action: string; outcome: string; patientId?: string; detail?: string; callId?: string };
export const FLAG_KINDS = ['unpaid_balance', 'message_only', 'other'] as const;
export type Flag = { id: string; kind: (typeof FLAG_KINDS)[number]; note: string };
export const CALLBACK_STATUSES = ['open', 'in_progress', 'done'] as const;
export type CallbackStatus = (typeof CALLBACK_STATUSES)[number];
export type NewCallback = { at: number; callerName: string; phone: string; summary: string; transcript: string; patientId?: string };
/** What the clinic adds to an appointment: the record system holds only who, when and what type. */
export type BookingDetails = { tags: string[]; overrideReason?: string; feeConfirmed: boolean };

/** Keys and session tokens are random, so a plain digest is enough; only the digest is stored. */
export const digest = (token: string) => createHash('sha256').update(token).digest('hex');
export const newToken = () => randomBytes(32).toString('base64url');

/** Everything CallYeah Clinic keeps that the record system does not: users, rules data, callbacks and the activity log. */
export class ClinicStore {
  readonly #db: DatabaseSync;
  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS user (
        id TEXT PRIMARY KEY, username TEXT UNIQUE, name TEXT NOT NULL, role TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
        password_hash TEXT, totp_secret BLOB, last_code INTEGER NOT NULL DEFAULT 0,
        key_digest TEXT UNIQUE) STRICT;
      CREATE TABLE IF NOT EXISTS session (digest TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES user, started INTEGER NOT NULL, seen INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS verified_caller (call_id TEXT NOT NULL, patient_id TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY (call_id, patient_id)) STRICT;
      CREATE TABLE IF NOT EXISTS call_count (call_id TEXT NOT NULL, what TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (call_id, what)) STRICT;
      CREATE TABLE IF NOT EXISTS failure (key TEXT PRIMARY KEY, since INTEGER NOT NULL, n INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS needs_review (patient_id TEXT PRIMARY KEY) STRICT;
      CREATE TABLE IF NOT EXISTS tag (name TEXT PRIMARY KEY) STRICT;
      CREATE TABLE IF NOT EXISTS flag (id TEXT PRIMARY KEY, patient_id TEXT NOT NULL, kind TEXT NOT NULL, note TEXT NOT NULL) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS one_rule_flag ON flag (patient_id, kind) WHERE kind <> 'other';
      CREATE TABLE IF NOT EXISTS note (id INTEGER PRIMARY KEY, patient_id TEXT NOT NULL, at INTEGER NOT NULL, user_id TEXT NOT NULL REFERENCES user, text TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS booking (appointment_id TEXT PRIMARY KEY, details TEXT NOT NULL, cancelled_by TEXT) STRICT;
      CREATE TABLE IF NOT EXISTS callback (
        id TEXT PRIMARY KEY, at INTEGER NOT NULL, caller_name TEXT NOT NULL, phone TEXT NOT NULL, summary TEXT NOT NULL, transcript TEXT NOT NULL,
        patient_id TEXT, status TEXT NOT NULL DEFAULT 'open', owner_id TEXT REFERENCES user) STRICT;
      CREATE TABLE IF NOT EXISTS log (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, user_id TEXT NOT NULL, action TEXT NOT NULL,
        outcome TEXT NOT NULL, patient_id TEXT, detail TEXT, call_id TEXT) STRICT;
      CREATE INDEX IF NOT EXISTS log_patient ON log (patient_id, id);
      CREATE TRIGGER IF NOT EXISTS log_no_update BEFORE UPDATE ON log BEGIN SELECT RAISE(ABORT, 'the activity log is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS log_no_delete BEFORE DELETE ON log BEGIN SELECT RAISE(ABORT, 'the activity log is append-only'); END;
    `);
  }

  // Users and sessions
  addUser(u: { id: string; username: string; name: string; role: Role; passwordHash: string; totpSecret: Buffer }) {
    this.#run('INSERT INTO user (id, username, name, role, password_hash, totp_secret) VALUES (?, ?, ?, ?, ?, ?)',
      u.id, u.username, u.name, u.role, u.passwordHash, u.totpSecret);
  }
  /** Returns the agent's key. It is shown once and only its digest is kept. */
  addAgent(a: { id: string; name: string }): string {
    const key = newToken();
    this.#run(`INSERT INTO user (id, name, role, key_digest) VALUES (?, ?, 'agent', ?)`, a.id, a.name, digest(key));
    return key;
  }
  users() {
    return this.#all('SELECT id, name, role, active FROM user ORDER BY name')
      .map(r => ({ id: String(r.id), name: String(r.name), role: r.role as Role, active: r.active === 1 }));
  }
  setUserActive(id: string, active: boolean) {
    const found = this.#run('UPDATE user SET active = ? WHERE id = ?', active ? 1 : 0, id) === 1;
    if (!active) this.#run('DELETE FROM session WHERE user_id = ?', id);
    return found;
  }
  credentials(username: string) {
    const r = this.#all('SELECT * FROM user WHERE username = ? AND active = 1', username)[0];
    return r && { id: String(r.id), passwordHash: String(r.password_hash), totpSecret: Buffer.from(r.totp_secret as Uint8Array) };
  }
  /** True once `max` failures have been counted for this key. It lasts `windowMs` from the failure that reached the limit. */
  isPaused(key: string, max: number, windowMs: number, now: number) {
    return this.#all('SELECT 1 FROM failure WHERE key = ? AND n >= ? AND since > ?', key, max, now - windowMs).length === 1;
  }
  /** Counts a failure. True means this one reached the limit. */
  countFailure(key: string, max: number, windowMs: number, now: number) {
    this.#run('DELETE FROM failure WHERE since <= ?', now - windowMs);
    this.#run('INSERT INTO failure VALUES (?, ?, 1) ON CONFLICT (key) DO UPDATE SET n = n + 1, since = CASE WHEN n + 1 = ? THEN excluded.since ELSE since END', key, now, max);
    return this.#all('SELECT 1 FROM failure WHERE key = ? AND n = ?', key, max).length === 1;
  }
  forgetFailures(key: string) { this.#run('DELETE FROM failure WHERE key = ?', key); }
  uncountFailure(key: string) { this.#run('UPDATE failure SET n = n - 1 WHERE key = ? AND n > 0', key); }
  /** Marks a code as used. False means this code, or a later one, was already used. */
  useCode(id: string, counter: number) {
    return this.#run('UPDATE user SET last_code = ? WHERE id = ? AND last_code < ?', counter, id, counter) === 1;
  }
  openSession(userId: string, now: number) {
    const token = newToken();
    this.#run('INSERT INTO session VALUES (?, ?, ?, ?)', digest(token), userId, now, now);
    return token;
  }
  closeSession(token: string) { this.#run('DELETE FROM session WHERE digest = ?', digest(token)); }
  actorForSession(token: string, now: number, idleMs: number, maxMs: number, keepAlive: boolean): Actor | undefined {
    this.#run('DELETE FROM session WHERE seen < ? OR started < ?', now - idleMs, now - maxMs);
    const r = this.#all('SELECT u.id, u.name, u.role FROM session s JOIN user u ON u.id = s.user_id WHERE s.digest = ? AND u.active = 1', digest(token))[0];
    if (!r) return undefined;
    if (keepAlive) this.#run('UPDATE session SET seen = ? WHERE digest = ?', now, digest(token));
    return { id: String(r.id), name: String(r.name), role: r.role as Role };
  }
  actorForKey(key: string): Actor | undefined {
    const r = this.#all('SELECT id, name, role FROM user WHERE key_digest = ? AND active = 1', digest(key))[0];
    return r && { id: String(r.id), name: String(r.name), role: r.role as Role };
  }

  // Callers the voice agent has identified, per phone call
  verifyCaller(callId: string, patientId: string, expires: number) {
    this.#run('INSERT OR REPLACE INTO verified_caller VALUES (?, ?, ?)', callId, patientId, expires);
  }
  isVerified(callId: string, patientId: string, now: number) {
    return this.#all('SELECT 1 FROM verified_caller WHERE call_id = ? AND patient_id = ? AND expires > ?', callId, patientId, now).length === 1;
  }

  /** Counts one use of something limited per phone call. False means the limit was already reached. */
  useCallAllowance(callId: string, what: 'guess' | 'callback', max: number) {
    return this.#run('INSERT INTO call_count VALUES (?, ?, 1) ON CONFLICT (call_id, what) DO UPDATE SET n = n + 1 WHERE n < ?', callId, what, max) === 1;
  }
  returnCallAllowance(callId: string, what: 'guess' | 'callback') { this.#run('UPDATE call_count SET n = n - 1 WHERE call_id = ? AND what = ?', callId, what); }

  setNeedsReview(patientId: string, needed: boolean) {
    this.#run(needed ? 'INSERT OR IGNORE INTO needs_review VALUES (?)' : 'DELETE FROM needs_review WHERE patient_id = ?', patientId);
  }
  needsReview(patientId: string) { return this.#all('SELECT 1 FROM needs_review WHERE patient_id = ?', patientId).length === 1; }

  tags() { return this.#all('SELECT name FROM tag ORDER BY rowid').map(r => String(r.name)); }
  setTags(names: string[]) {
    this.#run('DELETE FROM tag');
    for (const n of names) this.#run('INSERT INTO tag VALUES (?)', n);
  }

  flags(patientId: string): Flag[] {
    return this.#all('SELECT id, kind, note FROM flag WHERE patient_id = ? ORDER BY rowid', patientId)
      .map(r => ({ id: String(r.id), kind: r.kind as Flag['kind'], note: String(r.note) }));
  }
  addFlag(patientId: string, kind: Flag['kind'], note: string): Flag {
    const id = randomUUID();
    this.#run('INSERT INTO flag VALUES (?, ?, ?, ?)', id, patientId, kind, note);
    return { id, kind, note };
  }
  editFlag(id: string, note: string) { this.#run('UPDATE flag SET note = ? WHERE id = ?', note, id); }
  removeFlag(id: string) { this.#run('DELETE FROM flag WHERE id = ?', id); }

  addNote(patientId: string, at: number, userId: string, text: string) {
    this.#run('INSERT INTO note (patient_id, at, user_id, text) VALUES (?, ?, ?, ?)', patientId, at, userId, text);
  }
  notes(patientId: string) {
    return this.#all('SELECT n.at, n.text, u.name AS who FROM note n JOIN user u ON u.id = n.user_id WHERE n.patient_id = ? ORDER BY n.id DESC', patientId)
      .map(r => ({ at: Number(r.at), who: String(r.who), text: String(r.text) }));
  }

  saveBooking(appointmentId: string, details: BookingDetails) {
    this.#run('INSERT INTO booking (appointment_id, details) VALUES (?, ?)', appointmentId, JSON.stringify(details));
  }
  markCancelled(appointmentId: string, userId: string) {
    this.#run(`INSERT INTO booking VALUES (?, '{"tags":[],"feeConfirmed":false}', ?)
      ON CONFLICT (appointment_id) DO UPDATE SET cancelled_by = excluded.cancelled_by`, appointmentId, userId);
  }
  /** Appointments made directly in the record system have no details here, so they come back with no tags. */
  booking(appointmentId: string): BookingDetails & { cancelledBy?: string } {
    const r = this.#all('SELECT b.details, u.name AS who FROM booking b LEFT JOIN user u ON u.id = b.cancelled_by WHERE b.appointment_id = ?', appointmentId)[0];
    if (!r) return { tags: [], feeConfirmed: false };
    return { ...(JSON.parse(String(r.details)) as BookingDetails), ...(r.who == null ? {} : { cancelledBy: String(r.who) }) };
  }

  addCallback(c: NewCallback): string {
    const id = randomUUID();
    this.#run('INSERT INTO callback (id, at, caller_name, phone, summary, transcript, patient_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id, c.at, c.callerName, c.phone, c.summary, c.transcript, c.patientId ?? null);
    return id;
  }
  /** Unfinished callbacks, oldest first, then the latest finished ones. Transcripts can be long, so they are read one at a time. */
  callbacks() {
    const select = 'SELECT c.id, c.at, c.caller_name, c.phone, c.summary, c.patient_id, c.status, c.owner_id, c.transcript <> \'\' AS has_transcript, u.name AS owner_name FROM callback c LEFT JOIN user u ON u.id = c.owner_id';
    return [...this.#all(`${select} WHERE c.status <> 'done' ORDER BY c.at, c.rowid LIMIT ${WAITING_SHOWN}`),
      ...this.#all(`${select} WHERE c.status = 'done' ORDER BY c.at DESC LIMIT ${FINISHED_SHOWN}`)].map(r => ({
      id: String(r.id), at: Number(r.at), callerName: String(r.caller_name), phone: String(r.phone), summary: String(r.summary), hasTranscript: r.has_transcript === 1,
      patientId: r.patient_id == null ? null : String(r.patient_id), status: r.status as CallbackStatus,
      owner: r.owner_id == null ? null : { id: String(r.owner_id), name: String(r.owner_name) },
    }));
  }
  openCallbackCount() { return Number(this.#all(`SELECT count(*) AS n FROM callback WHERE status <> 'done'`)[0]!.n); }
  transcript(id: string) {
    const r = this.#all('SELECT transcript FROM callback WHERE id = ?', id)[0];
    return r && String(r.transcript);
  }
  callbackPatient(id: string) {
    const r = this.#all('SELECT patient_id FROM callback WHERE id = ?', id)[0];
    return r?.patient_id == null ? undefined : String(r.patient_id);
  }
  updateCallback(id: string, status: CallbackStatus, ownerId: string | null) {
    return this.#run('UPDATE callback SET status = ?, owner_id = ? WHERE id = ?', status, ownerId, id) === 1;
  }

  // Activity log
  log(e: LogEntry) {
    this.#run('INSERT INTO log (at, user_id, action, outcome, patient_id, detail, call_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      e.at, e.userId, e.action, e.outcome, e.patientId ?? null, e.detail ?? null, e.callId ?? null);
  }
  /** Newest first. Pass the returned `next` back as `before` to reach older entries. */
  patientActivity(patientId: string, before = Number.MAX_SAFE_INTEGER) { return this.#activity('l.patient_id = ?', patientId, before); }
  signInActivity(before = Number.MAX_SAFE_INTEGER) { return this.#activity(`l.action IN ('sign_in', 'sign_out') AND ? = ''`, '', before); }
  #activity(where: string, value: string, before: number) {
    const rows = this.#all(`SELECT l.id, l.at, l.action, l.outcome, l.detail, u.name AS who FROM log l LEFT JOIN user u ON u.id = l.user_id
      WHERE ${where} AND l.id < ? ORDER BY l.id DESC LIMIT ${LOG_PAGE + 1}`, value, before);
    const page = rows.slice(0, LOG_PAGE);
    return {
      next: rows.length > LOG_PAGE ? Number(page.at(-1)!.id) : null,
      activity: page.map(r => ({ at: Number(r.at), who: String(r.who ?? 'Unknown'), action: String(r.action), outcome: String(r.outcome), detail: r.detail == null ? '' : String(r.detail) })),
    };
  }

  #all(sql: string, ...v: (string | number | null | Uint8Array)[]): Row[] { return this.#db.prepare(sql).all(...v) as Row[]; }
  #run(sql: string, ...v: (string | number | null | Uint8Array)[]) { return Number(this.#db.prepare(sql).run(...v).changes); }
}
