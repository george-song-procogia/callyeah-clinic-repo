/** Regressions from the first security and spec reviews. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MONDAY, SHIRIN, slow, startClinic, type Call } from './harness.ts';

const caller = { name: 'Shirin Ahmadi', dateOfBirth: SHIRIN.dateOfBirth, phone: SHIRIN.phone };
const slots = async (as: Call, patientId: string) => (await as('find_slots', { patientId, typeId: 'visit', fromDate: MONDAY, days: 1 })).body.slots;
const book = async (as: Call, patientId: string, over: object = {}) =>
  as('book', { patientId, typeId: 'visit', tags: ['Phone'], offer: (await slots(as, patientId))[0].offer, ...over });

test('the agent never receives a staff override reason', async t => {
  const c = await startClinic(t), moa = await c.as('moa'), agent = c.agent();
  const patientId = (await moa('register_patient', SHIRIN)).body.patient.id;
  const { flag } = (await moa('set_flag', { patientId, kind: 'message_only', note: '' })).body;
  const appointmentId = (await book(moa, patientId, { overrideReason: 'Shouted, but manager agreed' })).body.appointment.id;
  await moa('remove_flag', { patientId, flagId: flag.id });
  await agent('find_patient', caller);
  const moved = await agent('reschedule', { patientId, appointmentId, offer: (await slots(agent, patientId))[0].offer });
  assert.deepEqual(Object.keys(moved.body.appointment).sort(), ['doctorName', 'end', 'id', 'start', 'typeName']);
  assert.deepEqual(Object.keys((await book(agent, patientId)).body.appointment).sort(), ['doctorName', 'end', 'id', 'start', 'typeName']);
});

test('registering cannot be used to find out who is a patient', async t => {
  const c = await startClinic(t), moa = await c.as('moa'), agent = c.agent();
  await moa('register_patient', SHIRIN);
  assert.equal((await agent('register_patient', { ...SHIRIN, firstName: '-' })).body.error.field, 'firstName');
  for (let i = 0; i < 5; i++) assert.equal((await agent('register_patient', SHIRIN)).body.error.code, 'possible_duplicate');
  assert.equal((await agent('register_patient', SHIRIN)).body.error.code, 'too_many_attempts');
  assert.equal((await agent('find_patient', caller)).body.error.code, 'too_many_attempts');
});

test('the guess limit holds when guesses arrive together', async t => {
  const c = await startClinic(t, { wrap: slow }), agent = c.agent();
  const replies = await Promise.all(Array.from({ length: 30 }, (_, i) => agent('find_patient', { ...caller, dateOfBirth: `1984-03-${String(i + 1).padStart(2, '0')}` })));
  assert.equal(replies.filter(r => r.status === 200).length, 5);
});

test('a different spelling with the same birth date and phone or last name is a possible duplicate', async t => {
  const c = await startClinic(t), moa = await c.as('moa');
  await moa('register_patient', { ...SHIRIN, firstName: 'Mohammad', lastName: 'Hosseini' });
  const other = { ...SHIRIN, healthNumber: '9000000002' };
  assert.equal((await moa('register_patient', { ...other, firstName: 'Mohammed', lastName: 'Hosseini', phone: '604-555-0199' })).status, 409);
  assert.equal((await moa('register_patient', { ...other, firstName: 'Muhammad', lastName: 'Husseini' })).status, 409);
  assert.equal((await moa('register_patient', { ...other, firstName: 'Ali', lastName: 'Karimi', phone: '604-555-0199' })).status, 200);
});

test('the same registration sent many times at once makes one patient', async t => {
  const c = await startClinic(t, { wrap: slow }), moa = await c.as('moa');
  const replies = await Promise.all(Array.from({ length: 10 }, () => moa('register_patient', SHIRIN)));
  assert.equal(replies.filter(r => r.status === 200).length, 1);
});

test('a patient registered by the agent can hold one phone booking until staff check them', async t => {
  const c = await startClinic(t, { wrap: slow }), moa = await c.as('moa'), agent = c.agent();
  const patientId = (await agent('register_patient', SHIRIN)).body.patient.id;
  const open = await slots(agent, patientId);
  const replies = await Promise.all([0, 1, 2].map(i => book(agent, patientId, { offer: open[i].offer })));
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 409, 409]);
  assert.equal(replies.find(r => r.status === 409)!.body.error.code, 'needs_review');
  assert.equal((await moa('find_patient', { name: 'Shirin' })).body.patients[0].needsReview, true);
  await moa('mark_reviewed', { patientId });
  assert.equal((await book(agent, patientId)).status, 200);
});

test('moving an appointment that has no tag asks for one', async t => {
  const c = await startClinic(t), moa = await c.as('moa');
  const patientId = (await moa('register_patient', SHIRIN)).body.patient.id;
  const direct = await c.records.book((await slots(moa, patientId))[0].offer, { patientId, typeId: 'visit' });
  assert.ok(direct.ok);
  const move = async (over: object) => moa('reschedule', { patientId, appointmentId: direct.appointment.id, offer: (await slots(moa, patientId))[0].offer, ...over });
  assert.equal((await move({})).body.error.code, 'tag_required');
  assert.deepEqual((await move({ tags: ['Phone'] })).body.appointment.tags, ['Phone']);
});

test('one address cannot use up sign-in for everyone', async t => {
  const c = await startClinic(t, { trustProxy: true });
  const from = (ip: string, body: object) => c.send('/api/sign-in', body, { 'x-forwarded-for': `6.6.6.6, ${ip}` });
  for (let i = 0; i < 30; i++) await from('203.0.113.9', {});
  assert.equal((await from('203.0.113.9', {})).status, 429);
  assert.equal((await from('203.0.113.10', {})).status, 400);
});

test('failed sign-ins and sign-outs are logged against the account', async t => {
  const c = await startClinic(t), admin = await c.as('administrator');
  await c.signIn('moa', { password: 'wrong' });
  const cookie = (await c.signIn('moa')).headers.get('set-cookie')!.split(';')[0]!;
  await c.send('/api/sign-out', {}, { cookie });
  const { activity } = (await admin('sign_in_activity')).body;
  assert.deepEqual(activity.filter((a: any) => a.who === 'The moa').map((a: any) => `${a.action}:${a.outcome}`), ['sign_out:ok', 'sign_in:ok', 'sign_in:refused']);
});

test('older activity can be reached, and callback changes are part of it', async t => {
  const c = await startClinic(t), moa = await c.as('moa'), manager = await c.as('manager');
  const patientId = (await moa('register_patient', SHIRIN)).body.patient.id;
  const { callbackId } = (await moa('create_callback', { patientId, callerName: 'Shirin', phone: SHIRIN.phone, summary: 'x' })).body;
  await moa('update_callback', { callbackId, status: 'done' });
  for (let i = 0; i < 200; i++) await moa('get_patient', { patientId });
  const first = (await manager('patient_activity', { patientId })).body;
  assert.equal(first.activity.length, 200);
  const older = (await manager('patient_activity', { patientId, before: first.next })).body;
  // The manager's first look is itself logged, and is newer than the page boundary.
  assert.deepEqual(older.activity.map((a: any) => a.action), ['update_callback', 'create_callback', 'register_patient']);
  assert.equal(older.next, null);
});

test('no unfinished callback is hidden, and one call can leave only five', async t => {
  const c = await startClinic(t), moa = await c.as('moa'), agent = c.agent();
  const ask = { callerName: 'Ali', phone: '604-555-0102', summary: 'x', transcript: 'Caller: hello' };
  assert.equal((await agent('create_callback', { ...ask, transcript: '' })).body.error.field, 'transcript');
  for (let i = 0; i < 5; i++) assert.equal((await agent('create_callback', ask)).status, 200);
  assert.equal((await agent('create_callback', ask)).body.error.code, 'too_many_attempts');
  for (let i = 0; i < 200; i++) await moa('create_callback', ask);
  assert.equal((await moa('list_callbacks')).body.callbacks.length, 205);
});

test('if a collided move cannot be undone, staff are alerted', async t => {
  let calls = 0;
  const c = await startClinic(t, { wrap: r => new Proxy(r, { get: (o: any, k) => k !== 'cancel' ? (typeof o[k] === 'function' ? o[k].bind(o) : o[k])
    : async () => { if (calls++ === 0) return false; throw new Error('record system is down'); } }) });
  const moa = await c.as('moa'), patientId = (await moa('register_patient', SHIRIN)).body.patient.id;
  const appointmentId = (await book(moa, patientId)).body.appointment.id;
  assert.equal((await moa('reschedule', { patientId, appointmentId, offer: (await slots(moa, patientId))[0].offer })).body.error.code, 'not_active');
  const { callbacks } = (await moa('list_callbacks')).body;
  assert.equal(callbacks.length, 1);
  assert.match(callbacks[0].summary, /09:15/);
});
