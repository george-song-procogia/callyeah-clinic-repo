import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { SyntheticRecordSystem } from '../src/synthetic-record-system.ts';
import type { RecordSystem } from '../src/record-system.ts';
import { ClinicStore, type Role } from '../src/clinic-store.ts';
import { createClinicServer } from '../src/server.ts';
import { hashPassword, totp } from '../src/auth.ts';

export const ORIGIN = 'http://clinic.test';
export const MONDAY = '2030-01-07';
const PASSWORD = 'a long test passphrase';
const SECRET = Buffer.from('12345678901234567890');
export type Reply = { status: number; body: any; headers: Headers };
export type Call = (tool: string, body?: unknown) => Promise<Reply>;

export async function startClinic(t: TestContext, opts: { at?: string; wrap?: (r: RecordSystem) => RecordSystem; trustProxy?: boolean; publicOrigin?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'clinic-'));
  let now = new Date(opts.at ?? '2030-01-06T20:00:00Z');
  const clock = () => now;
  const records = new SyntheticRecordSystem({ path: join(dir, 'records.db'), offerKey: Buffer.alloc(32, 7), clock, timeZone: 'America/Vancouver' });
  records.addDoctor({ id: 'd1', name: 'Dr. Sample' }, { 1: ['09:00', '12:00'] });
  records.addAppointmentType({ id: 'visit', name: 'Visit', minutes: 15 });
  records.addAppointmentType({ id: 'form', name: 'Form completion', minutes: 15, feeCents: 5000 });
  records.addAppointmentType({ id: 'family', name: 'Family doctor request', minutes: 15, familyDoctorRequest: true });
  const store = new ClinicStore(join(dir, 'clinic.db'));
  store.setTags(['Phone', 'Follow-up']);
  for (const role of ['moa', 'manager', 'doctor', 'administrator'] as Role[])
    store.addUser({ id: role, username: role, name: `The ${role}`, role, passwordHash: await hashPassword(PASSWORD), totpSecret: SECRET });
  const agentKey = store.addAgent({ id: 'agent', name: 'Voice agent' });
  const server = createClinicServer({ store, records: opts.wrap ? opts.wrap(records) : records, clock, publicOrigin: opts.publicOrigin ?? ORIGIN, timeZone: 'America/Vancouver',
    trustProxy: opts.trustProxy ?? false, questionnaireUrl: 'https://clinic.example/new-patients' });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as AddressInfo).port;

  // node:http rather than fetch, because fetch refuses to set Host and Origin.
  const { request } = await import('node:http');
  const send = (path: string, body: unknown, headers: Record<string, string> = {}, method = 'POST') => new Promise<Reply>((resolve, reject) => {
    const r = request({ port, host: '127.0.0.1', path, method, headers: { host: 'clinic.test', origin: ORIGIN, 'content-type': 'application/json', ...headers } }, res => {
      let text = ''; res.on('data', c => text += c).on('end', () => {
        const h = new Headers(); for (const [k, v] of Object.entries(res.headers)) h.set(k, String(v));
        let parsed: unknown = text; try { parsed = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode!, body: parsed, headers: h });
      });
    });
    r.on('error', reject); r.end(method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
  });
  const advance = (minutes: number) => { now = new Date(now.getTime() + minutes * 60_000); };
  const signIn = (username: string, over: Record<string, unknown> = {}) =>
    send('/api/sign-in', { username, password: PASSWORD, code: totp(SECRET, now), ...over });
  const as = async (role: Role): Promise<Call> => {
    const r = await signIn(role);
    if (r.status !== 200) throw new Error(`sign-in failed: ${JSON.stringify(r.body)}`);
    const cookie = r.headers.get('set-cookie')!.split(';')[0]!;
    return (tool, body = {}) => send(`/api/tools/${tool}`, body, { cookie });
  };
  const agent = (callId = 'call-1'): Call => (tool, body = {}) =>
    send(`/api/tools/${tool}`, body, { authorization: `Bearer ${agentKey}`, 'x-call-id': callId });
  return { send, signIn, as, agent, advance, records, port };
}

export const SHIRIN = {
  firstName: 'Shirin', lastName: 'Ahmadi', dateOfBirth: '1984-03-09', healthNumber: '9000000001',
  email: 'shirin@example.test', phone: '604-555-0101', address: '1 Sample St, Vancouver BC V5K 0A1',
};

/** A record system that answers slowly, so overlapping requests really do overlap. */
export const slow = (r: RecordSystem) => new Proxy(r, { get: (o: any, k) => typeof o[k] !== 'function' ? o[k]
  : async (...args: unknown[]) => { await new Promise(done => setTimeout(done, 10)); return o[k](...args); } });
