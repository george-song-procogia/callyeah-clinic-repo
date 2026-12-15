/** Creates a made-up clinic. Nothing here describes a real person. Sign-in details go to data/dev-credentials.json. */
import { existsSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { hashPassword } from '../src/auth.ts';
import { clock, credentialsFile, dataDir, openData, timeZone } from '../src/config.ts';
import { addDays, localNow, weekday } from '../src/time.ts';
import type { Role } from '../src/clinic-store.ts';

if (existsSync(join(dataDir, 'clinic.db'))) {
  console.error('There is already data here. To start again, delete the data folder first.');
  process.exit(1);
}
const { store, records } = openData();
const week = (open: string, close: string, days = [1, 2, 3, 4, 5]) => Object.fromEntries(days.map(d => [d, [open, close] as [string, string]]));
records.addDoctor({ id: 'rahimi', name: 'Dr. Rahimi' }, week('09:00', '17:00'));
records.addDoctor({ id: 'chen', name: 'Dr. Chen' }, week('10:00', '18:00'));
records.addDoctor({ id: 'okafor', name: 'Dr. Okafor' }, week('09:00', '13:00', [1, 3, 5]));
records.addAppointmentType({ id: 'visit', name: 'Office visit', minutes: 15 });
records.addAppointmentType({ id: 'phone', name: 'Phone visit', minutes: 15 });
records.addAppointmentType({ id: 'physical', name: 'Complete physical', minutes: 45 });
records.addAppointmentType({ id: 'prenatal', name: 'Prenatal visit', minutes: 30 });
records.addAppointmentType({ id: 'form', name: 'Form completion', minutes: 15, feeCents: 5000 });
records.addAppointmentType({ id: 'family', name: 'Family doctor request', minutes: 30, familyDoctorRequest: true });
// Placeholders until the clinic supplies its own list.
store.setTags(['In person', 'Phone', 'New issue', 'Follow-up', 'Prescription renewal', 'Results', 'Form', 'Prenatal']);

const people = [
  ['Shirin', 'Ahmadi', '1984-03-09'], ['Shirin', 'Ahmadi', '1991-11-22'], ['Mohammad', 'Hosseini', '1975-06-14'], ['Mohammed', 'Hosseini', '1975-06-14'],
  ['Zahra', 'Karimi', '1968-01-30'], ['Amir-Hossein', 'Moradi', '2001-08-05'], ['Parisa', 'Jafari', '1995-12-12'], ['Ali', 'Rezaei', '1959-04-18'],
  ['Ali', 'Rezaei', '1988-09-27'], ['Nasrin', 'Ghorbani', '1979-07-03'], ['Zoé', 'Tremblay', '1990-02-17'], ['Wei', 'Zhang', '1982-10-08'],
  ['Harpreet', 'Gill', '1971-05-25'], ['Grace', "O'Connor", '2012-03-14'],
] as const;
const ids: string[] = [];
for (const [i, [firstName, lastName, dateOfBirth]] of people.entries()) ids.push((await records.createPatient({
  firstName, lastName, dateOfBirth, healthNumber: String(9000000001 + i), phone: `604-555-01${String(i + 1).padStart(2, '0')}`,
  email: `patient${i + 1}@example.test`, address: `${100 + i} Sample Street, Vancouver BC V5K 0A1`,
})).id);
store.addFlag(ids[2]!, 'unpaid_balance', 'Form fee from last visit, $50');
store.addFlag(ids[7]!, 'message_only', 'See manager before booking');
store.addFlag(ids[4]!, 'other', 'Needs step-free access');
store.setNeedsReview(ids[11]!, true);

const day = localNow(clock(), timeZone).slice(0, 10); let filled = 0;
for (let i = 0; filled < 4; i++) {
  const date = addDays(day, i);
  if ([0, 6].includes(weekday(date))) continue;
  records.addBlock({ doctorId: 'rahimi', start: `${date}T12:00`, end: `${date}T13:00`, reason: 'Lunch' });
  records.addBlock({ doctorId: 'chen', start: `${date}T13:00`, end: `${date}T14:00`, reason: 'Lunch' });
  for (let n = 0; n < 6; n++) {
    const patientId = ids[(filled * 5 + n * 2) % ids.length]!, typeId = (['visit', 'phone', 'physical', 'prenatal'] as const)[(n + filled) % 4]!;
    const slots = await records.findSlots({ patientId, typeId, fromDate: date, days: 1 }), slot = slots[(n * 7 + 3) % Math.max(slots.length, 1)];
    const made = slot && await records.book(slot.offer, { patientId, typeId });
    if (made?.ok) store.saveBooking(made.appointment.id, { tags: [typeId === 'phone' ? 'Phone' : 'In person', n % 2 ? 'Follow-up' : 'New issue'], feeConfirmed: false });
  }
  filled++;
}
const ago = (m: number) => clock().getTime() - m * 60_000;
store.addCallback({ at: ago(95), callerName: 'Parisa Jafari', phone: '604-555-0107', patientId: ids[6]!, summary: 'Wants to know whether a specialist referral was sent.',
  transcript: 'Agent: How can I help?\nCaller: I want to check if my referral went out.\nAgent: I can\'t see that, so I\'ll ask the clinic team to call you back.' });
store.addCallback({ at: ago(20), callerName: 'Unknown caller', phone: '604-555-0188', summary: 'Asked about the walk-in wait time, then left a voicemail.', transcript: 'Caller: Hi, how long is the wait today? Please call me back.' });

const staff = [];
for (const [username, name, role] of [['moa', 'Mina Sample', 'moa'], ['manager', 'Morgan Sample', 'manager'], ['doctor', 'Dr. Rahimi', 'doctor'], ['administrator', 'Alex Sample', 'administrator']] as const) {
  const password = randomBytes(12).toString('base64url'), secret = randomBytes(20);
  store.addUser({ id: username, username, name, role: role as Role, passwordHash: await hashPassword(password), totpSecret: secret });
  staff.push({ username, password, oneTimeCodeSecretHex: secret.toString('hex') });
}
const agentKey = store.addAgent({ id: 'voice-agent', name: 'Voice agent' });
writeFileSync(credentialsFile, JSON.stringify({ note: 'Made-up clinic on this machine only', staff, agentKey }, null, 2), { mode: 0o600 });
console.log('Created a made-up clinic. Sign-in details are in data/dev-credentials.json. Run "npm run code moa" for a one-time code.');
