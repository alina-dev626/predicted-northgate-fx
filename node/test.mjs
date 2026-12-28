// Unit checks for the pure strategy helpers. Run: node test.mjs
import assert from 'node:assert';
import { trendSignal, targetBook, insuranceTrips, marketClosed, guardrail, PARAMS, UNIVERSE } from './bot.mjs';

// trend: rising closes -> long; flat -> no side; too little data -> null
assert.equal(trendSignal([1, 1, 1, 1, 1, 1, 1, 1.01, 1.02, 1.03]).sign, 1);
assert.equal(trendSignal([1.03, 1.02, 1.01, 1, 1, 1, 1, 1, 1, 1]).sign, -1);
assert.equal(trendSignal(Array(10).fill(1.07)).sign, 0);
assert.equal(trendSignal([1, 2, 3]), null);

// sizing: per-pair cap 1.5%, gross cap 12% of equity
const signals = new Map(UNIVERSE.map((u) => [u.symbol, { sign: 1, strength: 1, diff: 0.01 }]));
const book = targetBook(100_000, signals);
let gross = 0;
for (const v of book.values()) { assert.ok(Math.abs(v) <= 1500.01); gross += Math.abs(v); }
assert.ok(gross <= 12_000.01, `gross ${gross}`);
const flat = targetBook(100_000, new Map());
for (const v of flat.values()) assert.equal(v, 0);

// gate insurance
assert.equal(insuranceTrips(14), 0);
assert.equal(insuranceTrips(20), 0);
assert.equal(insuranceTrips(12), 1);
assert.equal(insuranceTrips(0), 4);

// market hours (ET): New Year break, weekend, rollover pause, open hours
assert.equal(marketClosed(Date.parse('2027-01-01T15:00:00Z')), true); // New Year break
assert.equal(marketClosed(Date.parse('2027-01-02T15:00:00Z')), true); // Saturday
assert.equal(marketClosed(Date.parse('2027-01-03T21:00:00Z')), true); // Sun before 17 ET
assert.equal(marketClosed(Date.parse('2027-01-03T23:00:00Z')), false); // Sun after 17 ET
assert.equal(marketClosed(Date.parse('2026-12-29T22:00:00Z')), true); // 17:00 ET pause
assert.equal(marketClosed(Date.parse('2026-12-29T15:00:00Z')), false); // Tue 10:00 ET
assert.equal(marketClosed(Date.parse('2026-12-28T02:30:00Z')), false); // Sun 21:30 ET, open

// guardrails
const base = { now: Date.parse('2026-12-29T15:00:00Z'), equity: 100_000, peakEquity: 100_000, dayStartEquity: 100_000, haltedDay: null, today: '2026-12-29' };
assert.equal(guardrail(base), 'trade');
assert.equal(guardrail({ ...base, equity: 96_900 }), 'flatten-stop');
assert.equal(guardrail({ ...base, equity: 98_400, peakEquity: 98_500 }), 'flatten-day');
assert.equal(guardrail({ ...base, now: PARAMS.flattenFrom }), 'flatten-end');
assert.equal(guardrail({ ...base, haltedDay: '2026-12-29' }), 'flatten-day');

console.log('all tests passed');
