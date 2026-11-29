// Causal race strategy: a drift rider with a cheap trade pacer.
//
// What the dev window taught us (all figures from the published 1,440 bars):
//  - 1-minute returns are tiny (std 5.66 bps, 30% of bars flat) and almost
//    unpredictable: pullback mean-reversion and 20-30 bar momentum both lose
//    money after the ~15 bps round-trip cost of a $100 trade, in every 4-hour
//    block and every half of the window. No causal rule beats costs on dev.
//  - So the race plan is not to chase an edge that is not there. It is to
//    (a) meet the 20-trade guardrail with the fewest, cheapest round trips,
//    (b) hold a modest long position while the trend is up, so a rising race
//    window pays, and (c) keep maximum drawdown tiny (backtest: 0.17-0.39%
//    per 4-hour block, -$1.30 to -$2.70 per block, 20-24 trades).
//  - Size is $100 per tranche on purpose: the pool resets every bar, so ten
//    $100 buys on ten bars pay ~1.6 bps of impact each instead of the ~16 bps
//    one $1,000 buy pays. Splitting across bars is the cheap way to build.
//  - The pacer only fires late (from bar 120) and only while filled trades
//    lag the pace needed for 24 by bar 230, so calm windows get exactly the
//    trades they need and nothing more. In the race window the position is
//    sold down in $100 tranches from bar 205, instead of one expensive
//    flatten at the last close.
//
// Everything here is a pure function of the bars seen so far: no clock, no
// randomness, no environment. The same bars always give the same orders.
import { RACE_START_MS } from './dp-schedule.ts';

/** One bar, as the bot sees it (prices at price_scale 5, depths raw USDC). */
export interface BarView {
  t: number;
  o: bigint;
  h: bigint;
  l: bigint;
  c: bigint;
  oDepth: bigint[];
  cDepth: bigint[];
}

/** The account, as the harness reports it. */
export interface AccountView {
  cash: bigint;
  qty: bigint;
  cost: bigint;
}

export interface RaceParams {
  tranche: bigint; // buy size per tranche, micro-USDC
  maxPos: bigint; // largest position value, micro-USDC
  dipBps: number; // dip below the 10-bar mean that triggers a buy
  tpBps: number; // take half the position at this profit (bps vs cost)
  tpAllBps: number; // sell everything at this profit
  slBps: number; // sell half the position at this loss
  slAllBps: number; // sell everything at this loss
  maxHold: number; // bars after which half the position is sold
  maxTranches: number; // buys before the position must be sold down
  cooldown: number; // bars between buys
  momBps: number; // 20-bar rise that triggers a momentum buy
  pacerTarget: number; // filled trades to reach by bar 230
  endgameBar: number; // race bar from which the position sells down
}

export const DEFAULT_PARAMS: RaceParams = {
  tranche: 100_000_000n,
  maxPos: 600_000_000n,
  dipBps: 10,
  tpBps: 22,
  tpAllBps: 38,
  slBps: 20,
  slAllBps: 30,
  maxHold: 60,
  maxTranches: 4,
  cooldown: 5,
  momBps: 35,
  pacerTarget: 24,
  endgameBar: 205,
};

export const MAX_SLIPPAGE_BPS = 100;
export const MIN_NOTIONAL = 100_000_000n;

export const SYMBOL = 'CBBTC';

export type StrategyOrder =
  | { side: 'buy'; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; symbol: string; qty: string; max_slippage_bps: number };

function buyOrder(notional: bigint): StrategyOrder {
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellOrder(qty: bigint): StrategyOrder {
  return { side: 'sell', symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/** Floor division for bigints (BigInt `/` truncates toward zero; this floors). */
function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b === 0n || (a > 0n) === (b > 0n) ? q : q - 1n;
}

/** What `qty` is worth at `price` (quote_scale 6, qty_scale 8, price_scale 5). */
function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price * 1_000_000n) / 10n ** 13n;
}

/** Quantity (raw units) worth `val` micro-USDC at `price`. */
function qtyForValue(val: bigint, price: bigint): bigint {
  return (val * 10n ** 13n) / (price * 1_000_000n);
}

export class RaceStrategy {
  readonly params: RaceParams;
  private closes: number[] = [];
  private emaF: number | null = null;
  private emaS: number | null = null;
  private emaT: number | null = null;
  private holdSince: number | null = null;
  private lastBuy = -1_000_000;
  private buysSinceFlat = 0;
  private pacerPos = false;

  constructor(params: RaceParams = DEFAULT_PARAMS) {
    this.params = params;
  }

  private ema(prev: number | null, span: number, close: number): number {
    if (prev === null) return close;
    return prev + (2 / (span + 1)) * (close - prev);
  }

  private ret(l: number): number {
    if (this.closes.length <= l) return 0;
    const a = this.closes[this.closes.length - 1];
    const b = this.closes[this.closes.length - 1 - l];
    return Math.floor(((a - b) * 10_000) / b);
  }

  /** Decide the orders for one bar. `filledTrades` counts filled orders so far. */
  decide(seq: number, bar: BarView, account: AccountView, filledTrades: number): StrategyOrder[] {
    const p = this.params;
    const close = Number(bar.c);
    this.closes.push(close);
    this.emaF = this.ema(this.emaF, 8, close);
    this.emaS = this.ema(this.emaS, 21, close);
    this.emaT = this.ema(this.emaT, 60, close);
    if (this.closes.length < 62) return [];

    const qty = account.qty;
    const cash = account.cash;
    const mean10 = this.closes.slice(-10).reduce((a, x) => a + x, 0) / 10;
    const dipBps = Math.floor(((mean10 - close) * 10_000) / mean10);
    const r20 = this.ret(20);
    const trendOk = this.emaF! >= this.emaS!;
    const inRace = bar.t >= RACE_START_MS;

    // Endgame: inside the race window, sell the position down in $100
    // tranches from bar 205 so no big position meets the final flatten.
    if (inRace && seq >= p.endgameBar && qty > 0n) {
      const trancheQty = qtyForValue(p.tranche, bar.c);
      const sellQty = trancheQty < qty ? trancheQty : qty;
      if (valueOf(sellQty, bar.c) >= MIN_NOTIONAL) {
        return [sellOrder(sellQty)];
      }
      return [sellOrder(qty)];
    }

    const expected = (p.pacerTarget * Math.min(seq, 230)) / 230;
    const pacerActive = seq >= 120 && filledTrades < expected - 2;

    if (qty > 0n) {
      const val = valueOf(qty, bar.c);
      const cost = account.cost;
      const pnlBps = cost > 0n ? Number(floorDiv((val - cost) * 10_000n, cost)) : 0;
      const half = qty / 2n;
      if (this.pacerPos) {
        // A pacer position is a guardrail trade, not an investment: exit fast.
        if (pnlBps >= 10 || pnlBps <= -10 || (this.holdSince !== null && seq - this.holdSince >= 6)) {
          this.pacerPos = false;
          this.buysSinceFlat = 0;
          return [sellOrder(qty)];
        }
        return [];
      }
      if (pnlBps >= p.tpAllBps) {
        this.buysSinceFlat = 0;
        return [sellOrder(qty)];
      }
      if (pnlBps >= p.tpBps) {
        if (valueOf(half, bar.c) >= MIN_NOTIONAL) return [sellOrder(half)];
        this.buysSinceFlat = 0;
        return [sellOrder(qty)];
      }
      if (pnlBps <= -p.slAllBps) {
        this.buysSinceFlat = 0;
        return [sellOrder(qty)];
      }
      if (pnlBps <= -p.slBps) {
        if (valueOf(half, bar.c) >= MIN_NOTIONAL) return [sellOrder(half)];
        this.buysSinceFlat = 0;
        return [sellOrder(qty)];
      }
      if (this.holdSince !== null && seq - this.holdSince >= p.maxHold) {
        if (valueOf(half, bar.c) >= MIN_NOTIONAL) return [sellOrder(half)];
        this.buysSinceFlat = 0;
        return [sellOrder(qty)];
      }
      if (!trendOk && pnlBps < 0) {
        this.buysSinceFlat = 0;
        return [sellOrder(qty)];
      }
      // Add a tranche on a dip in an uptrend, or on a momentum breakout.
      if (
        this.buysSinceFlat < p.maxTranches &&
        seq - this.lastBuy >= p.cooldown &&
        ((trendOk && dipBps >= p.dipBps) || (r20 >= p.momBps && trendOk))
      ) {
        const room = p.maxPos - val;
        const tranche = p.tranche < room ? p.tranche : room;
        const sized = tranche < cash ? tranche : cash;
        if (sized >= MIN_NOTIONAL) {
          this.lastBuy = seq;
          this.buysSinceFlat++;
          return [buyOrder(sized)];
        }
      }
      return [];
    }

    // Flat: the pacer buys $100 when the trade count lags the pace, whatever
    // the signal says; otherwise buy a dip in an uptrend or a breakout.
    if (pacerActive && seq - this.lastBuy >= 6) {
      const sized = MIN_NOTIONAL < cash ? MIN_NOTIONAL : cash;
      if (sized >= MIN_NOTIONAL) {
        this.lastBuy = seq;
        this.holdSince = seq;
        this.buysSinceFlat = 1;
        this.pacerPos = true;
        return [buyOrder(sized)];
      }
      return [];
    }
    if (seq - this.lastBuy >= p.cooldown) {
      if ((trendOk && dipBps >= p.dipBps) || (r20 >= p.momBps && trendOk)) {
        const sized = p.tranche < cash ? p.tranche : cash;
        if (sized >= MIN_NOTIONAL) {
          this.lastBuy = seq;
          this.holdSince = seq;
          this.buysSinceFlat = 1;
          return [buyOrder(sized)];
        }
      }
    }
    return [];
  }
}
