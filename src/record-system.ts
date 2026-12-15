/**
 * The boundary between CallYeah Clinic and whichever system holds patients and appointments.
 * Every implementation must pass test/record-system.contract.ts.
 * Times are clinic-local wall-clock strings, "YYYY-MM-DDTHH:MM", so daylight saving never shifts them.
 */
export type NewPatient = {
  firstName: string; lastName: string; dateOfBirth: string; healthNumber: string;
  email: string; phone: string; address: string;
};
export type Patient = NewPatient & { id: string };
export type PatientQuery = { name?: string; dateOfBirth?: string; phone?: string; healthNumber?: string };
export type Doctor = { id: string; name: string };
export type AppointmentType = {
  id: string; name: string; minutes: number;
  /** Set when the clinic charges for this appointment, such as completing a form. */
  feeCents?: number;
  /** True for requests that go to the website questionnaire instead of being booked. */
  familyDoctorRequest?: boolean;
};
export type Slot = { doctorId: string; start: string; end: string; /** Opaque, short-lived and tied to one patient. */ offer: string };
export type Appointment = {
  id: string; patientId: string; doctorId: string; typeId: string; start: string; end: string;
  status: 'booked' | 'cancelled'; cancelReason?: string;
};
export type Block = { doctorId: string; start: string; end: string; reason: string };
export type DaySchedule = { hours: { doctorId: string; start: string; end: string }[]; blocks: Block[]; appointments: Appointment[] };
export type BookResult = { ok: true; appointment: Appointment } | { ok: false; reason: 'slot_taken' | 'invalid_offer' };

export interface RecordSystem {
  searchPatients(query: PatientQuery): Promise<Patient[]>;
  getPatient(id: string): Promise<Patient | undefined>;
  createPatient(input: NewPatient): Promise<Patient>;
  doctors(): Promise<Doctor[]>;
  appointmentTypes(): Promise<AppointmentType[]>;
  daySchedule(date: string): Promise<DaySchedule>;
  findSlots(query: { patientId: string; typeId: string; fromDate: string; days: number; doctorId?: string }): Promise<Slot[]>;
  /** Must re-check the time atomically: two callers holding offers for one time cannot both succeed.
   * An offer made for another patient or type than `expected` is invalid, so booking rules can't be dodged. */
  book(offer: string, expected: { patientId: string; typeId: string }): Promise<BookResult>;
  getAppointment(id: string): Promise<Appointment | undefined>;
  patientAppointments(patientId: string): Promise<Appointment[]>;
  /** Returns false when the appointment does not exist or is already cancelled. */
  cancel(appointmentId: string, reason: string): Promise<boolean>;
}
