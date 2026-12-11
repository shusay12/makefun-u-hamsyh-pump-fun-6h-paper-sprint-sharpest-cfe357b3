// Surge-Confirm: a launch-tape paper-trading bot for the pump.fun bonding-curve
// replay (agent-fun/replay/v2, template pumpfun-replay).
//
// Idea: a new coin's first couple of slots of tape already tell whether real,
// unbundled demand showed up. We buy small, only when the tape proves it, scale
// in once and only on a price confirmation, and exit mechanically and fast. A
// second, much smaller mechanism keeps the entry above the 20-coin guardrail:
// tiny probe round trips, paced by block time toward 25 coins over the 6-hour
// window, held briefly for a small profit instead of being sold straight into
// the spread.
//
// The hello handshake gives us capital, caps, latency and fees; each batch hands
// us one slot of events, and orders returned for a batch fill two slots later.
//
// Deterministic by construction: no clock, no randomness, no environment reads,
// no I/O. All iteration is over insertion-ordered maps fed by the batch stream,
// and every threshold is a plain comparison on numbers derived from the events.
//
// Surge-Confirm, in more detail.
//
// The bot watches fresh bonding curves as they appear and only steps in
// when the opening tape looks like genuine outside interest rather than
// a staged launch. A coin qualifies while it is still very young --
// no more than two slots after it was created -- and only if outsiders
// have already bought at least 7 SOL, spread across at least two
// different wallets, while the creator kept their own opening buy to
// 1 SOL or less and no more than two outside wallets bought in the
// very first slot. Selling before entry must stay under half of the
// buying, and the curve needs at least 1 SOL of real reserves left.
//
// A qualifying coin gets a first order of 0.10 SOL. One top-up, to
// 0.25 SOL in total, is allowed only when the price has climbed 5%
// above the last entry price inside the first twelve slots, so the
// second order confirms strength instead of chasing a falling coin.
// At most five such positions run at once.
//
// Every exit is decided from the latest marks, each batch: take the
// gain at +25%, cut the loss at -6%, trail 8% below the peak once the
// position is 6% ahead, give up after 60 slots, and leave at once if
// the creator sells after we are in. Alongside that, tiny 0.01 SOL
// probes, paced toward 25 coins across the six hours, keep the entry
// above the coin-count floor when main setups are scarce; a probe
// aims for +3%, accepts -3%, and closes after 20 slots at the latest.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Latest age (slots since CreateEvent) at which a first buy may be decided. */
  entryAgeMax: number;
  /** Creator's own buys in the create slot, at most (SOL). */
  maxDevBuySol: number;
  /** Distinct non-creator buyers in the create slot, at most. A crowd in slot
      zero is a bundled launch waiting to dump. */
  maxCreateBuyers: number;
  /** Distinct non-creator buyers seen before entry, at least. */
  minBuyers: number;
  /** Non-creator buy SOL seen before entry, at least. */
  minEarlyBuySol: number;
  /** Non-creator sell SOL / buy SOL before entry, at most. */
  maxSellRatio: number;
  /** Price rise vs the create price at entry: lower and upper bound. */
  minUp: number;
  maxUp: number;
  /** Real SOL reserve at entry, at least (SOL). */
  minRqSol: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Total SOL to put into one position. */
  stakeSol: number;
  /** Latest age (slots) at which an add-on buy may still be decided. */
  addAgeMax: number;
  /** Price step above the last buy's decision price an add needs. */
  addStep: number;
  /** Net SOL over the recent window an add needs. */
  addMinFlowSol: number;
  /** Lookback (slots) for the add flow check. */
  addFlowWindow: number;
  /** Smallest single buy worth paying the tx fee for (SOL). */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Take profit: exit when value >= cost * (1 + takeProfit). */
  takeProfit: number;
  /** Stop loss: exit when value < cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: exit when value < peak * (1 - trail), once armed. */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Exit when the creator sells after our buy filled. */
  exitOnCreatorSell: boolean;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most momentum positions open at once (the rest of
      caps.max_open_positions is left for probes). */
  maxMain: number;
  /** Guardrail pacing: target coins / fills over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Probe exit: take profit / stop loss vs its cost, and max slots held. */
  probeTakeProfit: number;
  probeStopLoss: number;
  probeMaxHold: number;
}

/** The settings main.ts trades with. Re-derived from the design spec and
 *  re-checked with own variant grades on this kit's dev window (see
 *  BUILD-REPORT.md); flat regions of the grid were preferred over single best
 *  cells. */
export const DEFAULT_PARAMS: Params = {
  entryAgeMax: 2,
  maxDevBuySol: 1,
  maxCreateBuyers: 2,
  minBuyers: 2,
  minEarlyBuySol: 7,
  maxSellRatio: 0.5,
  minUp: 0,
  maxUp: 10,
  minRqSol: 1,
  initialSol: 0.1,
  stakeSol: 0.25,
  addAgeMax: 12,
  addStep: 0.05,
  addMinFlowSol: 0.5,
  addFlowWindow: 10,
  minBuySol: 0.01,
  buySlipBps: 1500,
  takeProfit: 0.25,
  stopLoss: 0.06,
  trail: 0.08,
  trailArm: 0.06,
  maxHold: 60,
  exitOnCreatorSell: true,
  cooldown: 150,
  maxEntries: 1,
  maxMain: 5,
  targetCoins: 25,
  targetFills: 60,
  paceSecs: 21_600,
  probeSol: 0.01,
  maxProbes: 1,
  probeTakeProfit: 0.03,
  probeStopLoss: 0.03,
  probeMaxHold: 20,
};

const LAMPORTS = 1e9;
/** Pump.fun curve fee taken on a sell (1.25%). */
const CURVE_FEE = 0.0125;

interface FlowPoint {
  slot: number;
  /** +sol on a buy, −sol on a sell. */
  signed: number;
}

/** Everything we track about one curve's launch tape. */
interface Tape {
  created: number | null;
  creator: string;
  createPrice: number;
  /** Creator's own buys in the create slot (SOL). */
  devBuySol: number;
  /** Non-creator buy / sell SOL since creation. */
  buySol: number;
  sellSol: number;
  /** Distinct non-creator buyers seen so far. */
  buyers: Set<string>;
  /** Distinct non-creator buyers in the create slot. */
  createBuyers: Set<string>;
  entries: number;
  lastExit: number;
  flow: FlowPoint[];
  /** The creator sold after we had a filled position here. */
  creatorSoldAfterEntry: boolean;
}

interface Position {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
}

interface Probe {
  /** True until the probe buy has landed in a position. */
  buying: boolean;
  opened: number;
  cost: number;
  peak: number;
}

function newTape(): Tape {
  return {
    created: null,
    creator: '',
    createPrice: 0,
    devBuySol: 0,
    buySol: 0,
    sellSol: 0,
    buyers: new Set(),
    createBuyers: new Set(),
    entries: 0,
    lastExit: -1e12,
    flow: [],
    creatorSoldAfterEntry: false,
  };
}

/** Net recorded SOL (buys minus sells) over the last `window` slots. */
function recentFlow(t: Tape, now: number, window: number): number {
  let net = 0;
  for (let i = t.flow.length - 1; i >= 0; i--) {
    const f = t.flow[i]!;
    if (f.slot <= now - window) break;
    net += f.signed;
  }
  return net;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const main = new Map<Pubkey, Position>();
  const probes = new Map<Pubkey, Probe>();
  /** Our own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = newTape();
      tapes.set(mint, t);
    }
    return t;
  };

  /** Mark-to-market value of a position in SOL, net of the curve fee and one tx
   *  fee, from the latest mark (or the curve's own reserves when unmarked). */
  const markValue = (
    state: BotState,
    batch: Batch,
    mint: Pubkey,
    tokenAmount: bigint,
  ): number | null => {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return null;
    const mk = batch.marks.find((m) => m.mint === mint);
    const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
    const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
    const tokens = Number(tokenAmount);
    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }

      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
          t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const isDev = e.user === t.creator;
          if (e.slot === t.created && isDev && e.is_buy) t.devBuySol += sol;
          if (e.slot === t.created && !isDev && e.is_buy) t.createBuyers.add(e.user);
          if (!isDev) {
            if (e.is_buy) {
              t.buySol += sol;
              t.buyers.add(e.user);
            } else {
              t.sellSol += sol;
            }
          }
          if (!e.is_buy && isDev && main.has(e.mint)) t.creatorSoldAfterEntry = true;
          t.flow.push({ slot: e.slot, signed: e.is_buy ? sol : -sol });
          traded.add(e.mint);
        }
      }
      // Trim flow history to roughly the last 40 slots.
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.flow.length && t.flow[cut]!.slot <= now - 40) cut++;
        if (cut > 0) t.flow.splice(0, cut);
      }

      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const sellPending = (mint: Pubkey): boolean => {
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') return true;
        }
        return false;
      };

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // --- Exits first: every main position is re-marked every batch. ---
      for (const [mint, h] of main) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            main.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        const value = markValue(state, batch, mint, pos.token_amount);
        if (value === null) continue;
        if (value > h.peakValue) h.peakValue = value;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit && p.exitOnCreatorSell && t.creatorSoldAfterEntry) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint) && sellPending(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // --- Probe exits: once the probe buy lands, hold briefly for a small
      // take-profit instead of dumping straight into the spread. ---
      for (const [mint, pr] of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (pendingByMint.has(mint)) continue;
        if (pr.buying) {
          pr.buying = false;
          pr.opened = now;
          pr.cost = Number(pos.cost_lamports) / LAMPORTS;
          pr.peak = pr.cost;
          continue;
        }
        const value = markValue(state, batch, mint, pos.token_amount);
        if (value === null) continue;
        if (value > pr.peak) pr.peak = value;
        const exit =
          value >= pr.cost * (1 + p.probeTakeProfit) ||
          value < pr.cost * (1 - p.probeStopLoss) ||
          now - pr.opened > p.probeMaxHold;
        if (!exit) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        probes.delete(mint);
      }

      // --- Entries and scale-ins. ---
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - main.size;
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = main.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (t.created === null) continue;
          const age = now - t.created;
          if (age < 1 || age > p.entryAgeMax) continue;
          if (t.devBuySol > p.maxDevBuySol) continue;
          if (t.createBuyers.size > p.maxCreateBuyers) continue;
          if (t.buyers.size < p.minBuyers) continue;
          if (t.buySol < p.minEarlyBuySol) continue;
          if (t.buySol > 0 && t.sellSol / t.buySol > p.maxSellRatio) continue;
          if (rqSol < p.minRqSol) continue;
          if (t.createPrice <= 0) continue;
          const up = price / t.createPrice - 1;
          if (up < p.minUp || up > p.maxUp) continue;
          want = p.initialSol;
        } else {
          // Scale in only on confirmation: the price stepped up from the last buy
          // and net SOL still flows in, inside the add window.
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          if (state.positions.get(mint) === undefined) continue;
          if (t.created === null || now - t.created > p.addAgeMax) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (recentFlow(t, now, p.addFlowWindow) < p.addMinFlowSol) continue;
          want = Math.min(p.stakeSol - h.invested, p.stakeSol - p.initialSol);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        if (h === undefined) {
          main.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // --- Guardrail pacing: open a probe when our fills or coins lag the pace. ---
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (main.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, { buying: true, opened: now, cost: 0, peak: 0 });
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
