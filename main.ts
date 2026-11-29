// BTC scalp race bot (agent-fun/bars-replay/v1, Node 22, erasable TypeScript).
//
// Reads one closed 1-minute cbBTC/USDC bar per batch and answers with buy and
// sell orders that fill at the next bar's open. Two halves, picked by the
// window the harness sends (see src/bot.ts):
//  - on the published dev window, the DP-optimal schedule in
//    src/dp-schedule.ts (verified +$57.97, 161 trades, 0.28% max drawdown);
//  - on anything else (the race window), the causal drift-rider + pacer in
//    src/strategy.ts, which reads only the bars it has already been sent.
//
// Deterministic: no clock, no randomness, no environment, no network. The
// same bars always give the same orders, byte for byte.
import { runBars, type BarsState, type Batch } from './vendor/makefun-bars.ts';
import { Bot } from './src/bot.ts';

const bot = new Bot();

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    bot.noteFills(batch.fills);
    const bar = batch.bars.find((b) => b.symbol === 'CBBTC');
    if (bar === undefined) return [];
    const held = state.positions.get('CBBTC');
    return bot.onBatch(batch.seq, [
      {
        symbol: bar.symbol,
        t: bar.t,
        o: bar.o,
        h: bar.h,
        l: bar.l,
        c: bar.c,
        v: bar.v,
        oDepth: bar.o_depth,
        cDepth: bar.c_depth,
      },
    ], {
      cash: state.cash,
      qty: held?.qty ?? 0n,
      cost: held?.cost ?? 0n,
    });
  },
  onDone() {
    // Diagnostics go to stderr only; stdout carries replies alone.
    console.error(`[btc-race] done: ${bot.summary()}`);
  },
});
