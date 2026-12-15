import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MONDAY, SHIRIN, startClinic, type Call } from './harness.ts';

async function setup(t: Parameters<typeof startClinic>[0], opts: Parameters<typeof startClinic>[1] = {}) {
  const c = await startClinic(t, opts);
  const moa = await c.as('moa');
  const patientId = (await moa('register_patient', SHIRIN)).body.patient.id as string;
  const agent = c.agent();
  await agent('find_patient', { name: 'Shirin Ahmadi', dateOfBirth: SHIRIN.dateOfBirth, phone: SHIRIN.phone });
  const slots = async (as: Call, typeId = 'visit') => (await as('find_slots', { patientId, typeId, fromDate: MONDAY, days: 1 })).body.slots;
  const book = async (as: Call, over: object = {}, typeId = 'visit') =>
    as('book', { patientId, typeId, tags: ['Phone'], offer: (await slots(moa, typeId))[0].offer, ...over });
  const day = async () => (await moa('day_schedule', { date: MONDAY })).body.appointments;
  return { ...c, moa, agent, patientId, slots, book, day };
}

test('staff and the agent book a time, and it shows in the day schedule', async t => {
  const c = await setup(t);
  const byStaff = await c.book(c.moa, { tags: ['Phone', 'Follow-up'] });
  assert.equal(byStaff.status, 200);
  assert.equal(byStaff.body.appointment.start, `${MONDAY}T09:00`);
  const offer = (await c.slots(c.agent))[0].offer;
  assert.equal((await c.agent('book', { patientId: c.patientId, typeId: 'visit', tags: ['Phone'], offer })).status, 200);
  assert.deepEqual((await c.day()).map((a: any) => [a.start.slice(11), a.patientName, a.tags]),
    [['09:00', 'Shirin Ahmadi', ['Phone', 'Follow-up']], ['09:15', 'Shirin Ahmadi', ['Phone']]]);
});

test('T5: 50 simultaneous booking requests for one time produce one booking', async t => {
  const c = await setup(t);
  const offer = (await c.slots(c.moa))[0].offer;
  const replies = await Promise.all(Array.from({ length: 50 }, () =>
    c.moa('book', { patientId: c.patientId, typeId: 'visit', tags: ['Phone'], offer })));
  assert.equal(replies.filter(r => r.status === 200).length, 1);
  assert.ok(replies.filter(r => r.status !== 200).every(r => r.body.error.code === 'slot_taken'));
  assert.equal((await c.day()).length, 1);
});

test('B1: an unpaid balance blocks booking until cleared or overridden with a reason', async t => {
  const c = await setup(t);
  const flag = (await c.moa('set_flag', { patientId: c.patientId, kind: 'unpaid_balance', note: 'Form fee' })).body.flag;
  const staff = await c.book(c.moa);
  assert.equal(staff.status, 409);
  assert.deepEqual(staff.body.error.rules.map((r: any) => r.rule), ['B1']);
  assert.equal((await c.book(c.moa, { overrideReason: '   ' })).status, 409);

  const agent = await c.book(c.agent, { overrideReason: 'Caller says it is fine' });
  assert.equal(agent.status, 409);
  assert.equal(agent.body.error.code, 'blocked');
  assert.doesNotMatch(JSON.stringify(agent.body), /unpaid|balance|owe|flag|B1/i);
  assert.equal((await c.agent('get_booking_status', { patientId: c.patientId })).body.status, 'blocked');

  assert.equal((await c.book(c.moa, { overrideReason: 'Paid today in cash' })).status, 200);
  const activity = (await (await c.as('manager'))('patient_activity', { patientId: c.patientId })).body.activity;
  assert.match(activity.find((a: any) => a.action === 'book' && a.outcome === 'ok').detail, /B1.*Paid today in cash/);
  await c.moa('remove_flag', { patientId: c.patientId, flagId: flag.id });
  assert.equal((await c.book(c.moa)).status, 200);
});

test('B2: for a message-only patient the agent can only take a message, and never says why', async t => {
  const c = await setup(t);
  await c.book(c.moa);
  const appointmentId = (await c.day())[0].id;
  await c.moa('set_flag', { patientId: c.patientId, kind: 'message_only', note: 'Shouted at staff' });
  const who = { patientId: c.patientId };
  const status = await c.agent('get_booking_status', who);
  assert.equal(status.body.status, 'message_only');
  for (const r of [status, await c.book(c.agent), await c.agent('find_slots', { ...who, typeId: 'visit', fromDate: MONDAY, days: 1 }),
    await c.agent('upcoming_appointments', who), await c.agent('cancel', { ...who, appointmentId, reason: 'x' })]) {
    if (r !== status) assert.equal(r.body.error.code, 'message_only');
    assert.doesNotMatch(JSON.stringify(r.body), /shout|conduct|flag|B2/i);
  }
  assert.equal((await c.agent('create_callback', { ...who, callerName: 'Shirin', phone: SHIRIN.phone, summary: 'Wants a visit', transcript: 'Caller: hello' })).status, 200);
  assert.deepEqual((await c.book(c.moa)).body.error.rules.map((r: any) => r.rule), ['B2']);
  assert.equal((await c.book(c.moa, { overrideReason: 'Manager agreed' })).status, 200);
});

test('B3: every booking needs a tag from the approved list, and this cannot be overridden', async t => {
  const c = await setup(t);
  for (const as of [c.moa, c.agent]) for (const tags of [[], undefined, ['Made up'], 'Phone'])
    assert.equal((await c.book(as, { tags, overrideReason: 'In a hurry' })).body.error.code, 'tag_required');
});

test('B4: family doctor requests go to the questionnaire', async t => {
  const c = await setup(t);
  const agent = await c.book(c.agent, {}, 'family');
  assert.equal(agent.body.error.code, 'questionnaire');
  assert.equal(agent.body.error.questionnaireUrl, 'https://clinic.example/new-patients');
  assert.deepEqual((await c.book(c.moa, {}, 'family')).body.error.rules.map((r: any) => r.rule), ['B4']);
  assert.equal((await c.book(c.moa, { overrideReason: 'Dr. Sample agreed' }, 'family')).status, 200);
});

test('B5: a form appointment needs the fee confirmed, whatever type the request claims', async t => {
  const c = await setup(t);
  for (const as of [c.moa, c.agent]) {
    const r = await c.book(as, {}, 'form');
    assert.equal(r.body.error.code, 'fee_not_confirmed');
    assert.equal(r.body.error.feeCents, 5000);
  }
  const formOffer = (await c.slots(c.moa, 'form'))[0].offer;
  assert.equal((await c.book(c.agent, { offer: formOffer })).body.error.code, 'invalid_offer');
  assert.equal((await c.book(c.agent, { feeConfirmed: true }, 'form')).status, 200);
});

test('rescheduling books the new time, then opens the old one, keeping the tags', async t => {
  const c = await setup(t);
  const appointmentId = (await c.book(c.moa)).body.appointment.id;
  const offer = (await c.slots(c.agent))[3].offer;
  const r = await c.agent('reschedule', { patientId: c.patientId, appointmentId, offer });
  assert.equal(r.status, 200);
  assert.equal(r.body.oldTimeReleased, true);
  assert.deepEqual((await c.day()).map((a: any) => [a.start.slice(11), a.tags]), [['10:00', ['Phone']]]);
  assert.equal((await c.slots(c.moa))[0].start, `${MONDAY}T09:00`);
  assert.equal((await c.agent('reschedule', { patientId: c.patientId, appointmentId, offer })).body.error.code, 'not_active');
});

test('rescheduling to a taken time keeps the old one', async t => {
  const c = await setup(t);
  const appointmentId = (await c.book(c.moa)).body.appointment.id;
  const offer = (await c.slots(c.moa))[0].offer;
  await c.moa('book', { patientId: c.patientId, typeId: 'visit', tags: ['Phone'], offer });
  assert.equal((await c.moa('reschedule', { patientId: c.patientId, appointmentId, offer })).body.error.code, 'slot_taken');
  assert.equal((await c.day())[0].id, appointmentId);
});

test('two people moving one appointment at once leave the patient with one time', async t => {
  const c = await setup(t);
  const appointmentId = (await c.book(c.moa)).body.appointment.id;
  const s = await c.slots(c.moa);
  const r = await Promise.all([1, 2].map(i => c.moa('reschedule', { patientId: c.patientId, appointmentId, offer: s[i].offer })));
  assert.deepEqual(r.map(x => x.status).sort(), [200, 409]);
  assert.equal((await c.day()).length, 1);
});

test('if the old time cannot be released, the clinic retries and then alerts staff', async t => {
  let failures = 0;
  const wrap = (limit: number) => (r: any) => new Proxy(r, { get: (o, k) => {
    if (k === 'cancel' && failures < limit) return async () => { failures++; throw new Error('record system is down'); };
    const v = o[k]; return typeof v === 'function' ? v.bind(o) : v;
  } });
  for (const [limit, released, alerts] of [[1, true, 0], [99, false, 1]] as const) {
    failures = 0;
    const c = await setup(t, { wrap: wrap(limit) });
    const appointmentId = (await c.book(c.moa)).body.appointment.id;
    const r = await c.moa('reschedule', { patientId: c.patientId, appointmentId, offer: (await c.slots(c.moa))[0].offer });
    assert.equal(r.status, 200);
    assert.equal(r.body.oldTimeReleased, released);
    const { callbacks } = (await c.moa('list_callbacks')).body;
    assert.equal(callbacks.length, alerts);
    if (alerts) assert.match(callbacks[0].summary, /09:00/);
  }
});

test('cancelling needs a reason, opens the time and records who and why', async t => {
  const c = await setup(t);
  const appointmentId = (await c.book(c.moa)).body.appointment.id;
  const ask = { patientId: c.patientId, appointmentId };
  assert.equal((await c.agent('cancel', ask)).status, 400);
  assert.equal((await c.agent('cancel', { ...ask, reason: 'Feeling better' })).status, 200);
  assert.equal((await c.agent('cancel', { ...ask, reason: 'Again' })).body.error.code, 'not_active');
  assert.equal((await c.slots(c.moa))[0].start, `${MONDAY}T09:00`);
  const [a] = (await c.moa('get_patient', { patientId: c.patientId })).body.appointments;
  assert.deepEqual([a.status, a.cancelReason, a.cancelledBy], ['cancelled', 'Feeling better', 'Voice agent']);
});

test('nobody can change an appointment through a different patient', async t => {
  const c = await setup(t);
  const appointmentId = (await c.book(c.moa)).body.appointment.id;
  const other = (await c.moa('register_patient', { ...SHIRIN, firstName: 'Ali', healthNumber: '9000000002', confirmNotDuplicate: true })).body.patient.id;
  assert.equal((await c.moa('cancel', { patientId: other, appointmentId, reason: 'x' })).status, 404);
  const offer = (await c.slots(c.moa))[0].offer;
  assert.equal((await c.moa('book', { patientId: other, typeId: 'visit', tags: ['Phone'], offer })).body.error.code, 'invalid_offer');
});
