// Pump.fun 6H paper sprint bot (agent-fun/replay/v2).
//
// Idea: most pump.fun coins bleed fees if traded often, so this bot trades
// rarely and only into confirmed, sustained buy inflow. A coin must show,
// inside a several-minute slot window, many distinct buyers, buy SOL
// dominating sell SOL, and a rising curve price, while its real SOL reserve
// is deep enough that a meaningful order fits under the 1%-of-reserve cap.
// Positions exit on a trailing stop once in profit, a hard stop when the
// inflow thesis breaks, or a time stop when nothing happens. The bot stops
// opening late in the window, flattens everything before the end, and --
// if the 20-coin guardrail is not already met by real trades -- fills the
// gap with tiny quick flips on the most active coins it has not touched.
//
// Everything is deterministic: candidates are sorted by score then mint,
// no randomness, no clock, no network, no files.

type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

interface FlowMark {
  slot: number;
  buySol: number;
  sellSol: number;
  price: number;
  buyers: Set<string>;
  trades: number;
}

interface Coin {
  mint: string;
  firstSlot: number;
  lastSlot: number;
  price: number;
  realSol: number;
  trades: number;
  window: FlowMark[];
  completed: boolean;
  cooldownUntil: number;
  lastBuySlot: number;
}

interface Position {
  mint: string;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  filler: boolean;
}

const LAMPORTS = 1_000_000_000;
const WINDOW_SLOTS = 480; // ~3.2 minutes of flow
const MAX_POSITIONS = 5;
const MAX_ORDERS_PER_BATCH = 16;
const STOP_NEW_AFTER = 47_000; // elapsed slots (~5.2h of a 6h window)
const FLATTEN_AFTER = 52_500; // elapsed slots (~5.8h)
const FILLER_START = 6_000; // start guardrail fillers if behind
const TARGET_DISTINCT = 26;
const MIN_BUY_SOL = 0.012; // above the 0.01 SOL round-trip guardrail
const FILLER_SOL = 0.02;

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const tradedMints = new Set<string>();
let firstSlot = -1;
let orderCounter = 0;
let cashLamports = 10 * LAMPORTS;

function num(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      firstSlot: slot,
      lastSlot: slot,
      price: 0,
      realSol: 0,
      trades: 0,
      window: [],
      completed: false,
      cooldownUntil: 0,
      lastBuySlot: -1_000_000,
    };
    coins.set(mint, c);
  }
  return c;
}

function pruneWindow(c: Coin, slot: number): void {
  const cutoff = slot - WINDOW_SLOTS;
  let drop = 0;
  while (drop < c.window.length && c.window[drop].slot < cutoff) drop++;
  if (drop > 0) c.window.splice(0, drop);
}

function windowStats(c: Coin): { buy: number; sell: number; buyers: number; trades: number; priceMove: number } {
  let buy = 0;
  let sell = 0;
  let trades = 0;
  const buyers = new Set<string>();
  for (const w of c.window) {
    buy += w.buySol;
    sell += w.sellSol;
    trades += w.trades;
    for (const b of w.buyers) buyers.add(b);
  }
  const first = c.window.length > 0 ? c.window[0].price : c.price;
  const priceMove = first > 0 ? c.price / first - 1 : 0;
  return { buy, sell, buyers: buyers.size, trades, priceMove };
}

function handleEvent(e: any, slot: number): void {
  if (!e || typeof e.mint !== "string") return;
  const c = getCoin(e.mint, slot);
  c.lastSlot = slot;
  if (e.event === "CompleteEvent") {
    c.completed = true;
    return;
  }
  if (e.event === "CreateEvent") {
    const vs = num(e.virtual_sol_reserves);
    const vt = num(e.virtual_token_reserves);
    if (vt > 0) c.price = vs / vt;
    return;
  }
  if (e.event !== "TradeEvent") return;
  const vs = num(e.virtual_sol_reserves);
  const vt = num(e.virtual_token_reserves);
  if (vt > 0 && vs > 0) c.price = vs / vt;
  c.realSol = num(e.real_sol_reserves) / LAMPORTS;
  c.trades++;
  const sol = num(e.sol_amount) / LAMPORTS;
  const isBuy = e.is_buy === true;
  const last = c.window[c.window.length - 1];
  if (last && last.slot === slot) {
    if (isBuy) {
      last.buySol += sol;
      if (typeof e.user === "string") last.buyers.add(e.user);
    } else {
      last.sellSol += sol;
    }
    last.price = c.price;
    last.trades++;
  } else {
    const buyers = new Set<string>();
    if (isBuy && typeof e.user === "string") buyers.add(e.user);
    c.window.push({
      slot,
      buySol: isBuy ? sol : 0,
      sellSol: isBuy ? 0 : sol,
      price: c.price,
      buyers,
      trades: 1,
    });
  }
  pruneWindow(c, slot);
}

function handleFill(f: any, slot: number): void {
  if (!f || typeof f.mint !== "string") return;
  if (f.side === "buy") pendingBuy.delete(f.mint);
  if (f.side === "sell") pendingSell.delete(f.mint);
  if (f.status !== "filled") return;
  tradedMints.add(f.mint);
  const c = coins.get(f.mint);
  if (f.side === "buy" && c && !positions.has(f.mint)) {
    positions.set(f.mint, {
      mint: f.mint,
      entrySlot: slot,
      entryPrice: c.price,
      peakPrice: c.price,
      filler: false,
    });
  }
  if (f.side === "sell") {
    positions.delete(f.mint);
    if (c) c.cooldownUntil = slot + 1_200;
  }
}

function scoreCandidate(c: Coin, slot: number): number {
  if (c.completed || c.price <= 0) return -1;
  if (positions.has(c.mint) || pendingBuy.has(c.mint)) return -1;
  if (slot < c.cooldownUntil) return -1;
  if (slot - c.lastBuySlot < 500) return -1;
  if (c.realSol < 12 || c.realSol > 86) return -1;
  if (c.trades < 40) return -1;
  const s = windowStats(c);
  if (s.trades < 8) return -1;
  if (s.buyers < 10) return -1;
  if (s.buy < 4.0) return -1;
  const share = s.buy / Math.max(0.0001, s.buy + s.sell);
  if (share < 0.82) return -1;
  if (s.priceMove < 0.03 || s.priceMove > 0.35) return -1;
  // Prefer strong inflow per unit of reserve, many buyers, moderate move.
  const inflowRatio = s.buy / Math.max(1, c.realSol);
  return inflowRatio * 3 + share + Math.min(0.4, s.buyers / 60) + Math.min(0.3, s.priceMove);
}

function buyOrder(c: Coin, solAmount: number, slot: number): Order | null {
  const capSol = c.realSol * 0.0095; // stay under 1% of real reserve
  const amount = Math.min(solAmount, capSol, (cashLamports / LAMPORTS) * 0.25);
  if (amount < MIN_BUY_SOL) return null;
  c.lastBuySlot = slot;
  pendingBuy.add(c.mint);
  orderCounter++;
  return {
    side: "buy",
    client_id: `b${orderCounter}`,
    mint: c.mint,
    quote_lamports: String(Math.floor(amount * LAMPORTS)),
    max_slippage_bps: 600,
  };
}

function sellOrder(mint: string, tokenAmount: string): Order {
  pendingSell.add(mint);
  orderCounter++;
  return {
    side: "sell",
    client_id: `s${orderCounter}`,
    mint,
    token_amount: tokenAmount,
    max_slippage_bps: 900,
  };
}

function decide(batch: any): Order[] {
  const slot = num(batch.slot);
  if (firstSlot < 0) firstSlot = slot;
  const elapsed = slot - firstSlot;
  const orders: Order[] = [];

  for (const e of batch.events ?? []) handleEvent(e, slot);
  for (const f of batch.fills ?? []) handleFill(f, slot);

  const account = batch.account ?? {};
  cashLamports = num(account.cash_lamports) || cashLamports;
  const held = new Map<string, string>();
  for (const p of account.positions ?? []) {
    if (p && typeof p.mint === "string" && num(p.token_amount) > 0) {
      held.set(p.mint, String(p.token_amount));
      tradedMints.add(p.mint);
      if (!positions.has(p.mint)) {
        const c = coins.get(p.mint);
        positions.set(p.mint, {
          mint: p.mint,
          entrySlot: slot,
          entryPrice: c ? c.price : 0,
          peakPrice: c ? c.price : 0,
          filler: false,
        });
      }
    }
  }
  // Drop tracked positions the account no longer holds (and none pending).
  for (const mint of [...positions.keys()]) {
    if (!held.has(mint) && !pendingBuy.has(mint)) positions.delete(mint);
  }

  // ---- exits first -------------------------------------------------------
  for (const [mint, pos] of [...positions.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const tokenAmount = held.get(mint);
    if (!tokenAmount || pendingSell.has(mint)) continue;
    const c = coins.get(mint);
    const price = c ? c.price : 0;
    if (price > pos.peakPrice) pos.peakPrice = price;
    const age = slot - pos.entrySlot;
    let exit = false;
    if (elapsed >= FLATTEN_AFTER) exit = true;
    else if (c?.completed) exit = true;
    else if (pos.filler && age >= 40) exit = true;
    else if (pos.entryPrice > 0 && price > 0) {
      const gain = price / pos.entryPrice - 1;
      const fromPeak = pos.peakPrice > 0 ? price / pos.peakPrice - 1 : 0;
      if (gain <= -0.07) exit = true; // inflow thesis broke
      else if (gain >= 0.4) exit = true; // take the win
      else if (gain >= 0.06 && fromPeak <= -0.04) exit = true; // trailing
      else if (age >= 400 && gain < 0.02) exit = true; // time stop
      else if (age >= 2_200) exit = true; // never marry a coin
      else if (age >= 120 && c) {
        const s = windowStats(c);
        const share = s.buy / Math.max(0.0001, s.buy + s.sell);
        if (s.sell > 1.2 && share < 0.35 && gain < 0.05) exit = true;
      }
    } else if (age >= 750) {
      exit = true;
    }
    if (exit && orders.length < MAX_ORDERS_PER_BATCH) orders.push(sellOrder(mint, tokenAmount));
  }

  const openCount = held.size + pendingBuy.size;
  if (elapsed >= STOP_NEW_AFTER || openCount >= MAX_POSITIONS) return orders;

  // ---- guardrail fillers -------------------------------------------------
  const distinctSoFar = new Set([...tradedMints, ...held.keys()]).size;
  const needFiller = elapsed >= FILLER_START && distinctSoFar < TARGET_DISTINCT;
  if (needFiller) {
    const active = [...coins.values()]
      .filter(
        (c) =>
          !c.completed &&
          !tradedMints.has(c.mint) &&
          !held.has(c.mint) &&
          !pendingBuy.has(c.mint) &&
          c.realSol >= 3 &&
          c.realSol <= 86 &&
          slot - c.lastSlot <= 120,
      )
      .sort((a, b) => b.trades - a.trades || (a.mint < b.mint ? -1 : 1));
    for (const c of active) {
      if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      if (held.size + pendingBuy.size >= MAX_POSITIONS) break;
      const o = buyOrder(c, FILLER_SOL, slot);
      if (o) {
        orders.push(o);
        positions.set(c.mint, {
          mint: c.mint,
          entrySlot: slot,
          entryPrice: c.price,
          peakPrice: c.price,
          filler: true,
        });
      }
    }
    if (orders.length > 0) return orders;
  }

  // ---- momentum entries --------------------------------------------------
  const scored: { c: Coin; score: number }[] = [];
  for (const c of coins.values()) {
    if (slot - c.lastSlot > 30) continue;
    const score = scoreCandidate(c, slot);
    if (score > 0) scored.push({ c, score });
  }
  scored.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
  for (const { c, score } of scored) {
    if (orders.length >= MAX_ORDERS_PER_BATCH) break;
    if (held.size + pendingBuy.size >= MAX_POSITIONS) break;
    const size = score > 1.45 ? 0.5 : score > 1.25 ? 0.38 : 0.26;
    const o = buyOrder(c, size, slot);
    if (o) orders.push(o);
  }
  return orders;
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf("\n");
    if (!line) continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === "batch") {
      let orders: Order[] = [];
      try {
        orders = decide(msg);
      } catch {
        orders = [];
      }
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    }
  }
});
