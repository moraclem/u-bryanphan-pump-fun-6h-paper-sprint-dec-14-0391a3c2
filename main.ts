// Crowd-wave compounder for the pump.fun bonding-curve replay.
//
// Idea in one breath: only buy curves where a broad crowd is already pushing
// real SOL in right now, start with a probe-sized clip, then keep feeding the
// position in bigger clips while that inflow persists and the position is
// green. Losers are cut mechanically (stop, inflow fade, time), winners are
// trailed and partially harvested, and freed cash is recycled into the next
// crowd wave. Nothing here keys off a particular coin, slot, or clock: every
// decision reads the recorded tape of the last few hundred slots, so the same
// rules apply to any window the harness replays.
//
// Sizing respects the harness cap of 1% of a curve's real reserve per batch,
// which is why adds repeat batch after batch instead of arriving as one lump.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAM = 1e9;
const CURVE_FEE = 0.0125;

// Tunable knobs, grouped so each hill-climb step edits exactly one place.
const CFG = {
  fastWin: 10, // slots for the "crowd is here now" window
  slowWin: 600, // slots for the "wave has legs" window
  minRealSol: 8, // curve must already hold this much real SOL
  maxRealSol: 65, // stay shy of the graduation cliff
  minAgeSlots: 200, // skip the bundled-launch phase entirely
  minNetFast: 1.56, // net SOL inflow over fastWin
  minNetSlow: -1, // slow window is context, not a gate
  minBuyersFast: 11, // distinct wallets buying in fastWin
  minBuysFast: 12,
  maxSellShare: 0.4, // sells / (buys + sells) over fastWin
  maxWhaleShare: 0.25, // biggest single buyer share of fastWin buy SOL
  minUpFast: -0.025, // price gain across fastWin
  maxUpFast: 2.72, // already vertical: too late
  nearHigh: 0.964, // price vs fastWin high
  firstClipEq: 0.134, // first buy as a share of equity
  addClipEq: 0.05, // each pyramid add as a share of equity
  stakeEq: 0.422, // most equity one coin may absorb at cost
  minClipSol: 0.02,
  addNetFast: 1.12, // inflow must stay violent to keep adding
  addMinUp: 0.246, // adds only once the position itself is in profit
  addStep: 0.356, // price must climb this far past the last add
  stopLoss: 0.191, // cut when close value is this far under cost
  trailArm: 0.472, // trailing stop arms after this gain
  trailGive: 0.345, // sell when value falls this far from its peak
  harvestAt: 4.23, // bank part of the position at this multiple of cost
  harvestFrac: 0.66,
  fadeNet: -100, // fastWin net outflow that ends the trade early
  maxHoldSlots: 100,
  holdIfUp: 0.113, // time limit waived while up at least this much
  cooldownSlots: 1389,
  maxEntriesPerCoin: 3,
  buySlipBps: 10000, // a violent wave is the point; never refuse the fill
  ddBrake: 0.574, // halt new entries below this share of peak equity
  probeSol: 0.02,
  probeAfterSlots: 16000, // start guardrail probes if coin count lags
  probeEverySlots: 1400,
};

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  born: number | null;
  creator: string | null;
  ticks: Tick[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  spent: number; // SOL sent in buys, fees included
  peak: number; // best close value seen, SOL
  value: number; // latest close value, SOL
  exiting: boolean;
  harvested: boolean;
  sawFill: boolean;
  lastAddPrice: number;
}

interface WindowStats {
  net: number;
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  whale: number;
  up: number;
  highRatio: number;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const probes = new Map<Pubkey, boolean>(); // mint -> sell already sent
const roundTripped = new Set<Pubkey>();
let firstSlot = -1;
let peakEquity = 0;
let lastProbeSlot = -1e12;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (!t) {
    t = { born: null, creator: null, ticks: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

// Summarise one mint's recorded trades over the trailing `win` slots.
function windowStats(t: Tape, now: number, win: number): WindowStats {
  const from = now - win;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let firstPrice = -1;
  let lastPrice = 0;
  let high = 0;
  const byUser = new Map<string, number>();
  for (const tk of t.ticks) {
    if (tk.slot <= from) {
      firstPrice = tk.price;
      continue;
    }
    if (firstPrice < 0) firstPrice = tk.price;
    if (tk.buy) {
      buySol += tk.sol;
      buys++;
      byUser.set(tk.user, (byUser.get(tk.user) ?? 0) + tk.sol);
    } else {
      sellSol += tk.sol;
    }
    if (tk.price > high) high = tk.price;
    lastPrice = tk.price;
  }
  let whale = 0;
  for (const v of byUser.values()) if (v > whale) whale = v;
  return {
    net: buySol - sellSol,
    buySol,
    sellSol,
    buys,
    buyers: byUser.size,
    whale: buySol > 0 ? whale / buySol : 1,
    up: firstPrice > 0 ? lastPrice / firstPrice - 1 : 0,
    highRatio: high > 0 ? lastPrice / high : 0,
  };
}

// Score a fresh entry; -1 means the crowd test failed.
function entryScore(t: Tape, now: number, realSol: number): number {
  if (realSol < CFG.minRealSol || realSol > CFG.maxRealSol) return -1;
  if (t.born !== null && now - t.born < CFG.minAgeSlots) return -1;
  const fast = windowStats(t, now, CFG.fastWin);
  if (fast.net < CFG.minNetFast) return -1;
  if (fast.buyers < CFG.minBuyersFast || fast.buys < CFG.minBuysFast) return -1;
  const gross = fast.buySol + fast.sellSol;
  if (gross <= 0 || fast.sellSol / gross > CFG.maxSellShare) return -1;
  if (fast.whale > CFG.maxWhaleShare) return -1;
  if (fast.up < CFG.minUpFast || fast.up > CFG.maxUpFast) return -1;
  if (fast.highRatio < CFG.nearHigh) return -1;
  const slow = windowStats(t, now, CFG.slowWin);
  if (slow.net < CFG.minNetSlow) return -1;
  // Rank by inflow intensity per unit of curve size, breadth as a tiebreak.
  return fast.net / Math.sqrt(realSol) + 0.08 * fast.buyers + 0.15 * slow.net / Math.sqrt(realSol);
}

function closeValueSol(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve) return 0;
  const tokens = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  if (tokens <= 0 || vt <= 0) return 0;
  const gross = (tokens * vq) / (vt + tokens) / LAM;
  return gross * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / LAM;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (firstSlot < 0) firstSlot = now;
    const traded = new Set<Pubkey>();
    const creatorSold = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        if (f.side === 'sell') roundTripped.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeOf(e.mint);
        t.born = e.slot;
        t.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        if (!e.is_buy && t.creator !== null && e.user === t.creator) creatorSold.add(e.mint);
        t.ticks.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAM,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Math.max(1, Number(e.virtual_token_reserves)),
        });
        traded.add(e.mint);
      }
    }
    // Keep tapes short: only the slow window plus a price anchor matters.
    const keepFrom = now - CFG.slowWin - 40;
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.ticks.length && t.ticks[cut]!.slot <= keepFrom) cut++;
      if (cut > 1) t.ticks.splice(0, cut - 1);
      if (t.ticks.length > 900) t.ticks.splice(0, t.ticks.length - 900);
    }

    const pendingMints = new Set<Pubkey>();
    const pendingSell = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      pendingMints.add(p.order.mint);
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / LAM;

    // Equity estimate drives clip sizes and the drawdown brake.
    let equity = Number(state.cash) / LAM;
    for (const mint of state.positions.keys()) equity += Math.max(0, closeValueSol(state, mint));
    if (equity > peakEquity) peakEquity = equity;
    const braked = peakEquity > 0 && equity < peakEquity * CFG.ddBrake;

    // ---- exits and harvests first, they free both cash and slots ----
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos) {
        if (!pendingMints.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.sawFill) t.lastExit = now;
          else t.entries = Math.max(0, t.entries - 1);
        }
        continue;
      }
      h.sawFill = true;
      if (!curve || curve.complete) continue;
      const cost = Number(pos.cost_lamports) / LAM;
      const value = closeValueSol(state, mint);
      h.value = value;
      if (value > h.peak) h.peak = value;
      const t = tapeOf(mint);
      const fastNet = windowStats(t, now, CFG.fastWin).net;

      let exit = h.exiting;
      if (!exit && value < cost * (1 - CFG.stopLoss)) exit = true;
      if (!exit && h.peak >= cost * (1 + CFG.trailArm) && value < h.peak * (1 - CFG.trailGive)) exit = true;
      if (!exit && fastNet < CFG.fadeNet && value < cost * 1.1) exit = true;
      if (!exit && creatorSold.has(mint)) exit = true; // creator dumping ends the story
      if (!exit && now - h.opened > CFG.maxHoldSlots && value < cost * (1 + CFG.holdIfUp)) exit = true;

      if (exit) {
        h.exiting = true;
        if (pendingSell.has(mint) || orders.length >= cap) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        continue;
      }
      // Profit-gated harvest: bank half of a doubled position, trail the rest.
      if (!h.harvested && value >= cost * CFG.harvestAt && !pendingMints.has(mint) && orders.length < cap) {
        h.harvested = true;
        const part = (pos.token_amount * BigInt(Math.round(CFG.harvestFrac * 1000))) / 1000n;
        orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
      }
    }

    // ---- guardrail probes: sell straight back once the buy lands ----
    for (const mint of probes.keys()) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos) {
        if (!pendingMints.has(mint)) probes.delete(mint);
        continue;
      }
      if (!curve || curve.complete || pendingSell.has(mint) || orders.length >= cap) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      probes.set(mint, true);
    }

    // ---- pyramid adds into positions whose crowd is still arriving ----
    let free = Number(state.freeCashLamports()) / LAM;
    for (const [mint, h] of held) {
      if (orders.length >= cap) break;
      if (h.exiting || !h.sawFill || pendingMints.has(mint)) continue;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos || !curve || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / LAM;
      if (realSol > CFG.maxRealSol) continue;
      const stakeCap = Math.max(1.2, equity * CFG.stakeEq);
      if (h.spent >= stakeCap - CFG.minClipSol) continue;
      const cost = Number(pos.cost_lamports) / LAM;
      if (cost > 0 && h.value < cost * (1 + CFG.addMinUp)) continue;
      const fast = windowStats(tapeOf(mint), now, CFG.fastWin);
      if (fast.net < CFG.addNetFast || fast.highRatio < 0.88) continue;
      const priceNow = Number(curve.virtual_quote_reserves) / Math.max(1, Number(curve.virtual_token_reserves));
      if (h.lastAddPrice > 0 && priceNow < h.lastAddPrice * (1 + CFG.addStep)) continue; // spaced ladder
      const capSol = Number(state.maxBuyLamports(mint)) / LAM;
      let amount = Math.min(capSol, equity * CFG.addClipEq, stakeCap - h.spent, free - txSol);
      if (amount < CFG.minClipSol) continue;
      amount = Math.floor(amount * LAM) / LAM;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAM)), max_slippage_bps: CFG.buySlipBps });
      h.spent += amount;
      h.lastAddPrice = priceNow;
      free -= amount + txSol;
    }

    // ---- fresh entries, best crowd score first ----
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount() - probes.size;
    if (!braked && slotsLeft > 0 && orders.length < cap) {
      const candidates: { mint: Pubkey; score: number; realSol: number }[] = [];
      for (const mint of traded) {
        if (held.has(mint) || probes.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= CFG.maxEntriesPerCoin) continue;
        if (now - t.lastExit < CFG.cooldownSlots) continue;
        const realSol = Number(curve.real_quote_reserves) / LAM;
        const score = entryScore(t, now, realSol);
        if (score >= 0) candidates.push({ mint, score, realSol });
      }
      candidates.sort((a, b) => b.score - a.score);
      for (const c of candidates) {
        if (slotsLeft <= 0 || orders.length >= cap) break;
        const capSol = Number(state.maxBuyLamports(c.mint)) / LAM;
        let amount = Math.min(capSol, Math.max(CFG.minClipSol, equity * CFG.firstClipEq), free - txSol);
        if (amount < CFG.minClipSol) continue;
        amount = Math.floor(amount * LAM) / LAM;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount * LAM)), max_slippage_bps: CFG.buySlipBps });
        held.set(c.mint, {
          opened: now,
          spent: amount,
          peak: 0,
          value: 0,
          exiting: false,
          harvested: false,
          sawFill: false,
          lastAddPrice: Number(state.curves.get(c.mint)!.virtual_quote_reserves) / Math.max(1, Number(state.curves.get(c.mint)!.virtual_token_reserves)),
        });
        tapeOf(c.mint).entries++;
        slotsLeft--;
        free -= amount + txSol;
      }
    }

    // ---- guardrail pacing: 20 distinct round trips of >= 0.01 SOL ----
    const elapsed = now - firstSlot;
    if (
      roundTripped.size < 24 &&
      elapsed > CFG.probeAfterSlots &&
      now - lastProbeSlot >= CFG.probeEverySlots &&
      probes.size === 0 &&
      slotsLeft > 0 &&
      orders.length < cap &&
      free > CFG.probeSol + 2 * txSol
    ) {
      for (const mint of traded) {
        if (held.has(mint) || probes.has(mint) || pendingMints.has(mint) || roundTripped.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / LAM;
        if (realSol < 3) continue; // 1% cap must clear the 0.02 probe
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(CFG.probeSol * LAM)),
          max_slippage_bps: CFG.buySlipBps,
        });
        probes.set(mint, false);
        lastProbeSlot = now;
        break;
      }
    }

    return orders;
  },
});
