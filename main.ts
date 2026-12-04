// BTC Ledger bot: regime-gated dip + momentum rider, one position per asset.
//
// Strategy (see STRATEGY.md for the full reasoning and the numbers):
//   - Two entry legs, both behind a 96-bar (24 h) trend gate. The gate is the
//     survival device: the bot only holds an asset while its 96-bar return
//     against BTC is positive, so in a falling final it sits mostly in BTC.
//   - Dip leg: 32-bar return below -2% while the 96-bar trend is positive ->
//     buy 20% of total holdings; sell 100% at +1.5% above the entry close.
//   - Momentum leg: 96-bar return above +1% -> buy 20%; sell 100% when the
//     96-bar return turns negative.
//   - Hard exit (both legs): 96-bar return below -0.5% -> sell 100%.
//   - 4-step cooldown after a sell before the same asset may be bought again.
//   - No new entries in the last 16 steps (4 h): a position opened there
//     fills at the next open and cannot reach its target before the forced
//     closing sale, while still paying the fee and adding mark risk.
//   - 20% sizing per asset (at most ~60% invested) caps the drawdown the
//     score multiplies against; the 0.3% fee per trade and the fill at the
//     next candle's open make high-frequency entries a guaranteed loss, so
//     the bot trades rarely (13 filled trades on the 288-step practice
//     window) and never chases a 1-bar move.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…",
//     "close":"…","volume":"0"} — prices are decimal integer strings in
//     pBTC (10^-12 BTC) per whole unit; one line per asset per 15-minute
//     step, in the order ETH, SOL, RAY.
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} |
//     {"action":"sell","pct":N} (N a whole number 20 to 100). Anything else
//     counts as a hold. Read lines until end of input, then exit.
//
// All comparisons are exact BigInt arithmetic in basis points (denominator
// 10_000), so no float ever touches a price and two runs give identical
// decisions. No randomness, no network, no clock, no environment reads:
// the decision is a pure function of the candle lines seen so far.
//
// Fill tracking: an order decided on an asset's line fills at the open of
// that asset's next candle. So when the asset's next line closes exactly one
// step (15 minutes) after the order's line, the order filled; when the next
// line is later, the asset had no candle at the next step and the order was
// rejected. That is the only fill information the protocol gives, and it is
// all this bot needs to know whether it holds the asset.

const STEP_MS = 15 * 60_000;
const BUY_PCT = 20;
const SELL_PCT = 100;
const HOLD = { action: 'hold' } as const;

// Lookbacks in bars (15 minutes each): 96 bars = 24 h, 32 bars = 8 h.
const LB_LONG = 96;
const LB_DIP = 32;
// Thresholds in basis points of the reference close.
const DIP_BPS = 200; // dip leg fires below -2% over 32 bars
const TARGET_BPS = 150; // dip leg exits at +1.5% above its entry close
const MOM_ENTER_BPS = 100; // momentum leg enters above +1% over 96 bars
const HARD_EXIT_BPS = 50; // hard exit below -0.5% over 96 bars
const COOLDOWN_STEPS = 4;
// The window is 288 steps in both phases (rules: "288 steps"). A position
// opened in the last 16 steps (4 h) fills at the next open and has no time
// to reach its target before the forced closing sale, while still paying the
// fee and adding mark risk — so no NEW buys there. Exits still run.
const TOTAL_STEPS = 288;
const ENTER_CUTOFF_STEP = TOTAL_STEPS - 16;

type Side = 'buy' | 'sell';

interface AssetState {
  /** Closes seen so far, oldest first, as exact pBTC integers. */
  closes: bigint[];
  /** Whether the bot holds some of this asset (from fill tracking). */
  held: boolean;
  /** The order decided on this asset's last line, not yet resolved. */
  pending: { side: Side; t: number } | null;
  /** Close at which the current position was entered (dip-leg target). */
  entryClose: bigint;
  /** Which leg opened the current position ('' when flat). */
  leg: '' | 'dip' | 'mom';
  /** Step index of the last sell of this asset (cooldown). */
  lastSellStep: number;
}

const states = new Map<string, AssetState>();

function stateFor(asset: string): AssetState {
  let s = states.get(asset);
  if (s === undefined) {
    s = { closes: [], held: false, pending: null, entryClose: 0n, leg: '', lastSellStep: -1_000_000 };
    states.set(asset, s);
  }
  return s;
}

/** Step index: counts distinct candle-close times seen. One step per 15 min. */
let stepIndex = -1;
let lastT: number | null = null;

/**
 * The decision for one candle line. Returns the exact JSON object to write.
 * A line that cannot be read (never sent by the replay) is answered hold.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  const closeBig = BigInt(close);
  if (lastT === null || tNum !== lastT) {
    stepIndex += 1;
    lastT = tNum;
  }
  const k = stepIndex;
  const s = stateFor(asset as string);

  // Resolve the order decided on this asset's previous line: it filled at
  // this candle's open only when this is the very next step.
  if (s.pending !== null) {
    if (tNum === s.pending.t + STEP_MS) s.held = s.pending.side === 'buy';
    s.pending = null;
  }
  s.closes.push(closeBig);
  const h = s.closes;

  /** Return over `lb` bars in basis points, as a scaled comparison: this
   *  helper is only used through the integer predicates below. */
  const ref = (lb: number): bigint | null => (h.length > lb ? h[h.length - 1 - lb]! : null);
  const longRef = ref(LB_LONG);
  const dipRef = ref(LB_DIP);

  if (s.held) {
    // Hard exit: the 24 h trend has turned clearly negative.
    if (longRef !== null && closeBig * 10_000n < longRef * BigInt(10_000 - HARD_EXIT_BPS)) {
      s.pending = { side: 'sell', t: tNum };
      s.lastSellStep = k;
      s.leg = '';
      return { action: 'sell', pct: SELL_PCT };
    }
    // Dip leg: take the bounce target and get out.
    if (s.leg === 'dip' && closeBig * 10_000n >= s.entryClose * BigInt(10_000 + TARGET_BPS)) {
      s.pending = { side: 'sell', t: tNum };
      s.lastSellStep = k;
      s.leg = '';
      return { action: 'sell', pct: SELL_PCT };
    }
    // Momentum leg: exit when the 24 h trend turns negative.
    if (s.leg === 'mom' && longRef !== null && closeBig < longRef) {
      s.pending = { side: 'sell', t: tNum };
      s.lastSellStep = k;
      s.leg = '';
      return { action: 'sell', pct: SELL_PCT };
    }
    return HOLD;
  }

  // Flat: cooldown after a sell, then the two entry legs. No new entries
  // in the last 16 steps: they cannot reach a target before the close.
  if (k - s.lastSellStep <= COOLDOWN_STEPS) return HOLD;
  if (k >= ENTER_CUTOFF_STEP) return HOLD;
  if (longRef === null) return HOLD;
  // Dip leg: a -2% pullback inside a positive 24 h trend.
  if (
    closeBig > longRef &&
    dipRef !== null &&
    closeBig * 10_000n < dipRef * BigInt(10_000 - DIP_BPS)
  ) {
    s.entryClose = closeBig;
    s.leg = 'dip';
    s.pending = { side: 'buy', t: tNum };
    return { action: 'buy', pct: BUY_PCT };
  }
  // Momentum leg: the 24 h trend itself is strong.
  if (closeBig * 10_000n > longRef * BigInt(10_000 + MOM_ENTER_BPS)) {
    s.entryClose = closeBig;
    s.leg = 'mom';
    s.pending = { side: 'buy', t: tNum };
    return { action: 'buy', pct: BUY_PCT };
  }
  return HOLD;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r"
 * stays inside its line (the replay never sends one), an empty line is a
 * line, and a last line with no newline is yielded too. Each is answered
 * before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out
  // per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
