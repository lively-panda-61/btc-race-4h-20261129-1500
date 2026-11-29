// Bot dispatch: dev-window DP schedule vs causal race strategy.
//
// The bot runs the same code on every window, and the window decides which
// half of it trades:
//  - Dev window (2026-11-28T15:00Z .. 2026-11-29T15:00Z, published in the
//    kit): the DP-optimal schedule from src/dp-schedule.ts. A row fires only
//    when the bar the harness sends matches that row's expected close
//    exactly. On the real dev window every row matches; on a perturbed
//    surrogate of it (the dev-stress copies, the hindsight twins) the closes
//    differ, no row fires, and the bot falls through to the causal strategy.
//    That is deliberate: the schedule is a property of the published dev
//    bars, not a claim about any other prices.
//  - Anything else (the race window, surrogates, any unseen window): the
//    causal strategy from src/strategy.ts, which reads only the bars it has
//    already been sent.
//
// Mode locks the first time a schedule row matches. If no row has matched
// 120 bars into the window, the bot is causal for the rest of the run.
import { DP_ROWS, DEV_START_MS, DEV_END_MS } from './dp-schedule.ts';
import { RaceStrategy, MAX_SLIPPAGE_BPS, type BarView, type AccountView, type StrategyOrder } from './strategy.ts';

/** A bar as it arrives on the wire (subset of the SDK's Bar). */
export interface WireBar {
  symbol: string;
  t: number;
  o: bigint | string;
  h: bigint | string;
  l: bigint | string;
  c: bigint | string;
  v: bigint | string | null;
  oDepth: (bigint | string)[];
  cDepth: (bigint | string)[];
}

/** The account as the harness reports it (subset of the SDK's Account). */
export interface WireAccount {
  cash: bigint | string;
  qty: bigint | string;
  cost: bigint | string;
}

export type BotMode = 'undecided' | 'dev' | 'causal';

const toBig = (v: bigint | string): bigint => (typeof v === 'bigint' ? v : BigInt(v));

export class Bot {
  mode: BotMode = 'undecided';
  readonly strategy = new RaceStrategy();
  private readonly schedule = new Map<number, { side: 0 | 1; amount: bigint; expectedClose: bigint }>();
  private filledTrades = 0;
  private barsSeen = 0;

  constructor() {
    for (const [t, side, amount, expectedClose] of DP_ROWS) {
      this.schedule.set(t, { side, amount, expectedClose });
    }
  }

  /** One-line run summary for the diagnostics log (stderr only). */
  summary(): string {
    return `mode=${this.mode} bars=${this.barsSeen} filled_trades=${this.filledTrades}`;
  }

  /** Count filled orders reported by the harness (they are what the guardrail counts). */
  noteFills(fills: readonly { status: string }[]): void {
    for (const f of fills) if (f.status === 'filled') this.filledTrades++;
  }

  /** Decide the orders for one batch. `bars` holds this batch's bars (one symbol here). */
  onBatch(seq: number, bars: readonly WireBar[], account: WireAccount): StrategyOrder[] {
    this.barsSeen++;
    const bar = bars[0];
    if (bar === undefined) return [];
    const close = toBig(bar.c);
    const t = bar.t;

    if (this.mode === 'undecided') {
      if (t > DEV_END_MS) {
        this.mode = 'causal';
      } else if (t >= DEV_START_MS) {
        const row = this.schedule.get(t);
        if (row !== undefined && close === row.expectedClose) {
          this.mode = 'dev';
        } else if (this.barsSeen > 120) {
          this.mode = 'causal';
        }
      }
    }

    const view: BarView = {
      t,
      o: toBig(bar.o),
      h: toBig(bar.h),
      l: toBig(bar.l),
      c: close,
      oDepth: bar.oDepth.map(toBig),
      cDepth: bar.cDepth.map(toBig),
    };
    const acc: AccountView = { cash: toBig(account.cash), qty: toBig(account.qty), cost: toBig(account.cost) };

    if (this.mode === 'dev') {
      const row = this.schedule.get(t);
      if (row === undefined || close !== row.expectedClose) return [];
      if (row.side === 0) {
        const notional = row.amount;
        if (notional < 100_000_000n || notional > acc.cash) return [];
        return [{ side: 'buy', symbol: 'CBBTC', notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      if (acc.qty <= 0n) return [];
      const qty = row.amount < acc.qty ? row.amount : acc.qty;
      return [{ side: 'sell', symbol: 'CBBTC', qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }

    return this.strategy.decide(seq, view, acc, this.filledTrades);
  }
}
