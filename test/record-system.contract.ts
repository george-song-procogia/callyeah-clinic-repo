import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { RecordSystem } from '../src/record-system.ts';

/** What the harness must set up: one doctor working 09:00-12:00 on `workday` with 10:00-10:30 blocked, one 15-minute type. */
export type Fixture = {
  system: RecordSystem; /** A second, independent connection to the same data. */ second: RecordSystem;
  workday: string; dayOff: string; doctorId: string; typeId: string; advance(minutes: number): void;
};
const person = (n: number) => ({
  firstName: 'Test', lastName: `Person${n}`, dateOfBirth: '1980-02-03', healthNumber: `900000000${n % 10}`,
  email: `p${n}@example.test`, phone: `604555010${n % 10}`, address: '1 Sample St, Vancouver BC V5K 0A1',
});

export function recordSystemContract(name: string, make: () => Promise<Fixture>) {
  const slotsFor = (f: Fixture, patientId: string, fromDate = f.workday) =>
    f.system.findSlots({ patientId, typeId: f.typeId, fromDate, days: 1 });

  describe(`${name} keeps the record-system contract`, () => {
    test('finds a registered patient by name, phone, birth date or health number', async () => {
      const { system } = await make();
      const p = await system.createPatient({ ...person(1), firstName: 'Shirin', lastName: 'Ahmadi', phone: '(604) 555-0101' });
      for (const q of [{ name: 'shirin ahmadi' }, { name: 'Ahmadi' }, { phone: '604-555-0101' }, { dateOfBirth: '1980-02-03' }, { healthNumber: '9000 000 001' }])
        assert.deepEqual((await system.searchPatients(q)).map(x => x.id), [p.id], JSON.stringify(q));
      assert.deepEqual(await system.searchPatients({ name: 'Ahmadi', phone: '6045550199' }), []);
    });

    test('offers only working, unblocked, unbooked time', async () => {
      const f = await make();
      const p = await f.system.createPatient(person(1));
      const times = (await slotsFor(f, p.id)).map(s => s.start.slice(11));
      assert.deepEqual(times, ['09:00', '09:15', '09:30', '09:45', '10:30', '10:45', '11:00', '11:15', '11:30', '11:45']);
      assert.deepEqual(await slotsFor(f, p.id, f.dayOff), []);
    });

    test('a booked time is no longer offered, and is offered again after cancelling', async () => {
      const f = await make();
      const p = await f.system.createPatient(person(1));
      const first = (await slotsFor(f, p.id))[0]!;
      const booked = await f.system.book(first.offer, { patientId: p.id, typeId: f.typeId });
      assert.ok(booked.ok);
      assert.equal(booked.appointment.start, `${f.workday}T09:00`);
      assert.equal(booked.appointment.patientId, p.id);
      assert.equal((await slotsFor(f, p.id))[0]!.start, `${f.workday}T09:15`);
      assert.equal(await f.system.cancel(booked.appointment.id, 'Feeling better'), true);
      assert.equal(await f.system.cancel(booked.appointment.id, 'Again'), false);
      assert.equal((await slotsFor(f, p.id))[0]!.start, `${f.workday}T09:00`);
      const kept = await f.system.getAppointment(booked.appointment.id);
      assert.equal(kept?.status, 'cancelled');
      assert.equal(kept?.cancelReason, 'Feeling better');
    });

    test('T5: 50 simultaneous attempts at one time, over two connections, produce one booking', async () => {
      const f = await make();
      const offers = await Promise.all(Array.from({ length: 50 }, async (_, i) => {
        const p = await f.system.createPatient(person(i));
        return { offer: (await slotsFor(f, p.id))[0]!.offer, patientId: p.id };
      }));
      const results = await Promise.all(offers.map((o, i) => (i % 2 ? f.system : f.second).book(o.offer, { patientId: o.patientId, typeId: f.typeId })));
      assert.equal(results.filter(r => r.ok).length, 1);
      assert.ok(results.filter(r => !r.ok).every(r => !r.ok && r.reason === 'slot_taken'));
      assert.equal((await f.system.daySchedule(f.workday)).appointments.length, 1);
    });

    test('refuses offers that are altered, expired, or used for another patient or type', async () => {
      const f = await make();
      const p = await f.system.createPatient(person(1));
      const { offer } = (await slotsFor(f, p.id))[0]!;
      const expected = { patientId: p.id, typeId: f.typeId };
      const altered = (offer[5] === 'A' ? 'B' : 'A');
      assert.deepEqual(await f.system.book(offer.slice(0, 5) + altered + offer.slice(6), expected), { ok: false, reason: 'invalid_offer' });
      assert.deepEqual(await f.system.book('nonsense', expected), { ok: false, reason: 'invalid_offer' });
      for (const other of [{ ...expected, patientId: 'someone-else' }, { ...expected, typeId: 'another-type' }])
        assert.deepEqual(await f.system.book(offer, other), { ok: false, reason: 'invalid_offer' });
      f.advance(11);
      assert.deepEqual(await f.system.book(offer, expected), { ok: false, reason: 'invalid_offer' });
    });
  });
}
