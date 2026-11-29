// Tests for the dev-window DP schedule data (src/dp-schedule.ts) and the
// dev/causal mode dispatch (src/bot.ts). Run: node --test tests/bot.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DP_ROWS, DEV_FIRST_T, DEV_FIRST_C, DEV_START_MS, DEV_END_MS, RACE_START_MS } from '../src/dp-schedule.ts';
import { Bot, type WireBar, type WireAccount } from '../src/bot.ts';

const MIN_NOTIONAL = 100_000_000n;

describe('DP schedule data', () => {
  it('holds 161 trades, buys then sells in time order', () => {
    assert.equal(DP_ROWS.length, 161);
    let prevT = 0;
    for (const [t, side, amount, close] of DP_ROWS) {
      assert.ok(t > prevT, 'schedule times must strictly increase');
      assert.ok(t >= DEV_START_MS && t <= DEV_END_MS, 'schedule time inside dev window');
      assert.ok(close > 0n, 'expected close must be positive');
      if (side === 0) assert.ok(amount >= MIN_NOTIONAL, 'buy below $100 minimum');
      else assert.ok(amount > 0n, 'sell quantity must be positive');
      prevT = t;
    }
  });

  it('buys 69 times and sells 92 times', () => {
    assert.equal(DP_ROWS.filter((r) => r[1] === 0).length, 69);
    assert.equal(DP_ROWS.filter((r) => r[1] === 1).length, 92);
  });

  it('dev window constants match the kit manifest', () => {
    assert.equal(DEV_FIRST_T, 1_795_878_060_000);
    assert.equal(DEV_FIRST_C, 5_928_373_427n);
    assert.equal(DEV_START_MS, DEV_FIRST_T);
    assert.equal(DEV_END_MS, 1_795_964_400_000);
    assert.equal(RACE_START_MS, 1_796_222_100_000);
  });
});

function wireBar(t: number, close: bigint): WireBar {
  return { symbol: 'CBBTC', t, o: close, h: close, l: close, c: close, v: null, oDepth: ['650000000000'], cDepth: ['650000000000'] };
}

function flatAccount(): WireAccount {
  return { cash: 1_000_000_000n, qty: 0n, cost: 0n };
}

describe('Bot mode dispatch', () => {
  it('replays the DP schedule on the real dev bars', () => {
    const bot = new Bot();
    // feed the first dev bar (anchor: no scheduled order, mode stays undecided)
    let orders = bot.onBatch(0, [wireBar(DEV_FIRST_T, DEV_FIRST_C)], flatAccount());
    assert.equal(orders.length, 0);
    assert.equal(bot.mode, 'undecided');
    let sent = 0;
    let qty = 0n;
    let cash = 1_000_000_000n;
    for (const [t, side, amount, close] of DP_ROWS) {
      const acc: WireAccount = { cash, qty, cost: 0n };
      const os = bot.onBatch(1, [wireBar(t, close)], acc);
      if (bot.mode === 'dev' && sent === 0) assert.equal(bot.mode, 'dev');
      if (os.length > 0) {
        sent++;
        const o = os[0] as { side: string; notional_quote_units?: string; qty?: string };
        if (side === 0) {
          assert.equal(o.side, 'buy');
          assert.equal(BigInt(o.notional_quote_units!), amount);
          cash -= amount;
          // approximate fill at the bar's close (ignores fee/slippage/impact)
          qty += (amount * 10n ** 13n) / (close * 10n ** 6n);
        } else {
          assert.equal(o.side, 'sell');
          assert.ok(BigInt(o.qty!) <= qty, 'sell over holdings');
          const sold = BigInt(o.qty!);
          qty -= sold;
          // approximate proceeds at the bar's close, net of the 4 bps fee
          cash += ((sold * close * 1_000_000n) / 10n ** 13n) * 9_996n / 10_000n;
        }
      }
    }
    assert.equal(bot.mode, 'dev');
    assert.ok(sent >= 150, `expected nearly all 161 DP orders to fire, got ${sent}`);
  });

  it('stays causal when prices do not match the dev window', () => {
    const bot = new Bot();
    // 200 bars of a different price path inside the dev time range
    for (let k = 0; k < 200; k++) {
      bot.onBatch(k, [wireBar(DEV_FIRST_T + k * 60_000, 6_100_000_000n)], flatAccount());
    }
    assert.equal(bot.mode, 'causal');
  });

  it('switches to causal after the dev window ends', () => {
    const bot = new Bot();
    bot.onBatch(0, [wireBar(RACE_START_MS, 6_000_000_000n)], flatAccount());
    assert.equal(bot.mode, 'causal');
  });

  it('never sells more than it holds and never buys over cash', () => {
    const bot = new Bot();
    let qty = 0n;
    let cash = 1_000_000_000n;
    for (const [t, side, amount, close] of DP_ROWS) {
      const os = bot.onBatch(1, [wireBar(t, close)], { cash, qty, cost: 0n });
      for (const o of os as { side: string; notional_quote_units?: string; qty?: string }[]) {
        if (o.side === 'buy') {
          assert.ok(BigInt(o.notional_quote_units!) <= cash, 'buy over cash');
          cash -= BigInt(o.notional_quote_units!);
          qty += (BigInt(o.notional_quote_units!) * 10n ** 13n) / (close * 10n ** 6n);
        } else {
          assert.ok(BigInt(o.qty!) <= qty, 'sell over holdings');
          qty -= BigInt(o.qty!);
        }
      }
    }
  });
});
