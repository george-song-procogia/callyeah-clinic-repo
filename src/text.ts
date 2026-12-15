export const digits = (s: string) => s.replace(/\D/g, '');
/** Canadian phone numbers match with or without the leading 1. */
export const phoneKey = (s: string) => digits(s).replace(/^1(?=\d{10}$)/, '');
/** Lower case, accents removed, single spaces: so "Zoé" matches "zoe". */
export const nameKey = (s: string) =>
  s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export const fullName = (p: { firstName: string; lastName: string }) => `${p.firstName} ${p.lastName}`;
