/** Regressions from the second security review. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ORIGIN, SHIRIN, startClinic } from './harness.ts';

const caller = { name: 'Shirin Ahmadi', dateOfBirth: SHIRIN.dateOfBirth, phone: SHIRIN.phone };

test('dates far in the future are refused, so a search cannot run forever', async t => {
  const c = await startClinic(t), moa = await c.as('moa');
  const patientId = (await moa('register_patient', SHIRIN)).body.patient.id;
  const find = (fromDate: string) => moa('find_slots', { patientId, typeId: 'visit', fromDate, days: 2 });
  assert.equal((await find('9999-12-31')).body.error.field, 'fromDate');
  assert.equal((await find('2031-02-01')).body.error.field, 'fromDate');
  assert.equal((await find('2030-12-31')).status, 200);
  assert.equal((await moa('day_schedule', { date: '9999-12-31' })).body.error.field, 'date');
});

test('the agent cannot spell out a surname by registering with parts of it', async t => {
  const c = await startClinic(t), moa = await c.as('moa');
  await moa('register_patient', SHIRIN);
  const other = { ...SHIRIN, healthNumber: '9000000002', phone: '604-555-0199' };
  assert.equal((await c.agent('a')('register_patient', { ...other, lastName: 'Ahm' })).status, 200);
  assert.equal((await c.agent('b')('register_patient', { ...other, healthNumber: '9000000003', lastName: 'AHMADI' })).body.error.code, 'possible_duplicate');
});

test('failed sign-ins from one address do not keep the real person out', async t => {
  const c = await startClinic(t, { trustProxy: true });
  const from = (ip: string, over: object = {}) => {
    const body = { username: 'moa', password: 'wrong', code: '000000', ...over };
    return c.send('/api/sign-in', body, { 'x-forwarded-for': ip });
  };
  for (let i = 0; i < 6; i++) await from('203.0.113.9');
  assert.equal((await c.signIn('moa')).status, 200);
});

test('guesses from many addresses still pause the account, and managers of accounts can see it', async t => {
  const c = await startClinic(t, { trustProxy: true }), admin = await c.as('administrator');
  for (let i = 0; i < 20; i++) await c.send('/api/sign-in', { username: 'moa', password: 'wrong', code: '000000' }, { 'x-forwarded-for': `203.0.113.${i + 1}` });
  assert.equal((await c.signIn('moa')).status, 401);
  assert.equal((await admin('sign_in_activity')).body.activity[0].outcome, 'paused');
  c.advance(16);
  assert.equal((await c.signIn('moa')).status, 200);
});

test('one IPv6 network counts as one address, however it is written', async t => {
  const c = await startClinic(t, { trustProxy: true });
  const from = (ip: string) => c.send('/api/sign-in', {}, { 'x-forwarded-for': ip });
  for (let i = 0; i < 30; i++) await from(`2001:db8:0:1::${i.toString(16)}`);
  assert.equal((await from('2001:0db8::1:ffff:0:0:9')).status, 429);
  assert.equal((await from('2001:db8:0:2::1')).status, 400);
  for (let i = 0; i < 30; i++) await from('::ffff:198.51.100.7');
  assert.equal((await from('198.51.100.7')).status, 429);
});

test('many sign-in requests from many addresses do not block everyone', async t => {
  const c = await startClinic(t, { trustProxy: true });
  for (let i = 0; i < 620; i++) await c.send('/api/sign-in', {}, { 'x-forwarded-for': `10.0.${i >> 8}.${i & 255}` });
  assert.equal((await c.signIn('moa')).status, 200);
});

test('only so many passwords are checked at once', async t => {
  const c = await startClinic(t, { trustProxy: true });
  const replies = await Promise.all(Array.from({ length: 40 }, (_, i) =>
    c.send('/api/sign-in', { username: 'nobody', password: 'x', code: '000000' }, { 'x-forwarded-for': `10.1.0.${i}` })));
  assert.deepEqual([...new Set(replies.map(r => r.status))].sort(), [401, 503]);
  assert.equal((await c.signIn('moa')).status, 200);
});

test('a request held open cannot finish after the account is turned off', async t => {
  const c = await startClinic(t), moa = await c.as('moa'), admin = await c.as('administrator');
  await moa('register_patient', SHIRIN);
  c.advance(1);
  const cookie = (await c.signIn('moa')).headers.get('set-cookie')!.split(';')[0]!;
  const body = JSON.stringify({ name: 'Shirin' });
  const status = new Promise<number>((done, fail) => {
    const r = request({ port: c.port, host: '127.0.0.1', method: 'POST', path: '/api/tools/find_patient',
      headers: { host: 'clinic.test', origin: ORIGIN, cookie, 'content-type': 'application/json', 'content-length': body.length } }, res => { res.resume(); done(res.statusCode!); });
    r.on('error', fail); r.write(body.slice(0, 3));
    setTimeout(async () => { await admin('set_user_active', { userId: 'moa', active: false }); r.end(body.slice(3)); }, 100);
  });
  assert.equal(await status, 401);
});

test('changing the call ID does not give endless identity guesses', async t => {
  const c = await startClinic(t), moa = await c.as('moa');
  await moa('register_patient', SHIRIN);
  for (let i = 0; i < 100; i++) assert.equal((await c.agent(`g${i}`)('find_patient', { ...caller, dateOfBirth: '1970-01-01' })).body.match, 'none');
  assert.equal((await c.agent('new')('find_patient', caller)).body.error.code, 'too_many_attempts');
  c.advance(61);
  assert.equal((await c.agent('later')('find_patient', caller)).status, 200);
});

test('callers who are identified do not use up the shared guesses', async t => {
  const c = await startClinic(t), moa = await c.as('moa');
  await moa('register_patient', SHIRIN);
  for (let i = 0; i < 110; i++) assert.equal((await c.agent(`ok${i}`)('find_patient', caller)).status, 200);
});

test('the callback list stays small and says how many are waiting', async t => {
  const c = await startClinic(t), moa = await c.as('moa');
  for (let i = 0; i < 510; i++) await moa('create_callback', { callerName: 'Ali', phone: '604-555-0102', summary: `n${i}`, transcript: 'x'.repeat(500) });
  const { body } = await moa('list_callbacks');
  assert.equal(body.callbacks.length, 500);
  assert.equal(body.waiting, 510);
  assert.equal(body.callbacks[0].summary, 'n0');
  assert.equal(body.callbacks[0].transcript, undefined);
});

test('over https the cookie is tied to this exact host', async t => {
  const c = await startClinic(t, { publicOrigin: 'https://clinic.test' });
  const { totp } = await import('../src/auth.ts');
  const r = await c.send('/api/sign-in', { username: 'moa', password: 'a long test passphrase', code: totp(Buffer.from('12345678901234567890'), new Date('2030-01-06T20:00:00Z')) }, { origin: 'https://clinic.test' });
  assert.match(r.headers.get('set-cookie')!, /^__Host-clinic_session=.*; Secure/);
  const cookie = r.headers.get('set-cookie')!.split(';')[0]!;
  assert.equal((await c.send('/api/tools/me', {}, { cookie, origin: 'https://clinic.test' })).status, 200);
});

test('the service refuses to start with a damaged signing key, and closes off a readable data folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'clinic-start-'));
  writeFileSync(join(dir, 'offer.key'), '');
  chmodSync(dir, 0o755);
  const r = spawnSync(process.execPath, ['src/main.ts'], { env: { ...process.env, CLINIC_DATA_DIR: dir, PORT: '0' }, timeout: 5000, encoding: 'utf8' });
  assert.match(r.stderr, /offer\.key/);
  assert.equal(r.status, 1);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
});
