/** Clinic-local wall-clock helpers. Local strings are compared as text and never pass through the server's own zone. */
export function localNow(now: Date, timeZone: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}
const asUtc = (local: string) => new Date(`${local}:00Z`);
export const addMinutes = (local: string, minutes: number) =>
  new Date(asUtc(local).getTime() + minutes * 60_000).toISOString().slice(0, 16);
export const addDays = (date: string, days: number) => addMinutes(`${date}T00:00`, days * 1440).slice(0, 10);
export const weekday = (date: string) => asUtc(`${date}T00:00`).getUTCDay();
/** True only for a real calendar date written YYYY-MM-DD. Later years would overflow the four-digit format used here. */
export function isDate(value: string): boolean {
  if (!/^[0-8]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}
