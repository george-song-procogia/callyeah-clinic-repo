import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SHIRIN, startClinic } from './harness.ts';

test('staff sign in with a password and a one-time code', async t => {
  // RFC 6238 appendix B: at 1111111109 seconds the SHA-1 test secret gives ...081804
  const c = await startClinic(t, { at: '2005-03-18T01:58:29Z' });
  const ok = await c.signIn('moa', { code: '081804' });
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get('set-cookie')!;
  assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Strict/);
  const me = await c.send('/api/tools/me', {}, { cookie: cookie.split(';')[0]! });
  assert.deepEqual(me.body, { name: 'The moa', role: 'moa' });
});

test('a one-time code works once', async t => {
  const c = await startClinic(t);
  assert.equal((await c.signIn('moa')).status, 200);
  assert.equal((await c.signIn('moa')).status, 401);
  c.advance(1);
  assert.equal((await c.signIn('moa')).status, 200);
});

test('wrong password, wrong code and unknown user all get the same answer', async t => {
  const c = await startClinic(t);
  const replies = [await c.signIn('moa', { password: 'wrong' }), await c.signIn('moa', { code: '000000' }), await c.signIn('nobody')];
  for (const r of replies) { assert.equal(r.status, 401); assert.deepEqual(r.body, replies[0]!.body); }
});

test('five failed sign-ins pause the account for 15 minutes', async t => {
  const c = await startClinic(t);
  for (let i = 0; i < 5; i++) await c.signIn('moa', { password: 'wrong' });
  assert.equal((await c.signIn('moa')).status, 401);
  assert.equal((await c.signIn('manager')).status, 200);
  c.advance(16);
  assert.equal((await c.signIn('moa')).status, 200);
});

test('sessions end on sign-out and after 15 idle minutes', async t => {
  const c = await startClinic(t);
  const cookie = (await c.signIn('moa')).headers.get('set-cookie')!.split(';')[0]!;
  const me = () => c.send('/api/tools/me', {}, { cookie });
  c.advance(14); assert.equal((await me()).status, 200);
  c.advance(14); assert.equal((await me()).status, 200);
  c.advance(16); assert.equal((await me()).status, 401);
  const again = (await c.signIn('moa')).headers.get('set-cookie')!.split(';')[0]!;
  await c.send('/api/sign-out', {}, { cookie: again });
  assert.equal((await c.send('/api/tools/me', {}, { cookie: again })).status, 401);
});

test('requests from other sites, other hosts or without credentials are refused', async t => {
  const c = await startClinic(t);
  const cookie = (await c.signIn('moa')).headers.get('set-cookie')!.split(';')[0]!;
  assert.equal((await c.send('/api/tools/me', {}, { cookie, origin: 'https://evil.example' })).status, 403);
  assert.equal((await c.send('/api/tools/me', {}, { cookie, host: 'evil.example' })).status, 421);
  assert.equal((await c.send('/api/tools/me', {}, { cookie, 'content-type': 'text/plain' })).status, 415);
  assert.equal((await c.send('/api/tools/me', {})).status, 401);
  assert.equal((await c.send('/api/tools/me', {}, { authorization: 'Bearer wrong', 'x-call-id': 'x' })).status, 401);
  assert.equal((await c.send('/api/tools/me', '{"a":', { cookie })).status, 400);
  assert.equal((await c.send('/api/tools/me', { a: 'x'.repeat(300_000) }, { cookie })).status, 413);
});

test('T8: the voice agent is refused notes, results, settings and staff-only tools', async t => {
  const c = await startClinic(t), agent = c.agent();
  for (const tool of ['clinical_notes', 'results', 'settings', 'list_users', 'set_user_active', 'get_patient', 'day_schedule',
    'set_flag', 'remove_flag', 'add_note', 'list_callbacks', 'get_transcript', 'update_callback', 'mark_reviewed', 'patient_activity', 'constructor', '__proto__'])
    assert.equal((await agent(tool)).status, 403, tool);
  assert.equal((await agent('options')).status, 200);
});

test('administrators manage users but cannot reach patients, and nobody else can manage users', async t => {
  const c = await startClinic(t);
  const admin = await c.as('administrator'), moa = await c.as('moa');
  for (const tool of ['find_patient', 'get_patient', 'book', 'day_schedule', 'list_callbacks']) assert.equal((await admin(tool)).status, 403, tool);
  assert.equal((await moa('list_users')).status, 403);
  assert.equal((await admin('list_users')).body.users.length, 5);
  assert.doesNotMatch(JSON.stringify((await admin('list_users')).body), /scrypt|secret|hash/i);
  assert.equal((await admin('set_user_active', { userId: 'moa', active: false })).status, 200);
  assert.equal((await moa('me')).status, 401, 'an open session ends at once');
  assert.equal((await admin('set_user_active', { userId: 'administrator', active: false })).status, 409);
});

test('managers can see who viewed and changed a patient, including the voice agent', async t => {
  const c = await startClinic(t);
  const moa = await c.as('moa'), manager = await c.as('manager');
  const { body: { patient } } = await moa('register_patient', SHIRIN);
  await moa('get_patient', { patientId: patient.id });
  await c.agent()('find_patient', { name: 'Shirin Ahmadi', dateOfBirth: SHIRIN.dateOfBirth, phone: SHIRIN.phone });
  const { body } = await manager('patient_activity', { patientId: patient.id });
  assert.deepEqual(body.activity.map((a: any) => [a.who, a.action]).reverse(),
    [['The moa', 'register_patient'], ['The moa', 'get_patient'], ['Voice agent', 'find_patient']]);
  assert.equal((await moa('patient_activity', { patientId: patient.id })).status, 403);
});
