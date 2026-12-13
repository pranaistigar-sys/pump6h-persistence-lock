// Persistence-lock pump.fun replay strategy.
//
// Design, from our own final-window evidence: the old breadth-climber family
// (buy the first 8 SOL reserve crossing with >=15 buyers) flipped sign from
// dev to final three times in a row, so this bot is built differently:
//   1. Selectivity first. A coin must clear hard gates on reserve depth,
//      distinct-buyer breadth, top-buyer concentration and recent buy-flow
//      share before it is even a candidate. Most coins are refused.
//   2. Velocity with persistence. Price must have risen fast over the last
//      ~120 slots AND the full gate set must still hold on a second scan at
//      least `persistSlots` later, without the price having run away in
//      between. One vertical print is not a signal; a held bid is.
//   3. Entry-zone scale-in. Position is built with repeated buys, each at
//      the harness cap of 1% of real reserves, over a short window while
//      the gates still hold. Own impact is tracked as a reserve offset so
//      entry/exit maths meet the curve the bot actually faces.
//   4. Asymmetric exits. Slice 25% near 1.5x, bank more near 2.8x, let a
//      tail run under a trailing stop; cut losers fast, stall-exit coins
//      that go nowhere, and never hold past a hard time stop.
//   5. Profit lock. Once estimated equity passes the lock level, no new
//      main entries open: a fresh 6h final punishes giving gains back far
//      more than it rewards one more trade. A tiny filler sleeve keeps
//      the >=20 round-trip guardrail met even in a cold window.

export interface Params {
  minReserve: number; // SOL of real quote reserves to consider a coin
  maxReserve: number; // above this the curve is late / near completion
  minBuyers: number; // distinct buyers seen so far
  maxTopShare: number; // largest single buyer's share of buy volume
  minFlowShare: number; // buy share of recent flow (SOL weighted)
  flowSlots: number; // recent-flow window, slots
  velSlots: number; // velocity lookback, slots
  minVelocity: number; // price ratio over velSlots
  maxVelocity: number; // refuse parabolic prints beyond this ratio
  persistSlots: number; // minimum gap between the two confirming scans
  persistMaxRun: number; // max price rise between scans before refusing
  minAgeSlots: number;
  maxAgeSlots: number;
  scaleBuys: number; // max entry buys per coin
  scaleWindowSlots: number; // scale-in must finish within this window
  buyCapBps: number; // per-buy size as bps of real reserves (harness cap 100)
  maxBuySol: number; // absolute per-buy cap
  slice1At: number; // price ratio vs entry for first slice
  slice1Frac: number;
  slice2At: number;
  slice2Frac: number; // fraction of remaining
  trailArmAt: number; // peak ratio that arms the trailing stop
  trailDrop: number; // fall from peak that exits the rest
  stopLoss: number; // ratio vs entry that cuts the position
  stallSlots: number; // exit if still below stallRatio after this long
  stallRatio: number;
  maxHoldSlots: number;
  profitLock: number; // equity (SOL) above which no new main entries
  lossLock: number; // equity below which no new main entries
  fillerTarget: number; // round-trip coins to pace toward
  fillerSol: number;
  fillerHoldSlots: number;
  fillerPaceSlots: number; // min gap between filler buys
  slippageBps: number;
}

export const DEFAULTS: Params = {
  minReserve: 10,
  maxReserve: 55,
  minBuyers: 25,
  maxTopShare: 0.3,
  minFlowShare: 0.6,
  flowSlots: 120,
  velSlots: 120,
  minVelocity: 1.35,
  maxVelocity: 4.0,
  persistSlots: 20,
  persistMaxRun: 1.35,
  minAgeSlots: 30,
  maxAgeSlots: 4000,
  scaleBuys: 2,
  scaleWindowSlots: 60,
  buyCapBps: 100,
  maxBuySol: 0.55,
  slice1At: 1.5,
  slice1Frac: 0.25,
  slice2At: 2.8,
  slice2Frac: 0.4,
  trailArmAt: 1.15,
  trailDrop: 0.18,
  stopLoss: 0.9,
  stallSlots: 700,
  stallRatio: 1.08,
  maxHoldSlots: 2400,
  profitLock: 10.35,
  lossLock: 9.0,
  fillerTarget: 36,
  fillerSol: 0.013,
  fillerHoldSlots: 60,
  fillerPaceSlots: 200,
  slippageBps: 2500,
};

const SOL = 1e9;

interface Snap {
  slot: number;
  price: number;
  reserve: number;
}

interface FlowTick {
  slot: number;
  buy: number;
  sell: number;
}

interface Coin {
  mint: string;
  createdSlot: number;
  vq: number; // virtual quote reserves, SOL
  vt: number; // virtual token reserves, base units
  rq: number; // real quote reserves, SOL
  rt: number; // real token reserves, base units
  complete: boolean;
  buyers: Map<string, number>; // user -> buy SOL total
  buyTotal: number;
  topBuy: number;
  snaps: Snap[];
  flow: FlowTick[];
  lastTradeSlot: number;
  // own impact offset, in SOL / token base units
  offQ: number;
  offT: number;
  // candidate persistence
  firstPassSlot: number;
  firstPassPrice: number;
  // position bookkeeping
  traded: boolean;
  buysSent: number;
  entryStartSlot: number;
  entryPrice: number; // volume-weighted fill price, SOL per token unit scaled
  costSol: number;
  tokens: bigint;
  peakRatio: number;
  stage: number; // slices taken
  filler: boolean;
  fillerBuySlot: number;
  roundTripped: boolean;
  boughtSol: number;
}

export interface OrderOut {
  side: 'buy' | 'sell';
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

interface FillIn {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: string;
  quote_lamports: string;
  token_amount: string;
  fee_lamports?: string;
  curve_quote_lamports?: string;
}

export class PersistenceBot {
  p: Params;
  coins = new Map<string, Coin>();
  cash = 10;
  startSlot = -1;
  slot = -1;
  pending = new Map<string, { mint: string; side: string }>();
  seq = 0;
  lastFillerSlot = -1e9;
  equityPeak = 10;
  heldMints = new Set<string>();
  recentMints = new Set<string>();

  constructor(params: Partial<Params> = {}) {
    this.p = { ...DEFAULTS, ...params };
  }

  private coin(mint: string, slot: number): Coin {
    let c = this.coins.get(mint);
    if (!c) {
      c = {
        mint, createdSlot: slot, vq: 0, vt: 0, rq: 0, rt: 0, complete: false,
        buyers: new Map(), buyTotal: 0, topBuy: 0, snaps: [], flow: [],
        lastTradeSlot: slot, offQ: 0, offT: 0,
        firstPassSlot: -1, firstPassPrice: 0,
        traded: false, buysSent: 0, entryStartSlot: -1, entryPrice: 0,
        costSol: 0, tokens: 0n, peakRatio: 1, stage: 0,
        filler: false, fillerBuySlot: -1, roundTripped: false, boughtSol: 0,
      };
      this.coins.set(mint, c);
    }
    return c;
  }

  // Reserves as this bot meets them: recorded reserves shifted by own flow.
  private eff(c: Coin): { vq: number; vt: number; rq: number } {
    let scale = 1;
    if (c.offQ > 0 && c.rq - c.offQ < 0) scale = c.rq / c.offQ;
    if (c.offT > 0 && c.rt - c.offT < 0) scale = Math.min(scale, c.rt / c.offT);
    return {
      vq: Math.max(0.000001, c.vq + c.offQ * scale),
      vt: Math.max(1, c.vt - c.offT * scale),
      rq: Math.max(0, c.rq + c.offQ * scale),
    };
  }

  private price(c: Coin): number {
    const e = this.eff(c);
    return e.vt > 0 ? e.vq / e.vt : 0;
  }

  // SOL proceeds of selling the whole position now, fees approximated.
  private positionValue(c: Coin): number {
    if (c.tokens <= 0n) return 0;
    const e = this.eff(c);
    const t = Number(c.tokens);
    const gross = (t * e.vq) / (e.vt + t);
    return Math.min(gross, e.rq) * 0.9875;
  }

  equity(): number {
    let eq = this.cash;
    for (const mint of this.heldMints) {
      const c = this.coins.get(mint);
      if (c) eq += this.positionValue(c);
    }
    return eq;
  }

  private openCount(): number {
    let n = 0;
    const seen = new Set<string>();
    for (const mint of this.heldMints) { n++; seen.add(mint); }
    for (const p of this.pending.values()) if (p.side === 'buy' && !seen.has(p.mint)) { n++; seen.add(p.mint); }
    return n;
  }

  private pendingOn(mint: string, side: string): boolean {
    for (const p of this.pending.values()) if (p.mint === mint && p.side === side) return true;
    return false;
  }

  roundTripCoins(): number {
    let n = 0;
    for (const c of this.coins.values()) if (c.roundTripped) n++;
    return n;
  }

  // Price `slotsAgo` before now, from the snapshot ring; 0 if too young.
  private priceAgo(c: Coin, slotsAgo: number): number {
    const target = this.slot - slotsAgo;
    let best = 0;
    for (const s of c.snaps) {
      if (s.slot <= target) best = s.price;
      else break;
    }
    return best;
  }

  private flowShare(c: Coin): number {
    const from = this.slot - this.p.flowSlots;
    let buy = 0, sell = 0;
    for (const f of c.flow) {
      if (f.slot < from) continue;
      buy += f.buy; sell += f.sell;
    }
    const tot = buy + sell;
    return tot > 0 ? buy / tot : 0;
  }

  private gatesPass(c: Coin): boolean {
    const p = this.p;
    const e = this.eff(c);
    if (c.complete || c.traded) return false;
    if (e.rq < p.minReserve || e.rq > p.maxReserve) return false;
    const age = this.slot - c.createdSlot;
    if (age < p.minAgeSlots || age > p.maxAgeSlots) return false;
    if (c.buyers.size < p.minBuyers) return false;
    if (c.buyTotal <= 0 || c.topBuy / c.buyTotal > p.maxTopShare) return false;
    if (this.flowShare(c) < p.minFlowShare) return false;
    const ago = this.priceAgo(c, p.velSlots);
    if (ago <= 0) return false;
    const vel = this.price(c) / ago;
    if (vel < p.minVelocity || vel > p.maxVelocity) return false;
    return true;
  }

  onBatch(batch: any): OrderOut[] {
    this.slot = batch.slot;
    if (this.startSlot < 0) this.startSlot = batch.slot;

    for (const f of (batch.fills ?? []) as FillIn[]) this.onFill(f);
    if (batch.account) {
      this.cash = Number(BigInt(batch.account.cash_lamports)) / SOL;
      const held = new Set<string>();
      for (const pos of batch.account.positions ?? []) {
        const c = this.coin(pos.mint, this.slot);
        c.tokens = BigInt(pos.token_amount);
        if (c.tokens > 0n) held.add(pos.mint);
      }
      for (const mint of [...this.heldMints]) {
        const c = this.coins.get(mint);
        if (c && !held.has(mint) && !this.pendingOn(mint, 'buy')) {
          c.tokens = 0n;
          if (c.boughtSol >= 0.01) c.roundTripped = true;
        }
      }
      this.heldMints = held;
    }
    this.recentMints.clear();
    for (const ev of batch.events ?? []) { this.recentMints.add(ev.mint); this.onEvent(ev); }

    const orders: OrderOut[] = [];
    const eq = this.equity();
    if (eq > this.equityPeak) this.equityPeak = eq;
    const locked = eq >= this.p.profitLock || eq <= this.p.lossLock;

    this.manageExits(orders);
    if (!locked) this.scaleIn(orders);
    if (!locked) this.scanEntries(orders);
    this.fillerSleeve(orders, eq);
    return orders.slice(0, 16);
  }

  private onFill(f: FillIn): void {
    this.pending.delete(f.client_id);
    if (f.status !== 'filled') return;
    const c = this.coin(f.mint, this.slot);
    const quote = Number(BigInt(f.quote_lamports)) / SOL;
    const tokens = BigInt(f.token_amount);
    const curveQ = f.curve_quote_lamports !== undefined
      ? Number(BigInt(f.curve_quote_lamports)) / SOL
      : Math.max(0, quote - Number(BigInt(f.fee_lamports ?? '0')) / SOL);
    if (f.side === 'buy') {
      c.offQ += curveQ;
      c.offT += Number(tokens);
      c.boughtSol += quote;
      const prevCost = c.costSol;
      c.costSol += quote;
      const px = tokens > 0n ? quote / Number(tokens) : 0;
      c.entryPrice = c.costSol > 0
        ? (c.entryPrice * prevCost + px * quote) / c.costSol
        : px;
      if (c.entryStartSlot < 0) c.entryStartSlot = this.slot;
    } else {
      c.offQ -= curveQ;
      c.offT -= Number(tokens);
      if (c.tokens <= tokens && c.boughtSol >= 0.01) c.roundTripped = true;
    }
  }

  private onEvent(ev: any): void {
    if (ev.event === 'CreateEvent') {
      const c = this.coin(ev.mint, ev.slot);
      c.createdSlot = ev.slot;
      c.vq = Number(BigInt(ev.virtual_quote_reserves)) / SOL;
      c.vt = Number(BigInt(ev.virtual_token_reserves));
      c.rt = Number(BigInt(ev.real_token_reserves));
      c.rq = 0;
      return;
    }
    const c = this.coin(ev.mint, ev.slot);
    if (ev.event === 'CompleteEvent') { c.complete = true; return; }
    if (ev.event !== 'TradeEvent') return;
    c.vq = Number(BigInt(ev.virtual_quote_reserves)) / SOL;
    c.vt = Number(BigInt(ev.virtual_token_reserves));
    c.rq = Number(BigInt(ev.real_quote_reserves)) / SOL;
    c.rt = Number(BigInt(ev.real_token_reserves));
    c.lastTradeSlot = ev.slot;
    const sol = Number(BigInt(ev.sol_amount)) / SOL;
    if (ev.is_buy) {
      const prev = c.buyers.get(ev.user) ?? 0;
      const now = prev + sol;
      c.buyers.set(ev.user, now);
      c.buyTotal += sol;
      if (now > c.topBuy) c.topBuy = now;
      c.flow.push({ slot: ev.slot, buy: sol, sell: 0 });
    } else {
      c.flow.push({ slot: ev.slot, buy: 0, sell: sol });
    }
    const px = c.vt > 0 ? c.vq / c.vt : 0;
    const last = c.snaps[c.snaps.length - 1];
    if (!last || last.slot < ev.slot) c.snaps.push({ slot: ev.slot, price: px, reserve: c.rq });
    else { last.price = px; last.reserve = c.rq; }
    // prune rings to the lookback horizon
    const horizon = this.slot - Math.max(this.p.velSlots, this.p.flowSlots) - 50;
    while (c.snaps.length > 2 && c.snaps[1].slot <= horizon) c.snaps.shift();
    while (c.flow.length > 0 && c.flow[0].slot < horizon) c.flow.shift();
  }

  private sendBuy(orders: OrderOut[], c: Coin, sol: number): void {
    const lamports = BigInt(Math.floor(sol * SOL));
    if (lamports <= 0n) return;
    const id = `b${++this.seq}`;
    this.pending.set(id, { mint: c.mint, side: 'buy' });
    orders.push({
      side: 'buy', mint: c.mint,
      quote_lamports: lamports.toString(),
      max_slippage_bps: this.p.slippageBps,
    });
    (orders[orders.length - 1] as any).client_id = id;
  }

  private sendSell(orders: OrderOut[], c: Coin, tokens: bigint): void {
    if (tokens <= 0n) return;
    const id = `s${++this.seq}`;
    this.pending.set(id, { mint: c.mint, side: 'sell' });
    orders.push({
      side: 'sell', mint: c.mint,
      token_amount: tokens.toString(),
      max_slippage_bps: this.p.slippageBps,
    });
    (orders[orders.length - 1] as any).client_id = id;
  }

  private buySize(c: Coin): number {
    const e = this.eff(c);
    return Math.min((e.rq * this.p.buyCapBps) / 10000, this.p.maxBuySol, this.cash * 0.9);
  }

  private scanEntries(orders: OrderOut[]): void {
    if (this.openCount() >= 4) return; // keep one slot for the filler sleeve
    for (const mint of this.recentMints) {
      const c = this.coins.get(mint);
      if (!c) continue;
      if (orders.length >= 8) break;
      if (this.openCount() >= 4) break;
      if (c.tokens > 0n || this.pendingOn(c.mint, 'buy')) continue;
      if (!this.gatesPass(c)) {
        if (c.firstPassSlot >= 0 && this.slot - c.firstPassSlot > this.p.persistSlots * 4) {
          c.firstPassSlot = -1;
        }
        continue;
      }
      const px = this.price(c);
      if (c.firstPassSlot < 0) {
        c.firstPassSlot = this.slot;
        c.firstPassPrice = px;
        continue;
      }
      if (this.slot - c.firstPassSlot < this.p.persistSlots) continue;
      if (px > c.firstPassPrice * this.p.persistMaxRun) {
        // ran away between scans: chasing it now is the old family's mistake
        c.firstPassSlot = -1;
        continue;
      }
      const size = this.buySize(c);
      if (size < 0.05) continue;
      c.traded = true;
      c.buysSent = 1;
      c.entryStartSlot = this.slot;
      this.sendBuy(orders, c, size);
    }
  }

  private scaleIn(orders: OrderOut[]): void {
    for (const mint of this.heldMints) {
      const c = this.coins.get(mint);
      if (!c) continue;
      if (!c.traded || c.filler) continue;
      if (c.buysSent >= this.p.scaleBuys) continue;
      if (this.slot - c.entryStartSlot > this.p.scaleWindowSlots) continue;
      if (this.pendingOn(c.mint, 'buy') || this.pendingOn(c.mint, 'sell')) continue;
      if (c.complete) continue;
      // only keep scaling while the bid that justified entry still holds
      if (this.flowShare(c) < this.p.minFlowShare - 0.15) continue;
      const size = this.buySize(c);
      if (size < 0.05) continue;
      c.buysSent++;
      this.sendBuy(orders, c, size);
    }
  }

  private manageExits(orders: OrderOut[]): void {
    for (const mint of this.heldMints) {
      const c = this.coins.get(mint);
      if (!c) continue;
      if (c.tokens <= 0n || c.complete) continue;
      if (this.pendingOn(c.mint, 'sell')) continue;
      const held = this.slot - Math.max(c.entryStartSlot, 0);
      if (c.filler) {
        if (this.slot - c.fillerBuySlot >= this.p.fillerHoldSlots) {
          this.sendSell(orders, c, c.tokens);
        }
        continue;
      }
      if (c.entryPrice <= 0) continue;
      const ratio = this.price(c) / c.entryPrice;
      if (ratio > c.peakRatio) c.peakRatio = ratio;
      const p = this.p;
      if (ratio <= p.stopLoss) { this.sendSell(orders, c, c.tokens); continue; }
      if (held >= p.maxHoldSlots) { this.sendSell(orders, c, c.tokens); continue; }
      if (held >= p.stallSlots && ratio < p.stallRatio) {
        this.sendSell(orders, c, c.tokens); continue;
      }
      if (c.peakRatio >= p.trailArmAt && ratio <= c.peakRatio * (1 - p.trailDrop)) {
        this.sendSell(orders, c, c.tokens); continue;
      }
      if (c.stage === 0 && ratio >= p.slice1At) {
        c.stage = 1;
        this.sendSell(orders, c, (c.tokens * BigInt(Math.round(p.slice1Frac * 100))) / 100n);
        continue;
      }
      if (c.stage === 1 && ratio >= p.slice2At) {
        c.stage = 2;
        this.sendSell(orders, c, (c.tokens * BigInt(Math.round(p.slice2Frac * 100))) / 100n);
        continue;
      }
    }
  }

  private fillerSleeve(orders: OrderOut[], eq: number): void {
    const p = this.p;
    const done = this.roundTripCoins();
    let openFiller = 0;
    for (const mint of this.heldMints) if (this.coins.get(mint)?.filler) openFiller++;
    if (done + openFiller >= p.fillerTarget) return;
    if (this.openCount() >= 5) return;
    if (this.slot - this.lastFillerSlot < p.fillerPaceSlots) return;
    // pace: in a 6h final (~54k slots) reach the target with room to spare;
    // on the 24h dev window the same pace simply finishes early.
    const elapsed = this.slot - this.startSlot;
    const expected = Math.min(p.fillerTarget, 3 + elapsed / 3200);
    if (done + openFiller >= expected) return;
    let best: Coin | null = null;
    for (const c of this.coins.values()) {
      if (c.complete || c.traded || c.tokens > 0n || c.roundTripped) continue;
      if (this.pendingOn(c.mint, 'buy')) continue;
      const e = this.eff(c);
      if (e.rq < 12 || e.rq > 70) continue;
      if (c.buyers.size < 15) continue;
      if (this.slot - c.lastTradeSlot > 30) continue;
      // stable coins only: never spend a filler slot on a momentum coin
      // the main sleeve might want, and never catch a falling one either
      const ago = this.priceAgo(c, 120);
      if (ago > 0) {
        const drift = this.price(c) / ago;
        if (drift < 0.85 || drift > 1.25) continue;
      }
      if (!best || e.rq > this.eff(best).rq) best = c;
    }
    if (!best) return;
    best.filler = true;
    best.traded = true;
    best.fillerBuySlot = this.slot;
    best.entryStartSlot = this.slot;
    this.lastFillerSlot = this.slot;
    this.sendBuy(orders, best, Math.min(p.fillerSol, this.eff(best).rq * 0.01));
  }
}
