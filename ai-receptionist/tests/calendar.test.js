const test = require('node:test');
const assert = require('node:assert/strict');
const { parseAppointmentTime } = require('../calendar');

// Fixed reference: Friday, 25 Dec 2026, 12:30 PM IST (07:00 UTC)
const REF_NOW = new Date('2026-12-25T07:00:00.000Z');

test('parseAppointmentTime handles natural spoken weekdays in IST', () => {
    const mon = parseAppointmentTime('next Monday 4:00 PM', REF_NOW);
    assert.ok(mon instanceof Date);
    // Monday 28 Dec 2026 16:00 IST === 10:30 UTC
    assert.equal(mon.toISOString(), '2026-12-28T10:30:00.000Z');

    const monAlt = parseAppointmentTime('on Monday at 4:00 p.m.', REF_NOW);
    assert.equal(monAlt.toISOString(), '2026-12-28T10:30:00.000Z');
});

test('parseAppointmentTime handles tomorrow and month-day strings in IST', () => {
    const tom = parseAppointmentTime('tomorrow 10:30 am', REF_NOW);
    // Saturday 26 Dec 2026 10:30 IST === 05:00 UTC
    assert.equal(tom.toISOString(), '2026-12-26T05:00:00.000Z');

    const dec = parseAppointmentTime('Dec 29 2:00 PM', REF_NOW);
    // Tuesday 29 Dec 2026 14:00 IST === 08:30 UTC
    assert.equal(dec.toISOString(), '2026-12-29T08:30:00.000Z');
});

test('parseAppointmentTime preserves explicit ISO timestamps', () => {
    const iso = parseAppointmentTime('2026-12-28T16:00:00+05:30', REF_NOW);
    assert.equal(iso.toISOString(), '2026-12-28T10:30:00.000Z');
});
