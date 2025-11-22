/**
 * Strategy (full replacement) - Grid + Safety orders + Scalp TP + Global stop loss
 *
 * Notes:
 * - This is a defensive, drop-in replacement for the original strategy module you provided.  
 * - It preserves your original behavior but adds:
 *   * Defensive initialization of state arrays/fields
 *   * Idempotent user-data subscription (no duplicate listeners)
 *   * Guards around exch.estimateOrderImpact and exch.roundPrice (fallbacks)
 *   * Qty/price rounding via exchange helpers (if available) or cfg precision
 *   * Caps on martingale multiplier explosion
 *   * History trimming to avoid unbounded state growth
 *   * More robust error handling and logging
 *
 * Before using on real funds: run with USE_TESTNET=true or DRY_RUN and VERBOSE logging.
 */

const cfg = require('./config');
const exch = require('./exchange');
const stateStore = require('./state');
const logger = require('./logger');

let state = stateStore.loadState();

// Ensure core structures and meta exist (defensive init)
state.meta = state.meta || {};
state.grids = state.grids || [];
state.safetyOrders = state.safetyOrders || [];
state.history = state.history || [];
state.meta.paused = typeof state.meta.paused === 'boolean' ? state.meta.paused : (cfg.defaultPaused || false);
state.meta.gridInitialized = typeof state.meta.gridInitialized === 'boolean' ? state.meta.gridInitialized : false;
state.meta.startingBalance = Number(state.meta.startingBalance || cfg.startingCapitalUSD || 0);
state.meta.currentBalance = Number(state.meta.currentBalance || state.meta.startingBalance || cfg.startingCapitalUSD || 0);
state.meta.realizedPnl = Number(state.meta.realizedPnl || 0);
state.meta.committedNotional = Number(state.meta.committedNotional || 0);
state.meta.maxSingleOrderUsd = Number(state.meta.maxSingleOrderUsd || Math.min((cfg.startingCapitalUSD || 0) * 0.12, cfg.maxUsdtRisk || (cfg.startingCapitalUSD || 0) * 0.2));
state.meta.totalRiskUsedUsd = Number(state.meta.totalRiskUsedUsd || 0);

stateStore.saveState(state);

// Helper: trim history
function pushHistory(entry) {
  state.history = state.history || [];
  state.history.push(entry);
  if (state.history.length > (cfg.historyMax || 5000)) state.history.shift();
}

// sleep util
function sleep(ms) { return new Promise(res => setTimeout(res, ms)); }

// ---------- Subscription (idempotent) ----------
let _userDataSubscribed = false;
function subscribeToUserData() {
  if (_userDataSubscribed) return;
  const emitter = exch.emitter;
  if (!emitter) {
    logger.warn('exchange.emitter not found, user data events unavailable');
    return;
  }

  try {
    if (typeof emitter.setMaxListeners === 'function') emitter.setMaxListeners(50);
  } catch (e) { /* ignore */ }

  emitter.on('orderUpdate', async (d) => {
    try { await handleOrderUpdate(d); } catch (err) { logger.error('handleOrderUpdate err: ' + (err && (err.stack || err.message) || err)); }
  });

  emitter.on('accountUpdate', async (d) => {
    try { await handleAccountUpdate(d); } catch (err) { logger.error('handleAccountUpdate err: ' + (err && (err.stack || err.message) || err)); }
  });

  emitter.on('userData', (d) => {
    try { pushHistory({ t: Date.now(), event: d && d.e ? d.e : 'userData', raw: d }); stateStore.saveState(state); } catch (e) {}
  });

  _userDataSubscribed = true;
  logger.info('Subscribed to user data events');
}

// ---------- Helpers for exchange compatibility ----------
// safe estimateImpact: fallback to conservative estimates if exchange doesn't provide
function estimateImpactSafe(qty, price, taker = false) {
  try {
    if (typeof exch.estimateOrderImpact === 'function') {
      const est = exch.estimateOrderImpact(qty, price, taker);
      if (est && typeof est.notional === 'number') return est;
    }
  } catch (e) {
    logger.warn('estimateOrderImpact error, using fallback: ' + (e && e.message));
  }
  // fallback conservative estimate
  const notional = Number(qty) * Number(price);
  const feePct = Number(cfg.makerFeePct || cfg.feePct || 0.0002);
  const slippagePct = Number(cfg.estimatedSlippagePct || 0.001);
  const funding8hPct = Number(cfg.estFunding8hPct || 0);
  return {
    notional,
    feeUsd: notional * feePct,
    slippageUsd: notional * slippagePct,
    fundingUsdPer8h: notional * funding8hPct
  };
}

// safe price rounding
function roundPriceSafe(symbol, price) {
  try {
    if (typeof exch.roundPrice === 'function') return exch.roundPrice(symbol, price);
    if (cfg.pricePrecision !== undefined) return Number(Number(price).toFixed(cfg.pricePrecision));
    return Number(Number(price).toFixed(2));
  } catch (e) {
    return Number(Number(price).toFixed(cfg.pricePrecision || 2));
  }
}

// ---------- Account update & global stop loss ----------
async function handleAccountUpdate(d) {
  try {
    if (!d || !d.a || !d.a.B) return;
    const balances = d.a.B;
    if (!Array.isArray(balances)) return;
    const usdt = balances.find(b => (b.a || b.asset || '').toString().toUpperCase() === 'USDT');
    if (!usdt) return;
    const walletBalance = parseFloat(usdt.wb || usdt.cw || usdt.b || usdt.balance || NaN);
    if (!isNaN(walletBalance)) {
      const prev = state.meta.currentBalance || state.meta.startingBalance || cfg.startingCapitalUSD;
      state.meta.currentBalance = walletBalance;
      state.meta.realizedPnl = walletBalance - state.meta.startingBalance;
      pushHistory({ t: Date.now(), type: 'accountUpdate', walletBalance, realizedPnl: state.meta.realizedPnl });
      stateStore.saveState(state);
      logger.info(`Account update: walletBalance=${walletBalance}, realizedPnl=${state.meta.realizedPnl.toFixed(4)}`);
      await checkGlobalStopLoss();
    }
  } catch (err) {
    logger.error('handleAccountUpdate parse err: ' + (err && err.message));
  }
}

async function checkGlobalStopLoss() {
  try {
    const start = Number(state.meta.startingBalance || cfg.startingCapitalUSD || 0);
    const now = Number(state.meta.currentBalance || start);
    if (!start || start <= 0) return;
    const loss = Math.max(0, start - now);
    const lossPct = (loss / start) * 100;
    if (lossPct >= Number(cfg.globalStopLossPct || 0)) {
      logger.error(`GLOBAL STOP LOSS TRIGGERED: loss ${loss.toFixed(4)} USDT (${lossPct.toFixed(2)}%) >= ${cfg.globalStopLossPct}%`);
      await emergencyLiquidationAndPause();
    }
  } catch (err) {
    logger.error('checkGlobalStopLoss err: ' + (err && err.message));
  }
}

// emergency liquidation: cancel open orders and market-close positions safely
async function emergencyLiquidationAndPause() {
  try {
    state.meta.paused = true;
    stateStore.saveState(state);

    // cancel open orders
    const openOrders = await exch.fetchOpenOrders(cfg.symbol).catch(e => {
      logger.warn('fetchOpenOrders during emergency failed: ' + (e && e.message));
      return [];
    });
    for (const o of (openOrders || [])) {
      const oid = o.orderId || o.i || o.orderIdStr || o.clientOrderId || o.id;
      try { if (oid) await exch.cancelOrder(cfg.symbol, oid); } catch (err) { logger.warn('cancelOrder during emergency err: ' + (err && err.message)); }
      await sleep(120);
    }

    // fetch position and market close if any
    const pos = await exch.fetchPosition(cfg.symbol).catch(e => { logger.warn('fetchPosition during emergency err: ' + (e && e.message)); return null; });
    if (pos && pos.positionAmt && Number(pos.positionAmt) !== 0) {
      const amt = Math.abs(Number(pos.positionAmt));
      const side = Number(pos.positionAmt) > 0 ? 'SELL' : 'BUY';
      try {
        await exch.placeMarketOrder(cfg.symbol, side, amt);
        logger.info(`Market close executed: ${side} ${amt}`);
      } catch (err) {
        logger.error('Market close err: ' + (err && err.message));
      }
      // optionally wait and re-check
      await sleep(500);
    }

    logger.warn('Strategy paused after emergency liquidation. Manual intervention required to resume.');
    pushHistory({ t: Date.now(), type: 'emergencyLiquidation' });
    stateStore.saveState(state);
  } catch (err) {
    logger.error('emergencyLiquidationAndPause err: ' + (err && err.message));
  }
}

// ---------- Order update handling ----------
async function handleOrderUpdate(d) {
  try {
    if (!d || !d.o) return;
    const o = d.o;
    // normalize fields (support multiple payload shapes)
    const orderId = o.i || o.orderId || o.clientOrderId || o.c || null;
    const status = (o.X || o.x || o.status || '').toString();
    const side = (o.S || o.side || '').toString();
    const lastFilledQty = parseFloat(o.l || o.executedQty || o.filledQty || 0);
    const lastFilledPrice = parseFloat(o.L || o.avgPrice || o.p || o.price || 0);
    const origQty = parseFloat(o.q || o.origQty || 0);
    if (!orderId) {
      pushHistory({ t: Date.now(), type: 'orderUpdate', raw: o });
      stateStore.saveState(state);
    }

    if (status === 'FILLED' || (status === 'PARTIALLY_FILLED' && lastFilledQty > 0)) {
      // find matching grid or safety order
      let found = null;
      let kind = 'grid';
      found = (state.grids || []).find(g => String(g.orderId) === String(orderId) || String(g.orderId) === String(o.c));
      if (!found) {
        found = (state.safetyOrders || []).find(s => String(s.orderId) === String(orderId) || String(s.orderId) === String(o.c));
        kind = found ? 'safety' : 'grid';
      }

      const fillRecord = { orderId, symbol: o.s, side, qty: lastFilledQty, price: lastFilledPrice, time: new Date().toISOString(), kind };
      pushHistory({ t: Date.now(), type: 'fill', data: fillRecord });
      stateStore.saveState(state);
      logger.info(`Order filled event: ${kind} ${side} ${lastFilledQty}@${lastFilledPrice} (orderId=${orderId})`);

      if (found) {
        found.status = 'filled';
        found.filledAt = new Date().toISOString();
        found.filledQty = (found.filledQty || 0) + lastFilledQty;
        stateStore.saveState(state);
      }

      if (kind === 'grid') {
        await onGridFill({ orderId, side, price: lastFilledPrice, qty: lastFilledQty, level: found ? found.level : 0 });
      } else {
        await onSafetyFill({ orderId, side, price: lastFilledPrice, qty: lastFilledQty, level: found ? found.level : 0, originPrice: found ? found.originPrice : null });
      }
    }
  } catch (err) {
    logger.error('handleOrderUpdate err: ' + (err && err.message));
  }
}

// ---------- onGridFill / onSafetyFill ----------
async function onGridFill(gridOrder) {
  try {
    logger.info(`onGridFill: ${JSON.stringify(gridOrder)}`);
    const qty = Number(gridOrder.qty);
    const price = Number(gridOrder.price);
    const side = gridOrder.side;

    const est = estimateImpactSafe(qty, price, false);
    const overheadUsd = (est.feeUsd || 0) + (est.slippageUsd || 0) + (est.fundingUsdPer8h || 0);
    const requiredPct = est.notional ? (overheadUsd / Math.max(1, est.notional)) * 100 : 0;
    const scalpPctMin = Number(cfg.scalpTPpct || 0.25);
    const dynamicScalpPct = Math.max(scalpPctMin, requiredPct * 1.2 + 0.02);

    if (side === 'BUY') {
      const rawTp = price * (1 + dynamicScalpPct / 100);
      const tpPrice = roundPriceSafe(cfg.symbol, rawTp);
      const tpQty = qty;
      try { await placeLimitOrderWithChecks('SELL', tpQty, tpPrice, 'scalp', price); logger.info(`Placed scalp TP SELL ${tpQty}@${tpPrice}`); } catch (err) { logger.error('place scalp TP err: ' + (err && err.message)); }
    } else {
      const rawTp = price * (1 - dynamicScalpPct / 100);
      const tpPrice = roundPriceSafe(cfg.symbol, rawTp);
      const tpQty = qty;
      try { await placeLimitOrderWithChecks('BUY', tpQty, tpPrice, 'scalp', price); logger.info(`Placed scalp TP BUY ${tpQty}@${tpPrice}`); } catch (err) { logger.error('place scalp TP err: ' + (err && err.message)); }
    }

    await createSafetyOrdersIfAllowed(side, price, gridOrder.level || 1);
  } catch (err) {
    logger.error('onGridFill err: ' + (err && err.message));
  }
}

async function onSafetyFill(safetyOrder) {
  try {
    logger.info(`onSafetyFill: ${JSON.stringify(safetyOrder)}`);
    const qty = Number(safetyOrder.qty);
    const price = Number(safetyOrder.price);
    const side = safetyOrder.side;

    const est = estimateImpactSafe(qty, price, false);
    const overheadUsd = (est.feeUsd || 0) + (est.slippageUsd || 0) + (est.fundingUsdPer8h || 0);
    const requiredPct = est.notional ? (overheadUsd / Math.max(1, est.notional)) * 100 : 0;
    const dynamicScalpPct = Math.max(Number(cfg.scalpTPpct || 0.25), requiredPct * 1.2 + 0.02);

    if (side === 'BUY') {
      const tpPrice = roundPriceSafe(cfg.symbol, price * (1 + dynamicScalpPct / 100));
      await placeLimitOrderWithChecks('SELL', qty, tpPrice, 'safety_scalp', price);
      logger.info(`Placed safety scalp SELL ${qty}@${tpPrice}`);
    } else {
      const tpPrice = roundPriceSafe(cfg.symbol, price * (1 - dynamicScalpPct / 100));
      await placeLimitOrderWithChecks('BUY', qty, tpPrice, 'safety_scalp', price);
      logger.info(`Placed safety scalp BUY ${qty}@${tpPrice}`);
    }
  } catch (err) {
    logger.error('onSafetyFill err: ' + (err && err.message));
  }
}

// ---------- createSafetyOrdersIfAllowed ----------
async function createSafetyOrdersIfAllowed(side, lastFillPrice, originLevel) {
  try {
    state.safetyOrders = state.safetyOrders || [];
    const existing = (state.safetyOrders || []).filter(s => s.originPrice === lastFillPrice && s.side === side && s.status === 'open');
    if (existing.length > 0) return;

    for (let i = 1; i <= Number(cfg.maxMartinLevels || cfg.maxMartingaleLevels || 4); i++) {
      const rawMult = Math.pow(Number(cfg.martingaleMultiplier || cfg.martingale || 1.8), i);
      const mult = Math.min(rawMult, Number(cfg.maxMartingaleMultiplierCap || 10));
      let usdSize = Number(cfg.baseOrderUSD || cfg.usdPerTrade || 10) * mult;

      // dynamic reduction on drawdown
      const drawdownPct = Math.max(0, (state.meta.startingBalance - state.meta.currentBalance) / Math.max(1, state.meta.startingBalance));
      if (drawdownPct > 0.05) usdSize = usdSize * Math.max(0.3, 1 - drawdownPct);

      const perOrderMax = state.meta.maxSingleOrderUsd || Math.min((cfg.startingCapitalUSD || 0) * 0.12, cfg.maxUsdtRisk || (cfg.startingCapitalUSD || 0) * 0.2);
      if (usdSize > perOrderMax) usdSize = perOrderMax;

      const pct = (Number(cfg.gridStepPct || cfg.gridStep || 0.5) * i * (originLevel || 1)) / 100.0;
      const price = side === 'BUY' ? roundPriceSafe(cfg.symbol, lastFillPrice * (1 - pct)) : roundPriceSafe(cfg.symbol, lastFillPrice * (1 + pct));

      const qty = (typeof exch.usdToQty === 'function') ? exch.usdToQty(usdSize, price) : Math.max( (usdSize / price), (cfg.minQty || 0.001) );
      const est = estimateImpactSafe(qty, price, false);

      if ((est.notional || 0) > perOrderMax) {
        logger.warn(`Skip safety order level ${i}: est.notional ${(est.notional||0).toFixed(4)} > perOrderMax ${perOrderMax}`);
        continue;
      }
      const costRatio = ((est.feeUsd || 0) + (est.slippageUsd || 0)) / Math.max(1, est.notional || 1);
      if (costRatio > 0.02) {
        logger.warn(`Skip safety order level ${i}: high costRatio ${(costRatio*100).toFixed(3)}%`);
        continue;
      }
      const projectedTotalRisk = (state.meta.totalRiskUsedUsd || 0) + (est.notional || 0);
      if (cfg.maxUsdtRisk && projectedTotalRisk > Number(cfg.maxUsdtRisk)) {
        logger.warn(`Skip safety order level ${i}: projectedTotalRisk ${(projectedTotalRisk||0).toFixed(4)} > maxUsdtRisk ${cfg.maxUsdtRisk}`);
        continue;
      }

      try {
        const res = await placeLimitOrderWithChecks(side, qty, price, 'safety', lastFillPrice, i);
        if (res) {
          state.safetyOrders.push({
            side, price, qty,
            orderId: res.orderId || res.orderIdStr || res.clientOrderId || res.id || null,
            status: 'open',
            originPrice: lastFillPrice,
            level: i
          });
          state.meta.totalRiskUsedUsd = (state.meta.totalRiskUsedUsd || 0) + (est.notional || 0);
          stateStore.saveState(state);
          logger.info(`Placed safety ${side} ${qty}@${price} (level ${i}, usd ${(est.notional||0).toFixed(2)})`);
        }
      } catch (err) {
        logger.error('create safety order err: ' + (err && err.message));
      }
      await sleep(150);
    }
  } catch (err) {
    logger.error('createSafetyOrdersIfAllowed err: ' + (err && err.message));
  }
}

// ---------- placeLimitOrderWithChecks ----------
async function placeLimitOrderWithChecks(side, qty, price, tag = 'manual', originPrice = null, level = 0) {
  try {
    const est = estimateImpactSafe(qty, price, false);
    const notionalUsd = est.notional || (qty * price);

    const perOrderMax = state.meta.maxSingleOrderUsd || Math.min((cfg.startingCapitalUSD || 0) * 0.12, cfg.maxUsdtRisk || (cfg.startingCapitalUSD || 0) * 0.2);
    if (notionalUsd > perOrderMax) {
      logger.warn(`Reject order ${tag}: notional ${notionalUsd.toFixed(4)} > perOrderMax ${perOrderMax}`);
      return null;
    }

    const projectedRisk = (state.meta.totalRiskUsedUsd || 0) + notionalUsd;
    if (cfg.maxUsdtRisk && projectedRisk > Number(cfg.maxUsdtRisk)) {
      logger.warn(`Reject order ${tag}: projectedRisk ${projectedRisk.toFixed(4)} > cfg.maxUsdtRisk ${cfg.maxUsdtRisk}`);
      return null;
    }

    const overheadRatio = ((est.feeUsd || 0) + (est.slippageUsd || 0) + (est.fundingUsdPer8h || 0)) / Math.max(1, est.notional || 1);
    if (overheadRatio > 0.025) {
      logger.warn(`Reject order ${tag}: overheadRatio ${(overheadRatio*100).toFixed(3)}% too high`);
      return null;
    }

    // Use exchange price rounding and lot rounding if available
    const finalPrice = roundPriceSafe(cfg.symbol, price);
    const finalQty = (typeof exch.lotRound === 'function') ? exch.lotRound(cfg.symbol, qty) : qty;

    const res = await exch.placeLimitOrder(cfg.symbol, side, finalQty, finalPrice, { newOrderRespType: 'ACK' });
    // update risk tracking
    state.meta.totalRiskUsedUsd = (state.meta.totalRiskUsedUsd || 0) + (est.notional || 0);
    state.meta.committedNotional = (state.meta.committedNotional || 0) + (est.notional || 0);
    pushHistory({ t: Date.now(), type: 'orderPlaced', tag, side, qty: finalQty, price: finalPrice, notional: est.notional || 0 });
    stateStore.saveState(state);
    return res;
  } catch (err) {
    logger.error('placeLimitOrderWithChecks err: ' + (err && (err.response ? JSON.stringify(err.response.data) : err.message)));
    return null;
  }
}

// ---------- initGridIfNeeded ----------
async function initGridIfNeeded() {
  if (state.meta.gridInitialized) return;
  try {
    const ticker = await exch.fetchTicker(cfg.symbol);
    const center = ticker && ticker.price ? Number(ticker.price) : null;
    if (!center) {
      logger.warn('initGridIfNeeded: cannot fetch center price');
      return;
    }
    const up = [], down = [];
    for (let i = 1; i <= Number(cfg.gridUpDown || 4); i++) {
      const pct = Number(cfg.gridStepPct || 0.5) * i / 100.0;
      up.push(center * (1 + pct));
      down.push(center * (1 - pct));
    }
    up.sort((a,b)=>a-b);
    down.sort((a,b)=>a-b).reverse();

    const created = [];
    for (let i = 0; i < down.length; i++) {
      const price = roundPriceSafe(cfg.symbol, down[i]);
      const usdSize = Number(cfg.baseOrderUSD || 10);
      const qty = (typeof exch.usdToQty === 'function') ? exch.usdToQty(usdSize, price) : (usdSize / price);
      const res = await placeLimitOrderWithChecks('BUY', qty, price, 'grid', center, i+1);
      if (res) created.push({ side: 'BUY', price, qty, orderId: res.orderId || res.clientOrderId || null, level: i+1, status: 'open' });
      await sleep(120);
    }
    for (let i = 0; i < up.length; i++) {
      const price = roundPriceSafe(cfg.symbol, up[i]);
      const usdSize = Number(cfg.baseOrderUSD || 10);
      const qty = (typeof exch.usdToQty === 'function') ? exch.usdToQty(usdSize, price) : (usdSize / price);
      const res = await placeLimitOrderWithChecks('SELL', qty, price, 'grid', center, i+1);
      if (res) created.push({ side: 'SELL', price, qty, orderId: res.orderId || res.clientOrderId || null, level: i+1, status: 'open' });
      await sleep(120);
    }

    state.grids = created;
    state.meta.gridInitialized = true;
    state.meta.centerPrice = center;
    stateStore.saveState(state);
    logger.info(`Grid initialized around ${center}, created ${created.length} orders`);
  } catch (err) {
    logger.error('initGridIfNeeded err: ' + (err && err.message));
  }
}

// ---------- reconcileOpenOrders ----------
async function reconcileOpenOrders() {
  try {
    const open = await exch.fetchOpenOrders(cfg.symbol);
    logger.info(`Reconcile found ${Array.isArray(open) ? open.length : 0} open orders`);
    state.meta.openOrders = open || [];
    stateStore.saveState(state);
    return open;
  } catch (err) {
    logger.error('reconcileOpenOrders err: ' + (err && err.message));
  }
}

// ---------- runOnce (entry point) ----------
async function runOnce() {
  try {
    if (state.meta.paused) {
      logger.warn('Strategy is paused. runOnce will skip actions.');
      return;
    }
    subscribeToUserData();
    await initGridIfNeeded();
    await reconcileOpenOrders();
    const bal = await exch.fetchBalance().catch(e => { logger.warn('fetchBalance in runOnce err: ' + (e && e.message)); return null; });
    if (bal !== null) { state.meta.currentBalance = bal; stateStore.saveState(state); }
  } catch (err) {
    logger.error('runOnce err: ' + (err && err.message));
  }
}

// ---------- control helpers ----------
async function resetState() {
  state = {
    createdAt: new Date().toISOString(),
    grids: [],
    safetyOrders: [],
    history: [],
    meta: {
      paused: false,
      gridInitialized: false,
      startingBalance: cfg.startingCapitalUSD,
      currentBalance: cfg.startingCapitalUSD,
      realizedPnl: 0,
      committedNotional: 0,
      totalRiskUsedUsd: 0,
      maxSingleOrderUsd: Math.min((cfg.startingCapitalUSD || 0) * 0.12, cfg.maxUsdtRisk || (cfg.startingCapitalUSD || 0) * 0.2)
    }
  };
  stateStore.saveState(state);
  logger.info('State has been reset');
}

module.exports = {
  runOnce,
  resetState,
  emergencyLiquidationAndPause
};