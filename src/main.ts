import { clock, openData, timeZone } from './config.ts';
import { createClinicServer } from './server.ts';

const port = Number(process.env.PORT ?? 4310);
const publicOrigin = process.env.CLINIC_ORIGIN ?? `http://localhost:${port}`;
const { protocol, hostname, origin } = new URL(publicOrigin);
if (protocol !== 'https:' && hostname !== 'localhost') throw new Error('CLINIC_ORIGIN must use https unless it is localhost');

const questionnaireUrl = process.env.CLINIC_QUESTIONNAIRE_URL ?? 'https://clinic.example/new-patients';
// Always loopback: anything beyond this machine goes through a proxy that handles TLS.
createClinicServer({ ...openData(), clock, timeZone, publicOrigin: origin, questionnaireUrl, trustProxy: process.env.CLINIC_TRUST_PROXY === '1' })
  .listen(port, '127.0.0.1', () => console.log(`CallYeah Clinic (synthetic data) is at ${origin}`));
