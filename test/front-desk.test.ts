import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SHIRIN, startClinic } from './harness.ts';

const caller = { name: 'Shirin Ahmadi', dateOfBirth: SHIRIN.dateOfBirth, phone: SHIRIN.phone };

test('the agent reaches a patient only after identifying them on the same call', async t => {
  const c = await startClinic(t), moa = await c.as('moa'), agent = c.agent('call-1');
  const patientId = (await moa('register_patient', SHIRIN)).body.patient.id;
  const ask = (as = agent) => as('get_booking_status', { patientId });
  assert.equal((await ask()).body.error.code, 'caller_not_verified');
  assert.equal((await agent('find_patient', { name: caller.name, phone: caller.phone })).status, 400);
  assert.deepEqual((await agent('find_patient', { ...caller, name: 'Shirin' })).body, { match: 'none' });
  assert.deepEqual((await agent('find_patient', caller)).body, { match: 'one', patient: { id: patientId, firstName: 'Shirin' } });
  assert.equal((await ask()).body.status, 'allowed');
  assert.equal((await ask(c.agent('call-2'))).body.error.code, 'caller_not_verified');
  c.advance(16);
  assert.equal((await ask()).body.error.code, 'caller_not_verified');
});

test('a caller gets five wrong guesses per call', async t => {
  const c = await startClinic(t), moa = await c.as('moa'), agent = c.agent();
  await moa('register_patient', SHIRIN);
  for (let i = 1; i <= 5; i++) assert.deepEqual((await agent('find_patient', { ...caller, dateOfBirth: `1984-03-1${i}` })).body, { match: 'none' });
  assert.equal((await agent('find_patient', caller)).body.error.code, 'too_many_attempts');
  assert.equal((await c.agent('call-2')('find_patient', caller)).body.match, 'one');
});

test('possible duplicates are shown to staff and never guessed by the agent', async t => {
  const c = await startClinic(t), moa = await c.as('moa');
  await moa('register_patient', SHIRIN);
  const twin = { ...SHIRIN, healthNumber: '9000000002' };
  const staff = await moa('register_patient', twin);
  assert.equal(staff.status, 409);
  assert.equal(staff.body.error.duplicates[0].healthNumber, '9000000001');
  const agent = await c.agent()('register_patient', twin);
  assert.equal(agent.body.error.code, 'possible_duplicate');
  assert.equal(agent.body.error.duplicates, undefined);
  assert.equal((await moa('register_patient', { ...twin, confirmNotDuplicate: true })).status, 200);
  assert.deepEqual((await c.agent()('find_patient', caller)).body, { match: 'multiple' });
});

test('registration needs every field, filled in correctly', async t => {
  const c = await startClinic(t), moa = await c.as('moa');
  for (const field of Object.keys(SHIRIN)) {
    const r = await moa('register_patient', { ...SHIRIN, [field]: '' });
    assert.deepEqual([r.status, r.body.error.field], [400, field]);
  }
  for (const [field, value] of [['healthNumber', '123'], ['dateOfBirth', '2031-01-01'], ['dateOfBirth', '1984-02-30'], ['email', 'nope'], ['phone', '555']] as const)
    assert.equal((await moa('register_patient', { ...SHIRIN, [field]: value })).body.error.field, field);
});

test('patients registered by the agent wait for staff review', async t => {
  const c = await startClinic(t), moa = await c.as('moa');
  const patientId = (await c.agent()('register_patient', SHIRIN)).body.patient.id;
  const review = async () => (await moa('get_patient', { patientId })).body.needsReview;
  assert.equal(await review(), true);
  await moa('mark_reviewed', { patientId });
  assert.equal(await review(), false);
});

test('flags can be added, edited and removed, and each change is logged', async t => {
  const c = await startClinic(t), moa = await c.as('moa'), manager = await c.as('manager');
  const patientId = (await moa('register_patient', SHIRIN)).body.patient.id;
  const flags = async () => (await moa('get_patient', { patientId })).body.flags.map((f: any) => [f.kind, f.note]);
  const { flag } = (await moa('set_flag', { patientId, kind: 'other', note: 'Needs a ramp' })).body;
  await moa('set_flag', { patientId, kind: 'other', note: 'Needs ramp access', flagId: flag.id });
  await moa('set_flag', { patientId, kind: 'unpaid_balance', note: '$50' });
  await moa('set_flag', { patientId, kind: 'unpaid_balance', note: '$75' });
  assert.deepEqual(await flags(), [['other', 'Needs ramp access'], ['unpaid_balance', '$75']]);
  await moa('remove_flag', { patientId, flagId: flag.id });
  assert.deepEqual(await flags(), [['unpaid_balance', '$75']]);
  assert.equal((await moa('remove_flag', { patientId, flagId: flag.id })).status, 404);
  const details = (await manager('patient_activity', { patientId })).body.activity.filter((a: any) => /flag/.test(a.action) && a.outcome === 'ok').map((a: any) => a.detail);
  assert.equal(details.length, 5);
  assert.match(details[0], /Needs ramp access/);
});

test('front-desk notes appear on the patient summary with their author', async t => {
  const c = await startClinic(t), moa = await c.as('moa');
  const patientId = (await moa('register_patient', SHIRIN)).body.patient.id;
  await moa('add_note', { patientId, text: 'Prefers <b>mornings</b>' });
  const [note] = (await moa('get_patient', { patientId })).body.notes;
  assert.deepEqual([note.text, note.who], ['Prefers <b>mornings</b>', 'The moa']);
});

test('callbacks reach the inbox and can be assigned and finished', async t => {
  const c = await startClinic(t), moa = await c.as('moa'), agent = c.agent();
  const made = await agent('create_callback', { callerName: 'Ali', phone: '604-555-0102', summary: 'Asked about a referral', transcript: 'Caller: hello' });
  assert.ok(made.body.callbackId);
  assert.equal((await moa('callback_count')).body.open, 1);
  const [cb] = (await moa('list_callbacks')).body.callbacks;
  assert.deepEqual([cb.callerName, cb.summary, cb.hasTranscript, cb.owner, cb.status], ['Ali', 'Asked about a referral', true, null, 'open']);
  assert.equal((await moa('get_transcript', { callbackId: cb.id })).body.transcript, 'Caller: hello');
  assert.equal((await moa('update_callback', { callbackId: cb.id, status: 'in_progress', ownerId: 'moa' })).status, 200);
  assert.deepEqual((await moa('list_callbacks')).body.callbacks[0].owner, { id: 'moa', name: 'The moa' });
  assert.equal((await moa('update_callback', { callbackId: cb.id, status: 'in_progress', ownerId: 'administrator' })).status, 400);
  await moa('update_callback', { callbackId: cb.id, status: 'done', ownerId: 'moa' });
  assert.equal((await moa('callback_count')).body.open, 0);
  assert.equal((await agent('create_callback', { callerName: 'Ali', phone: '604-555-0102', summary: 'x', transcript: 'Caller: hello', patientId: 'guess' })).status, 403);
});

test('checking the inbox count in the background does not keep a session alive', async t => {
  const c = await startClinic(t), moa = await c.as('moa');
  for (let i = 0; i < 3; i++) { c.advance(7); await moa('callback_count'); }
  assert.equal((await moa('me')).status, 401);
});
