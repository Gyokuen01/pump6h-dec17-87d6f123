// Pump.fun 6H paper sprint bot (Dec 17 revision).
//
// Strategy: proven-curve pyramid.
// Entry gate (all must hold on the decision batch):
//   - real SOL reserve of the curve between 25 and 35 SOL,
//   - the largest single buyer's share of all-time buy SOL at most 20%,
//   - current price at least 93% of the curve's all-time high price,
//   - curve age at most 1500 slots since its CreateEvent.
// Among the known curves that pass the gate, the one with the highest
// 75-slot price momentum is picked (momentum ranks, it does not gate).
// A global 2500-slot cooldown separates new entries; at most 5 positions are
// held and a mint is never re-entered.
// Sizing: a 1.1 SOL probe, then +1.0 SOL ramp adds each time the gain versus
// average cost (fees included) crosses the next rung (+20%, +40%, +60%, ...),
// capped at 8 SOL total per coin. Each batch's buy is capped at 1% of the
// curve's real reserve and topped up on later batches until the current
// target is reached.
// Exits are always full: take profit at +100%, stop at -15%, and a stale exit
// when a position is older than 275 slots with gain below +10%. No trailing.
// Buy slippage tolerance 3000 bps, sell 10000 bps. Deterministic, stdlib only.

import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000;
const RESERVE_MIN = 25 * LAMPORTS;
const RESERVE_MAX = 35 * LAMPORTS;
const BUYER_SHARE_MAX = 0.2;
const HIGH_FRACTION = 0.93;
const AGE_MAX_SLOTS = 1500;
const MOMENTUM_SLOTS = 75;
const COOLDOWN_SLOTS = 2500;
const MAX_POSITIONS = 5;
const PROBE_LAMPORTS = 1.1 * LAMPORTS;
const RAMP_ADD_LAMPORTS = 1.0 * LAMPORTS;
const RAMP_RUNG = 0.2;
const COIN_CAP_LAMPORTS = 8 * LAMPORTS;
const ORDER_CAP_FRACTION = 0.01;
const TAKE_PROFIT = 1.0;
const STOP_LOSS = -0.15;
const STALE_SLOTS = 275;
const STALE_GAIN_MAX = 0.1;
const BUY_SLIPPAGE_BPS = 3000;
const SELL_SLIPPAGE_BPS = 10000;
const MIN_ORDER_LAMPORTS = 1_000_000;

interface CurveInfo {
  createdSlot: number | null;
  virtualQuote: number;
  virtualToken: number;
  realQuote: number;
  price: number;
  high: number;
  complete: boolean;
  totalBuy: number;
  buyers: Map<string, number>;
  maxBuyer: number;
  history: { slot: number; price: number }[];
  lastTradeSlot: number;
}

interface PositionInfo {
  target: number;
  spent: number;
  nextRung: number;
  firstSlot: number;
  exiting: boolean;
}

interface Holding {
  tokens: bigint;
  cost: number;
}

const curves = new Map<string, CurveInfo>();
const positions = new Map<string, PositionInfo>();
const everEntered = new Set<string>();
const pending = new Map<string, { side: string; mint: string; amount: number }>();
let holdings = new Map<string, Holding>();
let cash = 0;
let txFee = 105_000;
let maxOrdersPerBatch = 16;
let lastEntrySlot = -1_000_000_000;
let orderSeq = 0;

function newCurve(createdSlot: number | null): CurveInfo {
  return {
    createdSlot,
    virtualQuote: 0,
    virtualToken: 0,
    realQuote: 0,
    price: 0,
    high: 0,
    complete: false,
    totalBuy: 0,
    buyers: new Map(),
    maxBuyer: 0,
    history: [],
    lastTradeSlot: -1,
  };
}

function curveOf(mint: string): CurveInfo {
  let c = curves.get(mint);
  if (c === undefined) {
    c = newCurve(null);
    curves.set(mint, c);
  }
  return c;
}

function setReserves(c: CurveInfo, vq: string, vt: string, rq: string): void {
  c.virtualQuote = Number(vq);
  c.virtualToken = Number(vt);
  c.realQuote = Number(rq);
  if (c.virtualToken > 0) c.price = c.virtualQuote / c.virtualToken;
}

function pendingBuyLamports(mint: string): number {
  let sum = 0;
  for (const p of pending.values()) {
    if (p.side === 'buy' && p.mint === mint) sum += p.amount;
  }
  return sum;
}

function hasPending(mint: string, side: string): boolean {
  for (const p of pending.values()) {
    if (p.mint === mint && p.side === side) return true;
  }
  return false;
}

function freeCash(): number {
  let free = cash;
  for (const p of pending.values()) {
    free -= txFee;
    if (p.side === 'buy') free -= p.amount;
  }
  return free;
}

function committedCount(): number {
  const mints = new Set<string>(holdings.keys());
  for (const p of pending.values()) if (p.side === 'buy') mints.add(p.mint);
  for (const mint of positions.keys()) mints.add(mint);
  return mints.size;
}

function gainOf(mint: string): number | null {
  const h = holdings.get(mint);
  const c = curves.get(mint);
  if (h === undefined || c === undefined || h.cost <= 0 || c.price <= 0) return null;
  const value = Number(h.tokens) * c.price;
  return value / h.cost - 1;
}

function momentumOf(c: CurveInfo, slot: number): number {
  if (c.price <= 0 || c.history.length === 0) return -Infinity;
  const target = slot - MOMENTUM_SLOTS;
  let base: number | null = null;
  for (const snap of c.history) {
    if (snap.slot <= target) base = snap.price;
    else break;
  }
  if (base === null) base = c.history[0].price;
  if (base <= 0) return -Infinity;
  return c.price / base - 1;
}

function passesGate(c: CurveInfo, slot: number): boolean {
  if (c.complete || c.createdSlot === null) return false;
  if (slot - c.createdSlot > AGE_MAX_SLOTS) return false;
  if (c.realQuote < RESERVE_MIN || c.realQuote > RESERVE_MAX) return false;
  if (c.totalBuy <= 0) return false;
  if (c.maxBuyer / c.totalBuy > BUYER_SHARE_MAX) return false;
  if (c.high <= 0 || c.price < HIGH_FRACTION * c.high) return false;
  return true;
}

type Order = Record<string, unknown>;

function buyOrder(mint: string, lamports: number): Order {
  orderSeq += 1;
  const id = `o${orderSeq}`;
  const amount = Math.floor(lamports);
  pending.set(id, { side: 'buy', mint, amount });
  return {
    side: 'buy',
    client_id: id,
    mint,
    quote_lamports: String(amount),
    max_slippage_bps: BUY_SLIPPAGE_BPS,
  };
}

function sellOrder(mint: string, tokens: bigint): Order {
  orderSeq += 1;
  const id = `o${orderSeq}`;
  pending.set(id, { side: 'sell', mint, amount: 0 });
  return {
    side: 'sell',
    client_id: id,
    mint,
    token_amount: tokens.toString(),
    max_slippage_bps: SELL_SLIPPAGE_BPS,
  };
}

function handleBatch(batch: any): Order[] {
  const slot: number = batch.slot;
  const orders: Order[] = [];

  for (const f of batch.fills ?? []) {
    pending.delete(f.client_id);
    const pos = positions.get(f.mint);
    if (pos !== undefined) {
      if (f.side === 'buy' && f.status === 'filled') pos.spent += Number(f.quote_lamports);
      if (f.side === 'sell' && f.status !== 'filled') pos.exiting = false;
    }
  }

  cash = Number(batch.account.cash_lamports);
  holdings = new Map();
  for (const p of batch.account.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) holdings.set(p.mint, { tokens, cost: Number(p.cost_lamports) });
  }

  for (const m of batch.marks ?? []) {
    const c = curveOf(m.mint);
    setReserves(c, m.virtual_quote_reserves, m.virtual_token_reserves, m.real_quote_reserves);
  }

  const touched = new Set<string>();
  for (const e of batch.events ?? []) {
    if (e.event === 'CreateEvent') {
      const c = newCurve(e.slot);
      setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, '0');
      curves.set(e.mint, c);
    } else if (e.event === 'TradeEvent') {
      const c = curveOf(e.mint);
      setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves);
      c.lastTradeSlot = e.slot;
      if (c.price > c.high) c.high = c.price;
      if (e.is_buy) {
        const amount = Number(e.quote_amount);
        c.totalBuy += amount;
        const prev = c.buyers.get(e.user) ?? 0;
        const next = prev + amount;
        c.buyers.set(e.user, next);
        if (next > c.maxBuyer) c.maxBuyer = next;
      }
      const hist = c.history;
      if (hist.length > 0 && hist[hist.length - 1].slot === e.slot) {
        hist[hist.length - 1].price = c.price;
      } else {
        hist.push({ slot: e.slot, price: c.price });
      }
      while (hist.length > 2 && hist[1].slot <= slot - MOMENTUM_SLOTS - 5) hist.shift();
      touched.add(e.mint);
    } else if (e.event === 'CompleteEvent') {
      curveOf(e.mint).complete = true;
    }
  }

  for (const mint of [...positions.keys()]) {
    if (!holdings.has(mint) && !hasPending(mint, 'buy') && !hasPending(mint, 'sell')) {
      const pos = positions.get(mint);
      if (pos !== undefined && (pos.exiting || pos.spent > 0)) positions.delete(mint);
    }
  }

  for (const [mint, pos] of positions) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (pos.exiting || !holdings.has(mint)) continue;
    if (hasPending(mint, 'sell') || hasPending(mint, 'buy')) continue;
    const gain = gainOf(mint);
    if (gain === null) continue;
    const stale = slot - pos.firstSlot > STALE_SLOTS && gain < STALE_GAIN_MAX;
    if (gain >= TAKE_PROFIT || gain <= STOP_LOSS || stale) {
      pos.exiting = true;
      orders.push(sellOrder(mint, holdings.get(mint)!.tokens));
    }
  }

  for (const [mint, pos] of positions) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (pos.exiting || hasPending(mint, 'sell')) continue;
    const c = curves.get(mint);
    if (c === undefined || c.complete) continue;
    const gain = gainOf(mint);
    if (gain !== null) {
      while (gain >= pos.nextRung && pos.target < COIN_CAP_LAMPORTS) {
        pos.target = Math.min(COIN_CAP_LAMPORTS, pos.target + RAMP_ADD_LAMPORTS);
        pos.nextRung += RAMP_RUNG;
      }
    }
    const remaining = pos.target - pos.spent - pendingBuyLamports(mint);
    if (remaining < MIN_ORDER_LAMPORTS) continue;
    const cap = Math.floor(c.realQuote * ORDER_CAP_FRACTION);
    const affordable = freeCash() - txFee;
    const amount = Math.min(remaining, cap, affordable);
    if (amount < MIN_ORDER_LAMPORTS) continue;
    orders.push(buyOrder(mint, amount));
  }

  if (
    orders.length < maxOrdersPerBatch &&
    slot - lastEntrySlot >= COOLDOWN_SLOTS &&
    committedCount() < MAX_POSITIONS
  ) {
    let bestMint: string | null = null;
    let bestMomentum = -Infinity;
    for (const mint of curves.keys()) {
      if (everEntered.has(mint) || positions.has(mint)) continue;
      const c = curves.get(mint);
      if (c === undefined || !passesGate(c, slot)) continue;
      const mom = momentumOf(c, slot);
      if (mom > bestMomentum || (mom === bestMomentum && bestMint !== null && mint < bestMint)) {
        bestMomentum = mom;
        bestMint = mint;
      }
    }
    if (bestMint !== null) {
      const c = curves.get(bestMint)!;
      const cap = Math.floor(c.realQuote * ORDER_CAP_FRACTION);
      const affordable = freeCash() - txFee;
      const amount = Math.min(PROBE_LAMPORTS, cap, affordable);
      if (amount >= MIN_ORDER_LAMPORTS && affordable >= PROBE_LAMPORTS) {
        positions.set(bestMint, {
          target: PROBE_LAMPORTS,
          spent: 0,
          nextRung: RAMP_RUNG,
          firstSlot: slot,
          exiting: false,
        });
        everEntered.add(bestMint);
        lastEntrySlot = slot;
        orders.push(buyOrder(bestMint, amount));
      }
    }
  }

  if (slot % 500 === 0) {
    for (const [mint, c] of curves) {
      if (positions.has(mint) || holdings.has(mint)) continue;
      if (c.createdSlot === null || slot - c.createdSlot > AGE_MAX_SLOTS + 500) {
        curves.delete(mint);
      }
    }
  }

  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  const trimmed = line.trim();
  if (trimmed.length === 0) continue;
  const msg = JSON.parse(trimmed);
  if (msg.type === 'hello') {
    cash = Number(msg.capital.lamports);
    txFee = Number(msg.fees.base_fee_lamports) + Number(msg.fees.priority_fee_lamports);
    maxOrdersPerBatch = msg.caps.max_orders_per_batch;
  } else if (msg.type === 'batch') {
    const orders = handleBatch(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
