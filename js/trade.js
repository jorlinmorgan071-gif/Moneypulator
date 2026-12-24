/**
 * MONEYPULATOR — Strategy, Portfolio, Risk Guardian, Paper Execution
 * Deterministic risk engine that can veto ANY model output (blueprint §8).
 */
'use strict';
window.MP = window.MP || {};

MP.Trade = (() => {
  const Sim = () => MP.Sim;
  const START_CASH = 100_000;

  // ---------- position sizing (8.3): risk budget / stop distance ----------
  function sizePosition(acct, sym, price, stopDist, vol) {
    const equity = acct.equityVal || acct.equity(pricesNow(acct)) || MP.Trade.START_CASH;
    const riskBudget = equity * acct.cfg.riskPerTrade;   // e.g. 0.5% of equity risk budget
    const stop = Math.max(stopDist, price * 0.02);      // at least 2% stop distance
    let qty = Math.floor(riskBudget / stop);
    if (!isFinite(qty) || qty < 0) qty = 0;
    // volatility scaling: high vol -> smaller size
    qty = Math.floor(qty / (1 + vol * 2));
    if (!isFinite(qty) || qty < 0) qty = 0;
    // liquidity cap: <= 1% of trailing dollar volume
    const f = MP.Quant.features(sym, acct.day);
    const liqCap = Math.floor((f.dollarVol * 0.01) / price) || 5;
    qty = Math.min(qty, liqCap);
    return Math.max(0, qty);
  }

  /** Current marks for equity valuation when equityVal is not yet cached. */
  function pricesNow(acct) {
    const p = {};
    for (const s in acct.positions) p[s] = acct.positions[s].lastMark || acct.positions[s].avg;
    return p;
  }

  // ---------- Risk Guardian (8.2/8.4): deterministic veto authority ----------
  const RiskGuardian = {
    id: 'risk-guardian-v1',
    /**
     * Evaluate a proposed order. Returns {approved, qty, reasons[]}.
     * The LLM can NEVER modify these checks (they run before any order exists).
     */
    evaluate(acct, sym, side, qty, price, forecast) {
      const reasons = [];
      let approved = true;
      const eq = acct.equityVal || MP.Trade.START_CASH;      // cached marked equity
      const cur = acct.positions[sym];
      const curQty = cur ? cur.qty : 0;

      // 1) data freshness/quality
      const qc = Sim().validateBar(sym, acct.day);
      if (!qc.ok) { approved = false; reasons.push(`data-quality:${qc.issues.join('+')}`); }

      const isExit = side === 'SELL';
      if (!isExit) {
        // 2) ensemble abstention (high uncertainty) => no NEW risk
        if (forecast && forecast.abstain) { approved = false; reasons.push('ensemble-abstain(disagreement/low-edge)'); }

        // 3) expected edge after costs — entries only
        if (forecast && Math.abs(forecast.aggregate) < 0.08) { approved = false; reasons.push('expected-edge-below-threshold'); }
      }

      // 4) per-position cap (existing + new notional)
      const notional = qty * price;
      const posNotional = (curQty + qty) * price;
      const cap = acct.cfg.maxPositionPct * eq;
      if (posNotional > cap) {
        const maxQty = Math.max(0, Math.floor(cap / price) - curQty);
        if (maxQty < 1) { approved = false; reasons.push('position-at-cap'); }
        else { qty = maxQty; reasons.push(`resized-to-position-cap(${qty})`); }
      }

      // 5) gross exposure cap (existing gross + new notional)
      const gross = acct.grossExposure() + notional;
      if (gross > acct.cfg.maxGrossPct * eq) {
        const headroom = Math.max(0, acct.cfg.maxGrossPct * eq - acct.grossExposure());
        const maxQty = Math.floor(headroom / price);
        if (maxQty < 1) { approved = false; reasons.push('gross-exposure-cap'); }
        else { qty = Math.min(qty, maxQty); reasons.push(`resized-to-gross-cap(${qty})`); }
      }

      // 6) available cash for buys (no leverage in the paper phase)
      if (side === 'BUY') {
        const affordable = Math.floor((acct.cash * 0.98 - acct.cfg.commission) / price);
        if (affordable < 1) { approved = false; reasons.push('insufficient-cash'); }
        else if (qty > affordable) { qty = affordable; reasons.push(`resized-to-cash(${qty})`); }
        // 7) sector concentration — entries only
        const a = Sim().asset(sym);
        const sectorNow = acct.sectorExposure(a.sector);
        if (sectorNow + qty * price > acct.cfg.maxSectorPct * eq) {
          approved = false; reasons.push(`sector-cap:${a.sector}`);
        }
      }

      // 8) daily loss limit / drawdown circuit breaker — pause NEW entries, never block exits
      if (!isExit) {
        const dd = acct.drawdownR();
        if (dd < -acct.cfg.maxDrawdownPct * 0.6) {
          approved = false; reasons.push('drawdown-circuit-breaker');
        }
        if (acct.dayPnL() < -acct.cfg.maxDailyLossPct * eq) {
          approved = false; reasons.push('daily-loss-limit');
        }
      }

      // 9) kill switch
      if (acct.killSwitch) { approved = false; reasons.push('kill-switch-active'); }

      // 10) order validity: price sanity + unique id assigned at execution
      if (!isFinite(price) || price <= 0 || qty < 1 || qty !== Math.floor(qty)) {
        approved = false; reasons.push('invalid-order');
      }

      return { approved, qty, reasons };
    },
  };

  // ---------- paper account + execution simulator (9.2) ----------
  class PaperAccount {
    constructor(cfg = {}) {
      this.cfg = Object.assign({
        riskPerTrade: 0.005,     // 0.5% equity risk budget per position
        maxPositionPct: 0.12,    // 12% per position
        maxGrossPct: 0.80,       // 80% gross exposure
        maxSectorPct: 0.35,      // 35% per sector
        maxDailyLossPct: 0.02,   // 2% daily loss limit
        maxDrawdownPct: 0.12,    // 12% peak drawdown limit
        commission: 1.0,         // per order
        slippageBps: 8,          // 8 bps effective spread+slippage
        latencyMs: 350,          // simulated order latency
      }, cfg);
      this.cash = START_CASH;
      this.positions = {};       // sym -> {qty, avg, realized}
      this.ledger = [];          // append-only decision ledger
      this.orders = [];
      this.equityCurve = [];
      this.peak = START_CASH;
      this.day = 0;
      this.killSwitch = false;
      this.orderSeq = 0;
      this.dayStartEquity = START_CASH;
      this.trades = [];
    }

    equity(prices) {
      let v = this.cash;
      for (const s in this.positions) v += this.positions[s].qty * (prices && prices[s] !== undefined ? prices[s] : (this.positions[s].lastMark || this.positions[s].avg));
      return v;
    }
    grossExposure() {
      // long-side notional at last known marks
      let g = 0;
      for (const s in this.positions) {
        const p = this.positions[s];
        g += p.qty * (p.lastMark || p.avg);
      }
      return g;
    }
    sectorExposure(sector) {
      let g = 0;
      for (const s in this.positions) {
        const a = Sim().asset(s);
        if (a && a.sector === sector) {
          const p = this.positions[s];
          g += p.qty * (p.lastMark || p.avg);
        }
      }
      return g;
    }
    drawdown() {
      const last = this.equityCurve.length ? this.equityCurve[this.equityCurve.length - 1].equity : (this.equityVal || START_CASH);
      return (last - this.peak) / this.peak;
    }
    /** Rolling drawdown over the trailing ~20 sessions (4 stride-marks) — regime-aware breaker
     *  that pauses entries during stress without deadlocking through the recovery. */
    drawdownR() {
      const c = this.equityCurve;
      if (c.length < 2) return 0;
      const seg = c.slice(Math.max(0, c.length - 4));
      const pk = Math.max(...seg.map(e => e.equity));
      return (c[c.length - 1].equity - pk) / pk;
    }
    dayPnL() { return (this.equityVal - this.dayStartEquity) || 0; }

    mark(prices, day) {
      this.equityVal = this.equity(prices);
      this.equityCurve.push({ day, equity: this.equityVal });
      if (this.equityVal > this.peak) this.peak = this.equityVal;
      for (const s in this.positions) if (prices[s]) this.positions[s].lastMark = prices[s];
    }

    /** Submit an order through the full pipeline: forecast -> guardian -> fill. */
    submit(sym, side, qty, forecast, reason) {
      const price = Sim().bar(sym, this.day).c;
      const g = RiskGuardian.evaluate(this, sym, side, qty, price, forecast);
      const oid = `O${String(++this.orderSeq).padStart(4, '0')}`;
      const rec = {
        id: oid, day: this.day, sym, side, qty, price,
        forecast: forecast ? { pUp: forecast.pUp, agg: forecast.aggregate, conf: forecast.confidence,
                              abstain: forecast.abstain, vol: forecast.vol, regime: forecast.regime } : null,
        guardian: { approved: g.approved, qty: g.qty, reasons: g.reasons },
        state: g.approved ? 'FILLED' : 'REJECTED',
        modelVersion: 'ensemble-v1', strategyVersion: 'strat-v1',
        reason: reason || 'signal',
      };
      if (!g.approved) { this.ledger.push(rec); return rec; }

      // --- execution simulation: commission + slippage, market-on-close fill
      const fillPx = price * (1 + (side === 'BUY' ? 1 : -1) * this.cfg.slippageBps / 10_000);
      const fee = this.cfg.commission;
      rec.fill = { px: fillPx, fee };
      if (side === 'BUY') {
        this.cash -= qty * fillPx + fee;
        const p = this.positions[sym] || { qty: 0, avg: 0, realized: 0 };
        p.avg = (p.avg * p.qty + qty * fillPx) / (p.qty + qty);
        p.qty += qty; this.positions[sym] = p;
      } else {
        const p = this.positions[sym];
        if (!p || p.qty < qty) { rec.state = 'REJECTED'; this.ledger.push(rec); return rec; }
        p.realized += qty * (fillPx - p.avg) - fee;
        this.cash += qty * fillPx - fee;
        p.qty -= qty;
        if (p.qty === 0) delete this.positions[sym]; else this.positions[sym] = p;
      }
      this.trades.push({ id: oid, day: this.day, sym, side, qty, px: fillPx, fee });
      this.ledger.push(rec);
      return rec;
    }

    /** Daily mark-to-market step. */
    step(day) {
      this.day = day;
      const prices = {};
      Sim().ASSETS.forEach(a => prices[a.sym] = Sim().bar(a.sym, day).c);
      this.equityVal = this.equity(prices);
      this.equityCurve.push({ day, equity: this.equityVal });
      if (this.equityVal > this.peak) this.peak = this.equityVal;
      for (const s in this.positions) if (prices[s]) this.positions[s].lastMark = prices[s];
      this.dayStartEquity = this.equityVal;
    }
    startDay(day) {
      this.day = day;
      const prices = {};
      Sim().ASSETS.forEach(a => prices[a.sym] = Sim().bar(a.sym, day).c);
      this.dayStartEquity = this.equity(prices);
      this.equityVal = this.equityVal || this.dayStartEquity;
    }

    /** Current open-position P&L snapshot for UI. */
    snapshot(prices) {
      const pos = Object.keys(this.positions).map(s => {
        const p = this.positions[s];
        const px = prices[s] || p.lastMark || p.avg;
        const pnl = p.qty * (px - p.avg);
        return { sym: s, qty: p.qty, avg: p.avg, px, pnl, pct: (px / p.avg - 1) };
      });
      return {
        cash: this.cash, positions: pos,
        equity: this.equity(prices),
        gross: pos.reduce((s, x) => s + x.qty * x.px, 0),
      };
    }
  }

  // ---------- strategy engine: converts ensemble outputs to orders (8.1) ----------
  class Strategy {
    constructor(acct) { this.acct = acct; this.name = 'ensemble-trend-v1'; }

    onDay(day) {
      const decisions = [];
      // 1) EXITS FIRST: hard stop, trailing stop (let winners run), or decisive negative signal
      for (const a of Sim().ASSETS) {
        const held = this.acct.positions[a.sym];
        if (!held || held.qty < 1) continue;
        const fc = MP.Quant.ensemble(a.sym, day);
        const price = Sim().bar(a.sym, day).c;
        const posPnl = price / held.avg - 1;
        // track running peak for the trailing stop
        held.peak = Math.max(held.peak || held.avg, price);
        const trail = price / held.peak - 1;
        if (posPnl <= -0.06 || trail <= -0.05) {
          const rec = this.acct.submit(a.sym, 'SELL', held.qty, fc, posPnl <= -0.06 ? 'stop-loss' : 'trailing-stop');
          decisions.push(rec);
          continue;
        }
        if (!fc.abstain && fc.aggregate < -0.12) {   // decisive negative signal
          const rec = this.acct.submit(a.sym, 'SELL', held.qty, fc, 'exit-signal');
          decisions.push(rec);
        }
      }
      // 2) then ENTRIES
      for (const a of Sim().ASSETS) {
        const fc = MP.Quant.ensemble(a.sym, day);
        if (fc.abstain) {
          // record the no-trade decision in the ledger (auditability)
          this.acct.ledger.push({
            id: `N${String(++this.acct.orderSeq).padStart(4, '0')}`, day,
            sym: a.sym, side: 'NONE', qty: 0,
            forecast: { pUp: fc.pUp, agg: fc.aggregate, conf: fc.confidence, abstain: true, vol: fc.vol, regime: fc.regime },
            guardian: { approved: false, qty: 0, reasons: ['ensemble-abstain'] }, state: 'NO-TRADE',
            modelVersion: 'ensemble-v1', strategyVersion: this.name, reason: 'no-edge',
          });
          continue;
        }
        if (fc.aggregate <= 0) continue;             // long-only paper phase
        const price = Sim().bar(a.sym, day).c;
        const stopDist = price * Math.max(0.02, fc.vol / Math.sqrt(252) * 1.5);
        const qty = sizePosition(this.acct, a.sym, price, stopDist, fc.vol);
        if (qty < 1) continue;
        const rec = this.acct.submit(a.sym, 'BUY', qty, fc, 'entry-signal');
        decisions.push(rec);
      }
      return decisions;
    }
  }

  return { PaperAccount, Strategy, RiskGuardian, sizePosition, START_CASH };
})();
