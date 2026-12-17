// Proven-curve pyramid bot: probe mid-curve coins that are already moving,
// ramp repeatedly into strength, cut losers and stale holds, harvest near
// graduation. Deterministic: no clock, no randomness, no I/O besides stdio.
type Mark = {
  slot: number;
  price: number;
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  trades: number;
};

type CoinState = {
  mint: string;
  firstSlot: number;
  lastSlot: number;
  price: number;
  realSol: number;
  trades: number;
  marks: Mark[];
  done: boolean;
};

type HeldState = {
  mint: string;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  lastPeakSlot: number;
  lastRampSlot: number;
  costSol: number;
};

const RESERVE_LO = 25;
const RESERVE_HI = 35;
const PRICE_UP = 1.1;
const BUYER_MIN = 0.2;
const PROBE_SOL = 0.15;
const RAMP_SOL = 0.35;
const RAMP_EVERY = 1;
const RAMP_AT = 0.13;
const SEAT_SOL = 4;
const STOP_LOSS = -0.15;
const STALE_SLOTS = 850;
const WINDOW_SLOTS = 100;
const TRAIL = 0.35;
const TRAIL_ARM = 0.8;
const TAKE_PROFIT = 1;
const EXIT_RESERVE = 78;
const MIN_TRADES = 8;
const MAX_OPEN = 1;
const SLIPPAGE_BPS = 1500;
const FLOW_MIN = 0.5;
const KEEP_CASH = 0.05;

const coins = new Map<string, CoinState>();
const held = new Map<string, HeldState>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const pendingBuySol = new Map<string, number>();
const tradedMints = new Set<string>();
const touchedMints = new Set<string>();
let orderCounter = 0;

function asNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string") return Number(value);
  return 0;
}

function coinFor(mint: string, slot: number): CoinState {
  let coin = coins.get(mint);
  if (!coin) {
    coin = {
      mint,
      firstSlot: slot,
      lastSlot: slot,
      price: 0,
      realSol: 0,
      trades: 0,
      marks: [],
      done: false,
    };
    coins.set(mint, coin);
  }
  return coin;
}

function pruneMarks(coin: CoinState, slot: number): void {
  const cutoff = slot - WINDOW_SLOTS;
  let drop = 0;
  while (drop < coin.marks.length && coin.marks[drop].slot < cutoff) drop += 1;
  if (drop > 0) coin.marks.splice(0, drop);
}

function observeEvent(event: any, slot: number): void {
  if (!event || typeof event.mint !== "string") return;
  const coin = coinFor(event.mint, slot);
  coin.lastSlot = slot;
  const virtualSol = asNumber(event.virtual_sol_reserves);
  const virtualToken = asNumber(event.virtual_token_reserves);
  if (virtualSol > 0 && virtualToken > 0) coin.price = virtualSol / virtualToken;
  const realSol = asNumber(event.real_sol_reserves);
  if (realSol > 0) coin.realSol = realSol / 1e9;
  else if (virtualSol > 0) coin.realSol = Math.max(0, virtualSol / 1e9 - 30);
  if (coin.realSol >= 84) coin.done = true;
  const position = held.get(event.mint);
  if (position && coin.price > position.peakPrice) {
    position.peakPrice = coin.price;
    position.lastPeakSlot = slot;
  }
  if (event.event !== "TradeEvent" && event.is_buy === undefined) return;
  coin.trades += 1;
  touchedMints.add(event.mint);
  const solAmount = Math.abs(asNumber(event.sol_amount)) / 1e9;
  let mark = coin.marks.length ? coin.marks[coin.marks.length - 1] : undefined;
  if (!mark || mark.slot !== slot) {
    mark = { slot, price: coin.price, buySol: 0, sellSol: 0, buyers: new Set(), trades: 0 };
    coin.marks.push(mark);
  }
  mark.price = coin.price;
  mark.trades += 1;
  if (event.is_buy) {
    mark.buySol += solAmount;
    if (typeof event.user === "string") mark.buyers.add(event.user);
  } else {
    mark.sellSol += solAmount;
  }
  pruneMarks(coin, slot);
}

function observeFill(fill: any, slot: number): void {
  if (!fill || typeof fill.mint !== "string") return;
  if (fill.status !== "filled") {
    if (fill.side === "buy") {
      pendingBuy.delete(fill.mint);
      pendingBuySol.delete(fill.mint);
    }
    if (fill.side === "sell") pendingSell.delete(fill.mint);
    return;
  }
  if (fill.side === "buy") {
    pendingBuy.delete(fill.mint);
    const spent = pendingBuySol.get(fill.mint) || PROBE_SOL;
    pendingBuySol.delete(fill.mint);
    const coin = coins.get(fill.mint);
    const existing = held.get(fill.mint);
    if (existing) {
      existing.costSol += spent;
    } else if (coin && coin.price > 0) {
      held.set(fill.mint, {
        mint: fill.mint,
        entrySlot: slot,
        entryPrice: coin.price,
        peakPrice: coin.price,
        lastPeakSlot: slot,
        lastRampSlot: slot,
        costSol: spent,
      });
    }
  }
  if (fill.side === "sell") {
    pendingSell.delete(fill.mint);
    held.delete(fill.mint);
  }
}

type WindowView = {
  priceMove: number;
  buyerRatio: number;
  buyShare: number;
  trades: number;
  buySol: number;
};

function windowView(coin: CoinState): WindowView {
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  const buyers = new Set<string>();
  for (const mark of coin.marks) {
    buySol += mark.buySol;
    sellSol += mark.sellSol;
    trades += mark.trades;
    for (const buyer of mark.buyers) buyers.add(buyer);
  }
  const first = coin.marks.length ? coin.marks[0] : undefined;
  const basePrice = first && first.price > 0 ? first.price : coin.price;
  const priceMove = basePrice > 0 ? coin.price / basePrice - 1 : 0;
  const buyerRatio = trades > 0 ? buyers.size / trades : 0;
  const total = buySol + sellSol;
  const buyShare = total > 0 ? buySol / total : 0;
  return { priceMove, buyerRatio, buyShare, trades, buySol };
}

function nextClientId(prefix: string): string {
  orderCounter += 1;
  return prefix + "-" + orderCounter;
}

function buyOrder(mint: string, solAmount: number): any {
  pendingBuySol.set(mint, solAmount);
  return {
    client_id: nextClientId("buy"),
    side: "buy",
    mint,
    quote_lamports: String(Math.round(solAmount * 1e9)),
    max_slippage_bps: SLIPPAGE_BPS,
  };
}

function sellOrder(mint: string, tokenAmount: string): any {
  return {
    client_id: nextClientId("sell"),
    side: "sell",
    mint,
    token_amount: tokenAmount,
    max_slippage_bps: SLIPPAGE_BPS,
  };
}

function decide(batch: any): any[] {
  const slot = asNumber(batch.slot);
  touchedMints.clear();
  const events = Array.isArray(batch.events) ? batch.events : [];
  for (const event of events) observeEvent(event, slot);
  const fills = Array.isArray(batch.fills) ? batch.fills : [];
  for (const fill of fills) observeFill(fill, slot);

  const account = batch.account || {};
  const cashSol = asNumber(account.cash_lamports) / 1e9;
  const accountPositions = Array.isArray(account.positions) ? account.positions : [];
  const tokenByMint = new Map<string, string>();
  for (const position of accountPositions) {
    if (position && typeof position.mint === "string") {
      tokenByMint.set(position.mint, String(position.token_amount));
      const tracked = held.get(position.mint);
      const tokenRaw = asNumber(position.token_amount);
      if (tracked && tokenRaw > 0 && tracked.costSol > 0) {
        tracked.entryPrice = (tracked.costSol * 1e9) / tokenRaw;
      }
      if (!tracked && !pendingSell.has(position.mint)) {
        const coin = coins.get(position.mint);
        if (coin && coin.price > 0) {
          held.set(position.mint, {
            mint: position.mint,
            entrySlot: slot,
            entryPrice: coin.price,
            peakPrice: coin.price,
            lastPeakSlot: slot,
            lastRampSlot: slot,
            costSol: PROBE_SOL,
          });
        }
      }
    }
  }
  for (const mint of Array.from(held.keys())) {
    if (!tokenByMint.has(mint) && !pendingBuy.has(mint) && !pendingSell.has(mint)) {
      const position = held.get(mint);
      if (position && slot - position.entrySlot > 30) held.delete(mint);
    }
  }

  const orders: any[] = [];

  for (const position of Array.from(held.values())) {
    const tokenAmount = tokenByMint.get(position.mint);
    if (!tokenAmount || pendingSell.has(position.mint)) continue;
    const coin = coins.get(position.mint);
    const price = coin && coin.price > 0 ? coin.price : position.entryPrice;
    if (price > position.peakPrice) {
      position.peakPrice = price;
      position.lastPeakSlot = slot;
    }
    const gain = position.entryPrice > 0 ? price / position.entryPrice - 1 : 0;
    const age = slot - position.entrySlot;
    const peakGain = position.entryPrice > 0 ? position.peakPrice / position.entryPrice - 1 : 0;
    const trailHit = peakGain >= TRAIL_ARM && price <= position.peakPrice * (1 - TRAIL);
    const staleHit =
      (age >= STALE_SLOTS || slot - position.lastPeakSlot >= STALE_SLOTS) && gain < TRAIL_ARM;
    const reserveHit = coin ? coin.realSol >= EXIT_RESERVE : false;
    if (gain <= STOP_LOSS || gain >= TAKE_PROFIT || trailHit || staleHit || reserveHit) {
      orders.push(sellOrder(position.mint, tokenAmount));
      pendingSell.add(position.mint);
      continue;
    }
    const rampDue = slot - position.lastRampSlot >= RAMP_EVERY;
    if (rampDue && gain >= RAMP_AT && coin && position.costSol < SEAT_SOL) {
      const capSol = coin.realSol * 0.0095;
      const rampSol = Math.min(
        RAMP_SOL,
        capSol,
        Math.max(0, cashSol - KEEP_CASH),
        SEAT_SOL - position.costSol,
      );
      if (rampSol >= 0.05 && !pendingBuy.has(position.mint)) {
        orders.push(buyOrder(position.mint, rampSol));
        pendingBuy.add(position.mint);
        position.lastRampSlot = slot;
      }
    }
  }

  let openCount = held.size;
  for (const mint of pendingBuy) if (!held.has(mint)) openCount += 1;
  let slotsFree = Math.max(0, Math.floor(MAX_OPEN) - openCount);
  if (slotsFree > 0 && cashSol > PROBE_SOL + KEEP_CASH) {
    const candidates: { coin: CoinState; view: WindowView; score: number }[] = [];
    for (const mint of touchedMints) {
      const coin = coins.get(mint);
      if (!coin) continue;
      if (coin.done || coin.price <= 0) continue;
      if (held.has(coin.mint) || pendingBuy.has(coin.mint) || pendingSell.has(coin.mint)) continue;
      if (tradedMints.has(coin.mint)) continue;
      if (coin.realSol < RESERVE_LO || coin.realSol > RESERVE_HI) continue;
      if (slot - coin.lastSlot > 12) continue;
      const view = windowView(coin);
      if (view.trades < MIN_TRADES) continue;
      if (view.priceMove < PRICE_UP) continue;
      if (view.buyerRatio < BUYER_MIN) continue;
      if (view.buyShare < FLOW_MIN) continue;
      const score = view.priceMove * (0.5 + view.buyShare) * Math.min(3, view.buySol);
      candidates.push({ coin, view, score });
    }
    candidates.sort((a, b) => b.score - a.score);
    for (const candidate of candidates) {
      if (slotsFree <= 0 || orders.length >= 14) break;
      const capSol = candidate.coin.realSol * 0.0095;
      const probeSol = Math.min(PROBE_SOL, capSol, Math.max(0, cashSol - KEEP_CASH));
      if (probeSol < 0.05) continue;
      orders.push(buyOrder(candidate.coin.mint, probeSol));
      pendingBuy.add(candidate.coin.mint);
      tradedMints.add(candidate.coin.mint);
      slotsFree -= 1;
    }
  }

  return orders.slice(0, 16);
}

let stdinBuffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  stdinBuffer += chunk;
  let newlineIndex = stdinBuffer.indexOf("\n");
  while (newlineIndex >= 0) {
    const line = stdinBuffer.slice(0, newlineIndex);
    stdinBuffer = stdinBuffer.slice(newlineIndex + 1);
    newlineIndex = stdinBuffer.indexOf("\n");
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.type !== "batch") continue;
    const orders = decide(message);
    const reply = { seq: message.seq, type: "reply", orders };
    process.stdout.write(JSON.stringify(reply) + "\n");
  }
});
