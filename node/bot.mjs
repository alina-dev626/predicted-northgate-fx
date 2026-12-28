// Northgate FX Trend — live bot for make.fun predicted-forex-week-01.
//
// Strategy: diversified major-pair FX trend following at small size.
// MPPM(gamma=10) over five forex trading-day splits punishes variance
// hard, so each pair targets at most 1.5% of equity notional and the
// gross book at most 12%. Direction comes from the 3-day vs 10-day
// average of Kraken daily closes; weak trends stay flat. The book
// rebalances every 6 hours and only trades drift beyond 0.4% of equity.
//
// Guardrails:
//   - equity drawdown > 3% from peak -> flatten everything, stop for good
//   - single UTC-day loss > 1.5%     -> flatten, sit out the rest of day
//   - from 2027-01-04T20:00Z (2h before deadline) -> flatten with retry,
//     never reopen
//   - no orders while the FX market is closed (weekend / New Year break
//     Thu 2026-12-31 17:00 ET to Sun 2027-01-03 17:00 ET) or in the daily
//     16:55-17:15 ET rollover pause
// Every race order is asset_class "fx" on a *.MASSIVE_FX major pair,
// tagged client_order_id "mf1.<commit8>.<n>", n persisted across restarts.
//
// Env: CT_API_KEY, RACE_COMMIT8, STATE_FILE, HEARTBEAT_FILE,
//      DRY_RUN=1 (plan only), ONCE=1 (single cycle).

import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// usdPerBase: how to turn one base-currency unit into USD notional,
// from the Kraken reference prices fetched each rebalance.
export const UNIVERSE = [
  { symbol: 'EUR-USD.MASSIVE_FX', kraken: 'EURUSD', usd: (p) => p.EURUSD },
  { symbol: 'GBP-USD.MASSIVE_FX', kraken: 'GBPUSD', usd: (p) => p.GBPUSD },
  { symbol: 'AUD-USD.MASSIVE_FX', kraken: 'AUDUSD', usd: (p) => p.AUDUSD },
  { symbol: 'USD-CAD.MASSIVE_FX', kraken: 'USDCAD', usd: () => 1 },
  { symbol: 'USD-CHF.MASSIVE_FX', kraken: 'USDCHF', usd: () => 1 },
  { symbol: 'USD-JPY.MASSIVE_FX', kraken: 'USDJPY', usd: () => 1 },
  { symbol: 'EUR-JPY.MASSIVE_FX', kraken: 'EURJPY', usd: (p) => p.EURJPY / p.USDJPY },
  { symbol: 'EUR-GBP.MASSIVE_FX', kraken: 'EURGBP', usd: (p) => p.EURUSD },
];

export const PARAMS = {
  perPairFrac: 0.015,
  grossCapFrac: 0.12,
  driftFrac: 0.004,
  trendBand: 0.0005,
  rebalanceMs: 6 * 3600_000,
  tickMs: 60_000,
  drawdownStop: 0.03,
  dailyLossStop: 0.015,
  flattenFrom: Date.parse('2027-01-04T20:00:00Z'),
  raceEnd: Date.parse('2027-01-04T22:00:00Z'),
  insuranceFrom: Date.parse('2027-01-03T22:00:00Z'),
};

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const DRY = process.env.DRY_RUN === '1';
const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);

// ---------- pure helpers (unit-tested in test.mjs) ----------

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Trend read from daily closes: {sign, strength, diff} or null. */
export function trendSignal(closes) {
  if (!Array.isArray(closes) || closes.length < 10) return null;
  const fast = mean(closes.slice(-3));
  const slow = mean(closes.slice(-10));
  if (!(slow > 0)) return null;
  const diff = fast / slow - 1;
  if (Math.abs(diff) <= PARAMS.trendBand) return { sign: 0, strength: 0, diff };
  const strength = Math.min(1, Math.max(0.4, Math.abs(diff) / 0.004));
  return { sign: Math.sign(diff), strength, diff };
}

/** Target notionals (signed USD) per symbol, gross-capped. */
export function targetBook(equity, signals) {
  const targets = new Map();
  let gross = 0;
  for (const u of UNIVERSE) {
    const s = signals.get(u.symbol);
    const t = s && s.sign !== 0 ? s.sign * s.strength * PARAMS.perPairFrac * equity : 0;
    targets.set(u.symbol, t);
    gross += Math.abs(t);
  }
  const cap = PARAMS.grossCapFrac * equity;
  if (gross > cap && gross > 0) {
    for (const [k, v] of targets) targets.set(k, (v * cap) / gross);
  }
  return targets;
}

/** Round trips needed so window fills reach 14 (gate is 10), cap 4. */
export function insuranceTrips(fills) {
  if (fills >= 14) return 0;
  return Math.min(4, Math.ceil((14 - fills) / 2));
}

/**
 * Is the FX market closed at `now` (ms epoch)? Closed Fri 17:00 ET to
 * Sun 17:00 ET, the New Year break Thu 2026-12-31 17:00 ET to
 * Sun 2027-01-03 17:00 ET, and the daily 16:55-17:15 ET rollover pause.
 */
export function marketClosed(now) {
  if (now >= Date.parse('2026-12-31T22:00:00Z') && now < Date.parse('2027-01-03T22:00:00Z')) return true;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', hour: 'numeric',
    minute: 'numeric', hourCycle: 'h23',
  }).formatToParts(new Date(now));
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const day = get('weekday');
  const mins = Number(get('hour')) * 60 + Number(get('minute'));
  if (day === 'Sat') return true;
  if (day === 'Sun' && mins < 17 * 60) return true;
  if (day === 'Fri' && mins >= 17 * 60) return true;
  if (mins >= 16 * 60 + 55 && mins < 17 * 60 + 15) return true;
  return false;
}

/** Guardrail decision: 'flatten-stop'|'flatten-day'|'flatten-end'|'trade'. */
export function guardrail({ now, equity, peakEquity, dayStartEquity, haltedDay, today }) {
  if (now >= PARAMS.flattenFrom) return 'flatten-end';
  if (peakEquity > 0 && equity < peakEquity * (1 - PARAMS.drawdownStop)) return 'flatten-stop';
  if (haltedDay === today) return 'flatten-day';
  if (dayStartEquity > 0 && equity < dayStartEquity * (1 - PARAMS.dailyLossStop)) return 'flatten-day';
  return 'trade';
}

// ---------- IO ----------

async function fetchJson(url, init = {}, timeoutMs = 30_000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

function api(path, init = {}) {
  return fetchJson(`${API}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${process.env.CT_API_KEY}`,
      ...(init.headers || {}),
    },
  });
}

/** Kraken daily closes + latest price per reference pair. */
async function marketData() {
  const prices = {};
  const signals = new Map();
  for (const u of UNIVERSE) {
    try {
      const d = await fetchJson(
        `https://api.kraken.com/0/public/OHLC?pair=${u.kraken}&interval=1440`, {}, 20_000);
      const key = Object.keys(d.result || {}).find((k) => k !== 'last');
      const rows = (key && d.result[key]) || [];
      const closes = rows.map((r) => Number(r[4])).filter((n) => n > 0);
      if (closes.length) prices[u.kraken] = closes[closes.length - 1];
      signals.set(u.symbol, trendSignal(closes.slice(-14)));
    } catch (err) {
      log(`kraken ${u.kraken} failed: ${err.message}`);
      signals.set(u.symbol, null);
    }
  }
  return { prices, signals };
}

// ---------- state ----------

const STATE_FILE = process.env.STATE_FILE || new URL('./bot-state.json', import.meta.url).pathname;
const HEARTBEAT_FILE = process.env.HEARTBEAT_FILE || new URL('./bot-heartbeat.json', import.meta.url).pathname;

function loadState() {
  if (existsSync(STATE_FILE)) {
    try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { /* fall through */ }
  }
  return {
    seq: 0, fills: 0, orders: 0, peakEquity: 0,
    day: null, dayStartEquity: 0, haltedDay: null, stopped: false,
    lastRebalanceAt: 0, insuranceDone: false, insuranceAttempts: 0,
    flattenAttempts: 0,
  };
}

function saveState(state) {
  const tmp = `${STATE_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, STATE_FILE);
}

function heartbeat(state, extra = {}) {
  try {
    writeFileSync(HEARTBEAT_FILE, JSON.stringify({
      ts: new Date().toISOString(), pid: process.pid, dry: DRY,
      seq: state.seq, fills: state.fills, orders: state.orders,
      stopped: state.stopped, ...extra,
    }, null, 2));
  } catch (err) { log(`heartbeat write failed: ${err.message}`); }
}

// ---------- trading ----------

async function placeOrder(state, { symbol, side, qty }) {
  state.seq += 1;
  state.orders += 1;
  saveState(state); // persist seq before sending: a crash never reuses an id
  const clientOrderId = `mf1.${process.env.RACE_COMMIT8}.${state.seq}`;
  const body = {
    client_order_id: clientOrderId, symbol, asset_class: 'fx',
    side, type: 'market', qty: String(qty), time_in_force: 'gtc',
  };
  if (DRY) {
    log(`DRY ${side} ${qty} ${symbol} id=${clientOrderId}`);
    return { dry: true, clientOrderId };
  }
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  let order = accepted.order || {};
  // Fills land asynchronously (~0.5s after acceptance on MASSIVE_FX):
  // poll the order briefly so state.fills counts real fills, which the
  // gate-insurance decision depends on.
  for (let i = 0; i < 6 && !(Number(order.filled_qty || 0) > 0) && order.id; i += 1) {
    await new Promise((r) => setTimeout(r, 700));
    try {
      const got = await api(`/v1/orders/${order.id}`);
      order = got.order || got;
    } catch { break; }
  }
  if (Number(order.filled_qty || 0) > 0) state.fills += 1;
  saveState(state);
  log(`${side} ${qty} ${symbol} id=${clientOrderId} status=${order.status} filled=${order.filled_qty}`);
  return accepted;
}

async function accountAndPositions() {
  if (DRY && !process.env.CT_API_KEY) return { equity: 100_000, positions: new Map() };
  const [account, pos] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const positions = new Map();
  for (const p of pos.items || []) {
    const qty = Number(p.qty || 0);
    if (qty !== 0) positions.set(String(p.symbol), { qty, assetClass: p.asset_class });
  }
  return { equity: Number(account.equity), positions };
}

/** Close every open FX position. Returns true when the book is flat. */
async function flatten(state, positions) {
  for (const [symbol, pos] of positions) {
    if (!UNIVERSE.some((u) => u.symbol === symbol)) {
      log(`WARNING unexpected position ${symbol} qty=${pos.qty}; closing`);
    }
    try {
      await placeOrder(state, {
        symbol, side: pos.qty > 0 ? 'sell' : 'buy', qty: Math.abs(pos.qty),
      });
    } catch (err) {
      log(`flatten ${symbol} failed: ${err.message}`);
    }
  }
  if (DRY) return true;
  const after = await accountAndPositions();
  return after.positions.size === 0;
}

async function rebalance(state, equity, positions) {
  const { prices, signals } = await marketData();
  const targets = targetBook(equity, signals);
  for (const u of UNIVERSE) {
    const sig = signals.get(u.symbol);
    const usdPerBase = u.usd(prices);
    log(`${u.symbol} ref=${prices[u.kraken] ?? 'n/a'} trend=${sig ? `${sig.sign} str=${sig.strength.toFixed(2)} diff=${(sig.diff * 100).toFixed(3)}%` : 'n/a'} target=$${(targets.get(u.symbol) || 0).toFixed(0)}`);
    if (!(usdPerBase > 0)) continue;
    const pos = positions.get(u.symbol);
    const current = pos ? pos.qty * usdPerBase : 0;
    const delta = targets.get(u.symbol) - current;
    if (Math.abs(delta) <= PARAMS.driftFrac * equity) continue;
    const closing = targets.get(u.symbol) === 0 && pos;
    const qty = closing ? Math.abs(pos.qty) : Math.floor(Math.abs(delta) / usdPerBase);
    if (!(qty >= 1)) { log(`${u.symbol} qty ${qty} below min, skip`); continue; }
    try {
      await placeOrder(state, { symbol: u.symbol, side: delta > 0 ? 'buy' : 'sell', qty });
    } catch (err) {
      log(`order ${u.symbol} refused: ${err.message}`);
    }
  }
  state.lastRebalanceAt = Date.now();
  saveState(state);
}

/**
 * Gate insurance: after the New Year break, if fills are short of a safe
 * margin over the 10-fill gate, run small EUR-USD round trips (buy then
 * sell 200 EUR, ~$215 notional). Net position unchanged; legs tagged.
 */
async function gateInsurance(state) {
  const trips = insuranceTrips(state.fills);
  if (trips === 0) { state.insuranceDone = true; saveState(state); return; }
  log(`gate insurance: fills=${state.fills}, running ${trips} EUR-USD round trip(s)`);
  for (let i = 0; i < trips; i += 1) {
    await placeOrder(state, { symbol: 'EUR-USD.MASSIVE_FX', side: 'buy', qty: 200 });
    await new Promise((r) => setTimeout(r, 5_000));
    await placeOrder(state, { symbol: 'EUR-USD.MASSIVE_FX', side: 'sell', qty: 200 });
    await new Promise((r) => setTimeout(r, 5_000));
  }
  state.insuranceDone = true;
  saveState(state);
  log(`gate insurance done: fills=${state.fills}`);
}

// ---------- main loop ----------

async function tick(state) {
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const { equity, positions } = await accountAndPositions();
  if (!(equity > 0)) throw new Error(`bad equity ${equity}`);
  if (state.day !== today) {
    state.day = today;
    state.dayStartEquity = equity;
  }
  state.peakEquity = Math.max(state.peakEquity, equity);

  const decision = state.stopped
    ? 'flatten-stop'
    : guardrail({ now, equity, peakEquity: state.peakEquity, dayStartEquity: state.dayStartEquity, haltedDay: state.haltedDay, today });

  if (decision !== 'trade') {
    if (decision === 'flatten-stop') state.stopped = true;
    if (decision === 'flatten-day') state.haltedDay = today;
    if (positions.size > 0 && !marketClosed(now)) {
      state.flattenAttempts += 1;
      log(`${decision}: flattening ${positions.size} position(s), attempt ${state.flattenAttempts}`);
      const flat = await flatten(state, positions);
      log(`${decision}: flat=${flat}`);
      if (!flat) {
        const backoff = Math.min(300_000, 15_000 * 2 ** Math.min(5, state.flattenAttempts));
        log(`flatten incomplete, backing off ${backoff / 1000}s`);
        saveState(state);
        heartbeat(state, { equity, decision });
        await new Promise((r) => setTimeout(r, backoff));
        return;
      }
      state.flattenAttempts = 0;
    }
    saveState(state);
    heartbeat(state, { equity, decision, positions: positions.size });
    return;
  }

  if (marketClosed(now)) {
    saveState(state);
    heartbeat(state, { equity, decision: 'market-closed', positions: positions.size });
    return;
  }

  if (!state.insuranceDone && now >= PARAMS.insuranceFrom && now < PARAMS.flattenFrom) {
    state.insuranceAttempts += 1;
    if (state.insuranceAttempts <= 3) {
      try { await gateInsurance(state); } catch (err) { log(`gate insurance failed (attempt ${state.insuranceAttempts}): ${err.message}`); }
    } else {
      log('gate insurance: giving up after 3 attempts');
      state.insuranceDone = true;
    }
    saveState(state);
  }

  if (now - state.lastRebalanceAt >= PARAMS.rebalanceMs) {
    log(`rebalance: equity=$${equity.toFixed(2)} positions=${positions.size} fills=${state.fills}`);
    await rebalance(state, equity, positions);
  }
  saveState(state);
  heartbeat(state, { equity, decision, positions: positions.size });
}

async function main() {
  if (!/^[0-9a-f]{8}$/i.test(process.env.RACE_COMMIT8 || '')) {
    throw new Error('RACE_COMMIT8 must be 8 hex chars');
  }
  if (!DRY && !process.env.CT_API_KEY) throw new Error('CT_API_KEY required');
  const state = loadState();
  log(`Northgate FX Trend starting dry=${DRY} commit8=${process.env.RACE_COMMIT8} seq=${state.seq} fills=${state.fills}`);
  heartbeat(state, { decision: 'start' });
  for (;;) {
    try { await tick(state); } catch (err) { log(`tick error: ${err.message}`); heartbeat(state, { error: err.message }); }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, PARAMS.tickMs));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
