import { isDate } from './time.ts';
import { digits } from './text.ts';

/** An expected refusal, safe to show to the caller. Anything else becomes a generic 500. */
export class Refusal extends Error {
  readonly status: number; readonly code: string; readonly extra: object;
  constructor(status: number, code: string, message: string, extra: object = {}) { super(message); this.status = status; this.code = code; this.extra = extra; }
}
const bad = (field: string, message: string) => new Refusal(400, 'invalid', message, { field });

/** Typed access to an untrusted JSON body. */
export class Input {
  readonly #body: Record<string, unknown>;
  constructor(body: unknown) {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw bad('', 'Expected an object');
    this.#body = body as Record<string, unknown>;
  }
  get(field: string): unknown { return Object.hasOwn(this.#body, field) ? this.#body[field] : undefined; }
  has(field: string) { const v = this.get(field); return v !== undefined && v !== null && v !== ''; }
  text(field: string, label: string, max = 100): string {
    const v = this.get(field);
    if (typeof v !== 'string' || !v.trim()) throw bad(field, `${label} is required`);
    if (v.length > max) throw bad(field, `${label} must be ${max} characters or fewer`);
    return v.trim();
  }
  /** A person's name: without at least one letter it would match anyone. */
  name(field: string, label: string) {
    const v = this.text(field, label);
    if (!/\p{L}/u.test(v)) throw bad(field, `${label} must contain a letter`);
    return v;
  }
  optional(field: string, label: string, max = 100) { return this.has(field) ? this.text(field, label, max) : undefined; }
  flag(field: string) { return this.get(field) === true; }
  date(field: string, label: string) {
    const v = this.text(field, label, 10);
    if (!isDate(v)) throw bad(field, `${label} must be a real date, as YYYY-MM-DD`);
    return v;
  }
  birthDate(today: string) {
    const v = this.date('dateOfBirth', 'Date of birth');
    if (v > today || v < '1900-01-01') throw bad('dateOfBirth', 'Date of birth must be between 1900 and today');
    return v;
  }
  phone() {
    const v = this.text('phone', 'Phone', 30), d = digits(v);
    if (!/^1?[2-9]\d{9}$/.test(d)) throw bad('phone', 'Phone must be a 10-digit number');
    return v;
  }
  healthNumber() {
    const d = digits(this.text('healthNumber', 'Health number', 20));
    if (!/^9\d{9}$/.test(d)) throw bad('healthNumber', 'Health number must be 10 digits starting with 9');
    return d;
  }
  email() {
    const v = this.text('email', 'Email', 200);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw bad('email', 'Email must look like name@example.com');
    return v;
  }
  oneOf<T extends string>(field: string, label: string, options: readonly T[]): T {
    const v = this.text(field, label);
    if (!options.includes(v as T)) throw bad(field, `${label} must be one of: ${options.join(', ')}`);
    return v as T;
  }
}
