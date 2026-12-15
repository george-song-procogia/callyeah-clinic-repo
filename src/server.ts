import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { isIPv6 } from 'node:net';
import { signIn } from './auth.ts';
import type { Actor } from './clinic-store.ts';
import { Input, Refusal } from './input.ts';
import type { Clinic } from './context.ts';
import { runTool } from './tools.ts';

export type ServerConfig = Clinic & { /** The exact address staff open, such as https://clinic.example. */ publicOrigin: string;
  /** True only behind a proxy that sets X-Forwarded-For itself. */ trustProxy: boolean };
const MAX_BODY = 256 * 1024, IDLE_MS = 15 * 60_000, SESSION_MS = 12 * 3_600_000;
const WINDOW_MS = 60_000, SIGN_INS_PER_ADDRESS = 30, CALLS_PER_WINDOW = 600, PASSWORD_CHECKS_AT_ONCE = 20;

const files = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']], ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']], ['/logo.png', ['logo.png', 'image/png']], ['/icon.png', ['icon.png', 'image/png']],
] as const);

const headers = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin', 'x-frame-options': 'DENY', 'cache-control': 'no-store',
};

export function createClinicServer(config: ServerConfig) {
  const origin = new URL(config.publicOrigin), secure = origin.protocol === 'https:';
  // Browsers accept the __Host- prefix only from this exact host over https, so a neighbouring site can't plant a session.
  const COOKIE = secure ? '__Host-clinic_session' : 'clinic_session';
  const counts = new Map<string, number>();
  let windowStart = 0, passwordChecks = 0;
  /** Allows `max` requests a minute for each key. */
  const limit = (key: string, max: number) => {
    const now = Date.now();
    if (now - windowStart > WINDOW_MS) { counts.clear(); windowStart = now; }
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    if (n > max) throw new Refusal(429, 'too_many_requests', 'Too many requests. Wait a minute and try again.');
  };
  const cookie = (value: string, maxAge: number) =>
    `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (req.headers.host !== origin.host) throw new Refusal(421, 'wrong_host', 'Unknown host');
    const path = req.url ?? '';
    if (req.method === 'GET') {
      const file = files.get(path.split('?')[0] as '/');
      if (!file) throw new Refusal(404, 'not_found', 'Not found');
      const content = readFileSync(new URL(`../web/${file[0]}`, import.meta.url));
      res.writeHead(200, { 'content-type': file[1] }).end(content);
      return;
    }
    if (req.method !== 'POST') throw new Refusal(405, 'method_not_allowed', 'Use POST');
    if (req.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') throw new Refusal(415, 'not_json', 'Send JSON');
    const now = config.clock(), bearer = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
    // Browsers always send Origin on POST. The voice agent is not a browser and carries no cookie to misuse.
    if (!bearer && req.headers.origin !== origin.origin) throw new Refusal(403, 'wrong_origin', 'Request came from another site');

    if (path === '/api/sign-in') {
      const address = addressOf(req);
      limit(`sign-in from ${address}`, SIGN_INS_PER_ADDRESS);
      const input = new Input(await readJson(req));
      const details = [input.text('username', 'Username'), input.text('password', 'Password', 200), input.text('code', 'Code', 10)] as const;
      // Checking a password is slow on purpose, so only a few may wait at a time.
      if (passwordChecks >= PASSWORD_CHECKS_AT_ONCE) throw new Refusal(503, 'busy', 'Sign-in is busy. Try again in a few seconds.');
      passwordChecks++;
      const session = await signIn(config.store, now, address, ...details).finally(() => { passwordChecks--; });
      if (session.paused) console.warn(`Sign-in is paused for ${session.userId} after repeated failures`);
      config.store.log({ at: now.getTime(), userId: session.userId ?? 'unknown', action: 'sign_in', outcome: session.token ? 'ok' : session.paused ? 'paused' : 'refused' });
      if (!session.token) throw new Refusal(401, 'sign_in_failed', 'Those details did not work. After several failed tries, wait 15 minutes.');
      res.setHeader('set-cookie', cookie(session.token, SESSION_MS / 1000));
      return json(res, 200, {});
    }
    const token = req.headers.cookie?.split(/;\s*/).find(c => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    if (path === '/api/sign-out') {
      const who = token && config.store.actorForSession(token, now.getTime(), IDLE_MS, SESSION_MS, false);
      if (token) config.store.closeSession(token);
      if (who) config.store.log({ at: now.getTime(), userId: who.id, action: 'sign_out', outcome: 'ok' });
      res.setHeader('set-cookie', cookie('', 0));
      return json(res, 200, {});
    }
    const tool = path.match(/^\/api\/tools\/([a-z_]{1,40})$/)?.[1];
    // The app polls this one unattended, so it must not keep an abandoned session open.
    const keepAlive = tool !== 'callback_count';
    const currentActor = () => {
      const actor = bearer ? agentActor(bearer, req.headers['x-call-id']) : token ? config.store.actorForSession(token, config.clock().getTime(), IDLE_MS, SESSION_MS, keepAlive) : undefined;
      if (!actor) throw new Refusal(401, 'signed_out', 'Sign in to continue');
      return actor;
    };
    limit(currentActor().id, CALLS_PER_WINDOW);
    if (!tool) throw new Refusal(404, 'not_found', 'Not found');
    const body = await readJson(req);
    // Checked again: the account may have been turned off while the body was arriving.
    json(res, 200, await runTool(config, currentActor(), tool, body));
  }

  /** The proxy appends the address it saw, so only the last entry can be trusted. */
  const addressOf = (req: IncomingMessage) => network(
    (config.trustProxy && String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1)!.trim()) || req.socket.remoteAddress || 'unknown');

  function agentActor(key: string, callId: string | string[] | undefined): Actor | undefined {
    const actor = config.store.actorForKey(key);
    if (!actor) return undefined;
    if (typeof callId !== 'string' || !/^[\w-]{1,100}$/.test(callId)) throw new Refusal(400, 'invalid', 'X-Call-Id is required');
    return { ...actor, callId };
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, connectionsCheckingInterval: 5_000 }, (req, res) => {
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    if (secure) res.setHeader('strict-transport-security', 'max-age=31536000');
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) return void res.destroy();
      if (error instanceof Refusal) {
        if (error.status === 413) res.setHeader('connection', 'close');
        return json(res, error.status, { error: { code: error.code, message: error.message, ...error.extra } });
      }
      console.error('Unexpected error:', error instanceof Error ? error.stack : 'unknown');
      json(res, 500, { error: { code: 'error', message: 'Something went wrong. Nothing more is known; try again.' } });
    });
  });
  return server;
}

/** One IPv6 customer controls a whole /64, so that counts as one address. IPv4 written as IPv6 counts as IPv4. */
function network(address: string) {
  const ip = address.toLowerCase().split('%')[0]!, mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  if (mapped) return mapped;
  if (!isIPv6(ip)) return ip;
  const [left = [], right = []] = ip.replace(/\d+\.\d+\.\d+\.\d+$/, '0:0').split('::').map(side => side.split(':').filter(Boolean));
  const groups = [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  return groups.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(':');
}
function json(res: ServerResponse, status: number, body: object) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
}
async function readJson(req: IncomingMessage): Promise<unknown> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > MAX_BODY) throw new Refusal(413, 'too_large', 'Request is too large');
    parts.push(part);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { throw new Refusal(400, 'invalid', 'Send valid JSON'); }
}
