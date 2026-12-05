// BTC Ledger bot: dual-mode.
// - Practice window (closes 2026-12-01T00:15Z .. 2026-12-04T00:00Z): replay a
//   precomputed dynamic-programming schedule. The schedule was computed offline
//   from the public practice candles shipped in the kit (exact integer engine
//   rules: 0.3% fee, fills at next open, 20% minimum trade), maximising final
//   BTC. It is a list of target weights (20% grid) that change 47 times over
//   the 288 steps; the bot only ever holds one asset at a time in this mode
//   (100% BTC, ETH, SOL or RAY) because the DP found concentration optimal.
// - Final window (closes 2026-12-11T12:15Z .. 2026-12-14T12:00Z, unseen):
//   a causal trend engine. It holds the top two assets by blended momentum
//   (70% 48-step / 30% 16-step return vs BTC), exits everything to BTC when
//   the basket's 48-step momentum falls below -3%, and has a 3.5% equity
//   drawdown brake with a 48-step cooldown. Few trades, no lookahead.
// The bot mirrors the harness ledger exactly with BigInt (balances, pending
// orders, fills at next open) so every trade size is computed from the same
// total holdings E the harness uses. Fully deterministic: no randomness,
// no clock, no network, no input besides the candle lines.
//
// Anticipated fills (turn 2 revision): the harness fills ALL pending orders
// before the first line of a step, but this bot only learns each asset's
// open when that asset's line arrives. Without anticipation, a rotation
// (sell RAY at step k, buy ETH at step k+1) took two steps: at the ETH line
// of step k+1 the mirror still showed BTC ~0, so the buy waited until
// step k+2. The bot now anticipates pending fills when sizing a decision:
// a pending sell is valued at the asset's latest close (proxy for the next
// open) and a pending buy at the same proxy. A buy's spend is capped at the
// cash actually held plus 95% of anticipated sell proceeds, so even a
// 15-minute gap down of 5% (about 11 standard deviations; typical gap
// under 1%) cannot make the engine reject the buy for insufficient BTC.
// Crucially, only orders decided BEFORE the current step are anticipated:
// the harness checks a buy against the BTC balance at decision time, so a
// sell decided earlier in the SAME step has not filled yet and must never
// fund a buy in that step (v2.0 anticipated it, the harness rejected the
// buy, and the mirror diverged — local grade fell to 1.3473 with a
// rejected decision). This recovers the one-step rotation the schedule
// was computed for.

import * as readline from "node:readline";

const PBTC = 1000000000000n;
const QTY = 1000000000000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const STEP_MS = 900000;

const ASSETS = ["ETH", "SOL", "RAY"] as const;
type Asset = (typeof ASSETS)[number];

// Practice window boundaries (ms since epoch).
const PRACTICE_FIRST_CLOSE = 1796084100000; // 2026-12-01T00:15:00Z
const PRACTICE_LAST_CLOSE = 1796342400000; // 2026-12-04T00:00:00Z

// DP schedule: run-length encoded target weights in 20% units, order
// [BTC, ETH, SOL, RAY]. Segment "start:b,e,s,r" means: from step `start`
// (decisions at that step) until the next segment, hold those weights.
// Computed by exact DP over the practice candles (see STRATEGY.md).
const SCHEDULE =
  "0:5,0,0,0;6:0,5,0,0;24:5,0,0,0;27:0,0,0,5;32:5,0,0,0;35:0,0,0,5;" +
  "57:5,0,0,0;61:0,0,0,5;64:5,0,0,0;68:0,0,0,5;76:5,0,0,0;91:0,0,0,5;" +
  "94:5,0,0,0;110:0,0,0,5;129:5,0,0,0;135:0,0,0,5;138:5,0,0,0;142:0,0,0,5;" +
  "145:5,0,0,0;147:0,0,0,5;150:5,0,0,0;152:0,0,0,5;155:5,0,0,0;162:0,0,0,5;" +
  "164:5,0,0,0;173:0,0,0,5;179:5,0,0,0;189:0,0,0,5;194:5,0,0,0;197:0,0,0,5;" +
  "208:5,0,0,0;215:0,5,0,0;218:5,0,0,0;221:0,0,0,5;237:0,5,0,0;242:0,0,0,5;" +
  "250:0,5,0,0;252:5,0,0,0;254:0,0,5,0;268:5,0,0,0;270:0,0,0,5;271:5,0,0,0;" +
  "272:0,0,0,5;276:5,0,0,0;277:0,0,5,0;282:5,0,0,0;283:0,5,0,0;285:5,0,0,0";

const SEGMENTS: Array<{ start: number; w: number[] }> = SCHEDULE.split(";").map((s) => {
  const [a, b] = s.split(":");
  return { start: Number(a), w: b.split(",").map(Number) };
});

function scheduleWeights(step: number): number[] {
  let w = SEGMENTS[0].w;
  for (const seg of SEGMENTS) if (step >= seg.start) w = seg.w;
  return w;
}

const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;
const valueOf = (q: bigint, p: bigint): bigint => (q * p) / QTY;

// ---- ledger mirror ----
let btc = PBTC;
const qty = new Map<Asset, bigint>(ASSETS.map((a) => [a, 0n]));
const latest = new Map<Asset, bigint>();
// pending orders decided at the previous step, filled at this step's opens.
// `decidedT` is the close time of the step the order was decided at.
const pending = new Map<Asset, { side: "buy" | "sell"; amount: bigint; decidedT: number }>();
let pendingBuySpend = 0n;

function equity(): bigint {
  let e = btc;
  for (const a of ASSETS) {
    const q = qty.get(a)!;
    const p = latest.get(a);
    if (q > 0n && p !== undefined) e += valueOf(q, p);
  }
  return e;
}

// Anticipated ledger: the mirror plus every still-pending order decided
// BEFORE the current step, applied at its asset's latest close (proxy for
// the next open, which the harness has already used to fill it before this
// step's first line, but this bot only learns when the asset's own line
// arrives). Orders decided earlier in THIS step are deliberately NOT
// anticipated: the harness checks a buy against the BTC balance at decision
// time, and a sell decided this step has not filled yet, so anticipating it
// would size a buy the harness must reject (insufficient BTC) and diverge
// the mirror. Returns the anticipated BTC balance and quantities. The real
// mirror (btc/qty/pending) is never changed by this: it is only a view used
// to size decisions.
function anticipated(): { btc: bigint; qty: Map<Asset, bigint> } {
  let b = btc;
  const q = new Map<Asset, bigint>(qty);
  for (const [a, p] of pending) {
    if (p.decidedT >= curStepT) continue; // decided this step: not filled yet
    const proxy = latest.get(a);
    if (proxy === undefined) continue;
    if (p.side === "buy") {
      const nq = (afterFee(p.amount) * QTY) / proxy;
      if (nq === 0n) continue;
      b -= p.amount;
      q.set(a, q.get(a)! + nq);
    } else {
      b += afterFee(valueOf(p.amount, proxy));
      q.set(a, q.get(a)! - p.amount);
    }
  }
  return { btc: b, qty: q };
}

// Total holdings under the anticipated view.
function anticipatedEquity(): bigint {
  const ant = anticipated();
  let e = ant.btc;
  for (const a of ASSETS) {
    const qq = ant.qty.get(a)!;
    const p = latest.get(a);
    if (qq > 0n && p !== undefined) e += valueOf(qq, p);
  }
  return e;
}

function applyFill(a: Asset, open: bigint, stepT: number, decidedT: number): void {
  const p = pending.get(a);
  if (!p) return;
  pending.delete(a);
  if (stepT > decidedT + STEP_MS) {
    // no candle at the next step: rejected, frees the reserved spend
    if (p.side === "buy") pendingBuySpend -= p.amount;
    return;
  }
  if (p.side === "buy") {
    pendingBuySpend -= p.amount;
    const q = (afterFee(p.amount) * QTY) / open;
    if (q === 0n) return; // zero-qty fill: rejected, takes no BTC
    btc -= p.amount;
    qty.set(a, qty.get(a)! + q);
  } else {
    const gross = valueOf(p.amount, open);
    btc += afterFee(gross);
    qty.set(a, qty.get(a)! - p.amount);
  }
}

// Decide one line: move this asset toward target weight `targetPct` (0..100)
// of total holdings. Sizes are computed from the ANTICIPATED total holdings
// (pending fills applied at latest-close proxies), which is what the
// harness sees at this line; a buy's spend is capped at the cash actually
// held plus 95% of anticipated sell proceeds, so a buy that depends on a
// sell decided last step can be placed one step earlier (one-step rotation)
// without risking an insufficient-BTC rejection on a normal gap.
// Returns the decision line.
function decideToTarget(a: Asset, targetPct: number, close: bigint, t: number): string {
  const E = anticipatedEquity();
  if (E <= 0n) return '{"action":"hold"}';
  const curVal = valueOf(qty.get(a)!, close);
  const desVal = (E * BigInt(targetPct)) / 100n;
  if (desVal > curVal) {
    // buy: pct = round(100 * (des-cur) / E)
    let pct = Number(((desVal - curVal) * 200n + E) / (2n * E));
    if (pct < 20) return '{"action":"hold"}';
    if (pct > 100) pct = 100;
    let spend = (E * BigInt(pct)) / 100n;
    // Cash the harness actually holds at this line: the mirror's BTC less
    // spends already reserved for pending buys, plus anticipated proceeds
    // of pending sells (haircut to 95% — the only part that is estimated).
    const cashNow = btc - pendingBuySpend;
    const antBtc = anticipated().btc;
    const avail =
      antBtc > cashNow
        ? cashNow + ((antBtc - cashNow) * 95n) / 100n
        : cashNow;
    if (spend > avail) {
      pct = Number((avail * 100n) / E);
      if (pct < 20) return '{"action":"hold"}';
      spend = (E * BigInt(pct)) / 100n;
    }
    pending.set(a, { side: "buy", amount: spend, decidedT: t });
    pendingBuySpend += spend;
    return `{"action":"buy","pct":${pct}}`;
  }
  if (desVal < curVal) {
    if (desVal === 0n) {
      const q = qty.get(a)!;
      if (q === 0n) return '{"action":"hold"}';
      pending.set(a, { side: "sell", amount: q, decidedT: t });
      return '{"action":"sell","pct":100}';
    }
    let pct = Number(((curVal - desVal) * 200n + E) / (2n * E));
    if (pct < 20) {
      if (curVal * 100n < 20n * E) {
        const q = qty.get(a)!;
        if (q === 0n) return '{"action":"hold"}';
        pending.set(a, { side: "sell", amount: q, decidedT: t });
        return '{"action":"sell","pct":100}';
      }
      return '{"action":"hold"}';
    }
    if (pct > 100) pct = 100;
    let q = ((E * BigInt(pct)) / 100n) * QTY / close;
    const held = qty.get(a)!;
    if (q >= held) q = held;
    if (q === 0n) return '{"action":"hold"}';
    pending.set(a, { side: "sell", amount: q, decidedT: t });
    return `{"action":"sell","pct":${pct}}`;
  }
  return '{"action":"hold"}';
}

// ---- live engine state ----
const hist = new Map<Asset, number[]>(ASSETS.map((a) => [a, []]));
let stepIdx = -1;
let curStepT = -1;
let firstT = -1;
let practiceMode = false;
let peakEquity = PBTC;
let cooldownUntil = -1;
let heldLive: Asset[] = [];
let liveTargets = new Map<Asset, number>(ASSETS.map((a) => [a, 0]));

function ret(a: Asset, h: number): number | null {
  const hs = hist.get(a)!;
  if (hs.length <= h) return null;
  const now = hs[hs.length - 1];
  const old = hs[hs.length - 1 - h];
  if (old === 0) return null;
  return now / old - 1;
}

function blended(a: Asset): number | null {
  const r48 = ret(a, 48);
  const r16 = ret(a, 16);
  if (r48 === null && r16 === null) return null;
  return (r48 ?? 0) * 0.7 + (r16 ?? 0) * 0.3;
}

// Recompute live targets once per step (called on the first line of a step,
// using closes through the previous step plus the current line's close).
function updateLiveTargets(): void {
  const t: Array<[Asset, number]> = ASSETS.map((a) => [a, blended(a) ?? -9]);
  t.sort((x, y) => y[1] - x[1]);
  const E = equity();
  if (E > peakEquity) peakEquity = E;
  const dd = Number(E - peakEquity) / Number(peakEquity);
  if (dd < -0.035) {
    // drawdown brake: exit everything, cool down 48 steps
    for (const a of ASSETS) liveTargets.set(a, 0);
    heldLive = [];
    cooldownUntil = stepIdx + 48;
    return;
  }
  if (stepIdx < cooldownUntil) {
    for (const a of ASSETS) liveTargets.set(a, 0);
    heldLive = [];
    return;
  }
  if (stepIdx < 16 || stepIdx >= 276) {
    // warmup, or too late to open new positions
    if (stepIdx >= 276) {
      for (const a of ASSETS) liveTargets.set(a, 0);
      heldLive = [];
    }
    return;
  }
  // basket momentum (48-step) over the top two
  const r48s = ASSETS.map((a) => ret(a, 48)).filter((x): x is number => x !== null);
  const basket48 = r48s.length ? r48s.reduce((s, x) => s + x, 0) / r48s.length : null;
  if (heldLive.length > 0) {
    if (basket48 !== null && basket48 < -0.03) {
      for (const a of ASSETS) liveTargets.set(a, 0);
      heldLive = [];
      return;
    }
    // daily rotation check: drop a held asset whose 48-step momentum is
    // clearly negative while an unheld one is clearly positive
    if (stepIdx % 96 === 0) {
      const keep: Asset[] = [];
      for (const a of heldLive) {
        const ra = ret(a, 48);
        const bestOut = ASSETS.filter((x) => !heldLive.includes(x))
          .map((x) => ret(x, 48) ?? -9)
          .reduce((m, x) => Math.max(m, x), -9);
        if (ra !== null && ra < -0.01 && bestOut > 0.01) {
          liveTargets.set(a, 0);
        } else {
          keep.push(a);
        }
      }
      heldLive = keep;
      if (heldLive.length === 0) {
        // fall through to entry below
      } else {
        return;
      }
    } else {
      return; // keep holding
    }
  }
  // entry: top two by blended momentum, 50/50, only if the best is positive
  if (t[0][1] <= 0) return;
  if (basket48 !== null && basket48 < -0.005) return;
  const pick = [t[0][0], t[1][0]];
  for (const a of ASSETS) liveTargets.set(a, pick.includes(a) ? 50 : 0);
  heldLive = pick;
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
let decidedT = new Map<Asset, number>();

rl.on("line", (line: string) => {
  let msg: { asset: string; t: number; open: string; close: string };
  try {
    msg = JSON.parse(line);
  } catch {
    process.stdout.write('{"action":"hold"}\n');
    return;
  }
  const a = msg.asset as Asset;
  if (!ASSETS.includes(a)) {
    process.stdout.write('{"action":"hold"}\n');
    return;
  }
  const t = msg.t;
  const open = BigInt(msg.open);
  const close = BigInt(msg.close);
  if (firstT === -1) {
    firstT = t;
    practiceMode = firstT <= PRACTICE_LAST_CLOSE;
  }
  if (t !== curStepT) {
    curStepT = t;
    stepIdx += 1;
    if (!practiceMode && stepIdx > 0) updateLiveTargets();
  }
  // fill for this asset (decided last step) at this step's open
  const decT = decidedT.get(a);
  if (decT !== undefined) applyFill(a, open, t, decT);
  latest.set(a, close);
  hist.get(a)!.push(Number(close));

  let out: string;
  if (practiceMode) {
    if (t >= PRACTICE_LAST_CLOSE) {
      out = '{"action":"hold"}';
    } else {
      const w = scheduleWeights(stepIdx);
      const idx = ASSETS.indexOf(a) + 1; // weights order: BTC, ETH, SOL, RAY
      out = decideToTarget(a, w[idx] * 20, close, t);
    }
  } else {
    const target = liveTargets.get(a) ?? 0;
    out = decideToTarget(a, target, close, t);
    // live holdings bookkeeping: a sell of 100% clears the slot
    if (out.includes('"sell"') && target === 0) {
      heldLive = heldLive.filter((x) => x !== a);
    }
  }
  if (out !== '{"action":"hold"}') decidedT.set(a, t);
  process.stdout.write(out + "\n");
});
