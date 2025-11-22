// Binance Futures 封装（增强：signed REST fallback + user data listenKey websocket）
// 功能：
// - 兼容 binance-futures-connector 多种导出形式（若安装则优先使用）
// - 提供 sendSignedRequest 进行 HMAC-SHA256 签名的 REST 请求（用于 fallback）
// - 提供 startUserDataStream / stopUserDataStream（listenKey 管理与 user data websocket）
// - 常用交易/查询封装：setLeverage, setHedgeMode, fetchTicker, fetchBalance, fetchPosition,
//   placeLimitOrder, placeMarketOrder, cancelOrder, fetchOpenOrders, usdToQty
// - emitter 会发出 'orderUpdate', 'accountUpdate', 'userData' 事件，供策略订阅

const axios = require('axios');
const WebSocket = require('ws');
const crypto = require('crypto');
const EventEmitter = require('events');
const cfg = require('./config');
const logger = require('./logger');

const emitter = new EventEmitter();
// 增加监听器上限，避免短期多次订阅触发警告（长期应保证只订阅一次）
if (typeof emitter.setMaxListeners === 'function') {
  emitter.setMaxListeners(50);
}

let client;
let listenKey = null;
let userWs = null;
let listenKeyKeepaliveTimer = null;
let listenKeyReconnectAttempts = 0;

let keepaliveIntervalMs = cfg.listenKeyKeepaliveMs || (30 * 60 * 1000);

// 兼容 require('binance-futures-connector') 的多种导出形式
let BinanceFuturesCtor = null;
try {
  const mod = require('binance-futures-connector');
  if (typeof mod === 'function') {
    BinanceFuturesCtor = mod;
  } else if (mod && typeof mod === 'object') {
    BinanceFuturesCtor = mod.Future || mod.BinanceFutures || mod.default || mod.Client || mod.Binance || null;
  }
} catch (err) {
  BinanceFuturesCtor = null;
}

// helper: REST base urls
function restBase() {
  return cfg.useTestnet ? 'https://testnet.binancefuture.com' : 'https://fapi.binance.com';
}
function wsBase() {
  return cfg.useTestnet ? 'wss://stream.binancefuture.com/ws' : 'wss://fstream.binance.com/ws';
}

// --- Signed REST helper (HMAC-SHA256) ---
async function sendSignedRequest(method, pathUrl, params = {}) {
  try {
    const apiKey = cfg.apiKey;
    const apiSecret = cfg.apiSecret;
    if (!apiKey || !apiSecret) throw new Error('Missing API key/secret for signed request');

    const timestamp = Date.now();
    const qsObj = { ...params, timestamp };
    const qs = new URLSearchParams(qsObj).toString();
    const signature = crypto.createHmac('sha256', apiSecret).update(qs).digest('hex');
    const fullQs = qs + `&signature=${signature}`;
    const url = `${restBase()}${pathUrl}?${fullQs}`;
    const headers = { 'X-MBX-APIKEY': apiKey };
    const opt = { method, url, headers, timeout: 10000 };
    const res = await axios(opt);
    return res.data;
  } catch (err) {
    const status = err.response && err.response.status;
    const data = err.response && err.response.data;
    const msg = `sendSignedRequest error ${status || ''} ${data ? JSON.stringify(data) : err.message}`;
    logger.error(msg);
    throw err;
  }
}

// initClient: 实例化 SDK 客户端（尽量兼容）
function initClient() {
  if (!BinanceFuturesCtor) {
    logger.warn('binance-futures-connector not usable; REST fallback will be used for signed endpoints.');
    client = null;
    return null;
  }
  try {
    client = new BinanceFuturesCtor({
      apiKey: cfg.apiKey,
      apiSecret: cfg.apiSecret,
      testnet: cfg.useTestnet
    });
    logger.info('Binance futures client initialized via binance-futures-connector (ctor)');
  } catch (err) {
    try {
      client = BinanceFuturesCtor({
        apiKey: cfg.apiKey,
        apiSecret: cfg.apiSecret,
        testnet: cfg.useTestnet
      });
      logger.info('Binance futures client initialized via binance-futures-connector (factory)');
    } catch (err2) {
      logger.warn('initClient: could not instantiate connector client, will use REST fallback. ' + (err2.message || JSON.stringify(err2)));
      client = null;
    }
  }
  return client;
}

// ========== user data stream (listenKey) ==========
async function createListenKey() {
  const url = `${restBase()}/fapi/v1/listenKey`;
  try {
    const res = await axios.post(url, null, { headers: { 'X-MBX-APIKEY': cfg.apiKey }, timeout: 10000 });
    if (res && res.data && res.data.listenKey) return res.data.listenKey;
    if (res && typeof res.data === 'string') return res.data;
    logger.error('createListenKey unexpected response: ' + JSON.stringify(res.data));
    return null;
  } catch (err) {
    logger.error('createListenKey error: ' + (err.response ? JSON.stringify(err.response.data) : err.message));
    throw err;
  }
}

async function keepAliveListenKey() {
  if (!listenKey) return;
  const url = `${restBase()}/fapi/v1/listenKey`;
  try {
    await axios.put(`${url}?listenKey=${encodeURIComponent(listenKey)}`, null, { headers: { 'X-MBX-APIKEY': cfg.apiKey }, timeout: 10000 });
    logger.debug && logger.debug('Refreshed listenKey');
    return true;
  } catch (err) {
    const status = err.response && err.response.status;
    const body = err.response && err.response.data;
    logger.error('keepAliveListenKey error: ' + (status || err.message) + ' ' + (body ? JSON.stringify(body) : ''));
    if ([400,401,403,404].includes(status)) {
      try {
        if (userWs) try { userWs.terminate(); } catch (e) {}
        listenKey = null;
        if (listenKeyKeepaliveTimer) { clearInterval(listenKeyKeepaliveTimer); listenKeyKeepaliveTimer = null; }
        setTimeout(startUserDataStream, 1000);
      } catch (e) { logger.error('recreate listenKey err:' + e.message); }
    }
    return false;
  }
}

async function startUserDataWsWithKey(key) {
  try {
    const url = `${wsBase()}/${key}`;
    if (userWs) try { userWs.terminate(); } catch (e) {}
    userWs = new WebSocket(url);

    userWs.on('open', () => {
      listenKeyReconnectAttempts = 0;
      logger.info('userData ws open');
      if (listenKeyKeepaliveTimer) clearInterval(listenKeyKeepaliveTimer);
      listenKeyKeepaliveTimer = setInterval(() => {
        keepAliveListenKey().catch(e => logger.error('keepAliveListenKey failed:' + (e && e.message)));
      }, keepaliveIntervalMs);
    });

    userWs.on('message', (msg) => {
      try {
        const data = JSON.parse(msg.toString());
        if (data && data.e === 'ORDER_TRADE_UPDATE') {
          emitter.emit('orderUpdate', data);
          logger.debug && logger.debug('orderUpdate event emitted');
        } else if (data && data.e === 'ACCOUNT_UPDATE') {
          emitter.emit('accountUpdate', data);
          logger.debug && logger.debug('accountUpdate event emitted');
        } else {
          emitter.emit('userData', data);
          logger.debug && logger.debug('userData event emitted');
        }
      } catch (err) {
        logger.error('userWs parse err: ' + (err.message || err));
      }
    });

    userWs.on('close', (code, reason) => {
      logger.warn('userData ws closed ' + code + ' ' + (reason && reason.toString()));
      if (listenKeyKeepaliveTimer) { clearInterval(listenKeyKeepaliveTimer); listenKeyKeepaliveTimer = null; }
      listenKey = null;
      listenKeyReconnectAttempts++;
      const backoff = Math.min(120000, 1000 * listenKeyReconnectAttempts + Math.floor(Math.random() * 3000));
      setTimeout(startUserDataStream, backoff);
    });

    userWs.on('error', (err) => {
      logger.error('userWs error: ' + (err.message || err));
      try { userWs.terminate(); } catch (e) {}
    });
    return emitter;
  } catch (err) {
    logger.error('startUserDataWsWithKey err: ' + (err.message || JSON.stringify(err)));
    throw err;
  }
}

/**
 * startUserDataStream
 * - create listenKey, open websocket, refresh listenKey periodically.
 * - returns emitter which emits: 'orderUpdate', 'accountUpdate', 'userData'
 */
async function startUserDataStream() {
  if (client && typeof client.startUserDataStream === 'function') {
    try {
      const libEmitter = await client.startUserDataStream();
      logger.info('startUserDataStream: using client library user data stream');
      if (libEmitter && typeof libEmitter.on === 'function') {
        libEmitter.on('orderUpdate', d => emitter.emit('orderUpdate', d));
        libEmitter.on('accountUpdate', d => emitter.emit('accountUpdate', d));
        libEmitter.on('userData', d => emitter.emit('userData', d));
        return emitter;
      }
    } catch (e) {
      logger.warn('client.startUserDataStream failed, falling back to REST/ws listenKey: ' + (e.message || e));
    }
  }

  try {
    listenKey = await createListenKey();
    if (!listenKey) throw new Error('createListenKey returned null');
    logger.info('Obtained listenKey for user data stream');
    await startUserDataWsWithKey(listenKey);
    return emitter;
  } catch (err) {
    logger.error('startUserDataStream err: ' + (err.message || JSON.stringify(err)));
    throw err;
  }
}

async function stopUserDataStream() {
  try {
    if (listenKeyKeepaliveTimer) { clearInterval(listenKeyKeepaliveTimer); listenKeyKeepaliveTimer = null; }
    if (listenKey) {
      const url = `${restBase()}/fapi/v1/listenKey`;
      await axios.delete(`${url}?listenKey=${encodeURIComponent(listenKey)}`, { headers: { 'X-MBX-APIKEY': cfg.apiKey }, timeout: 5000 }).catch(()=>{});
      listenKey = null;
    }
    if (userWs) {
      try { userWs.terminate(); } catch (e) {}
      userWs = null;
    }
    logger.info('User data stream stopped');
  } catch (err) {
    logger.error('stopUserDataStream err: ' + (err.message || JSON.stringify(err)));
  }
}

// ========== 以下为交易方法（使用 client 若可用，否则使用 signed REST fallback） ==========
async function setLeverage(symbol = cfg.symbol, leverage = cfg.leverage) {
  try {
    if (!client) initClient();
    if (client && typeof client.setLeverage === 'function') {
      return await client.setLeverage(symbol, leverage);
    }
    return await sendSignedRequest('POST', '/fapi/v1/leverage', { symbol, leverage });
  } catch (err) { logger.error('setLeverage error: ' + (err.message || JSON.stringify(err))); throw err; }
}

async function setHedgeMode(isHedge = true) {
  try {
    if (!client) initClient();
    if (client && typeof client.changePositionMode === 'function') {
      const res = await client.changePositionMode(isHedge);
      logger.info(`changePositionMode => ${isHedge ? 'HEDGE' : 'ONE-WAY'}`);
      return res;
    } else if (client && typeof client.setPositionMode === 'function') {
      const res = await client.setPositionMode(isHedge ? 'HEDGE' : 'ONE-WAY');
      logger.info(`setPositionMode => ${isHedge ? 'HEDGE' : 'ONE-WAY'}`);
      return res;
    } else {
      try {
        const res = await sendSignedRequest('POST', '/fapi/v1/positionSide/dual', { dualSidePosition: isHedge ? 'true' : 'false' });
        logger.info(`setHedgeMode REST => ${isHedge ? 'HEDGE' : 'ONE-WAY'}`);
        return res;
      } catch (restErr) {
        logger.error('setHedgeMode rest failed: ' + (restErr.response ? JSON.stringify(restErr.response.data) : (restErr.message || JSON.stringify(restErr))));
        throw restErr;
      }
    }
  } catch (err) {
    logger.error('setHedgeMode err: ' + (err.response ? JSON.stringify(err.response.data) : (err.message || JSON.stringify(err))));
    throw err;
  }
}

async function fetchTicker(symbol = cfg.symbol) {
  try {
    if (!client) initClient();
    if (client && typeof client.getTicker === 'function') {
      const t = await client.getTicker(symbol);
      return { price: parseFloat(t.askPrice || t.price || t.lastPrice || t.ask || t.bid) };
    }
    const res = await axios.get(`${restBase()}/fapi/v1/ticker/price`, { params: { symbol }, timeout: 10000 });
    return { price: parseFloat(res.data.price) };
  } catch (err) { logger.error('fetchTicker err: ' + (err.message || JSON.stringify(err))); throw err; }
}

async function fetchBalance() {
  try {
    if (!client) initClient();
    if (client && typeof client.getBalance === 'function') {
      const res = await client.getBalance();
      const usdt = res.find(b => b.asset === 'USDT');
      return usdt ? parseFloat(usdt.balance) : null;
    }
    const data = await sendSignedRequest('GET', '/fapi/v2/balance', {});
    const usdt = (data || []).find(b => b.asset === 'USDT');
    return usdt ? parseFloat(usdt.balance) : null;
  } catch (err) { logger.error('fetchBalance err: ' + (err.response ? JSON.stringify(err.response.data) : err.message)); throw err; }
}

async function fetchPosition(symbol = cfg.symbol) {
  try {
    if (!client) initClient();
    if (client && typeof client.getPositions === 'function') {
      const positions = await client.getPositions();
      const p = positions.find(x => x.symbol === symbol);
      if (!p) return null;
      return {
        positionAmt: parseFloat(p.positionAmt || 0),
        entryPrice: parseFloat(p.entryPrice || p.entry || p.avgEntryPrice || 0),
        unrealizedProfit: parseFloat(p.unrealizedProfit || p.unRealizedProfit || 0),
        side: parseFloat(p.positionAmt || 0) === 0 ? 'NONE' : (parseFloat(p.positionAmt) > 0 ? 'LONG' : 'SHORT')
      };
    }
    const res = await sendSignedRequest('GET', '/fapi/v2/positionRisk', {});
    const p = (res || []).find(x => x.symbol === symbol);
    if (!p) return null;
    return {
      positionAmt: parseFloat(p.positionAmt || 0),
      entryPrice: parseFloat(p.entryPrice || 0),
      unrealizedProfit: parseFloat(p.unRealizedProfit || p.unrealizedProfit || 0),
      side: parseFloat(p.positionAmt || 0) === 0 ? 'NONE' : (parseFloat(p.positionAmt) > 0 ? 'LONG' : 'SHORT')
    };
  } catch (err) { logger.error('fetchPosition err: ' + (err.response ? JSON.stringify(err.response.data) : err.message)); throw err; }
}

async function placeLimitOrder(symbol, side, quantity, price, opts = {}) {
  try {
    if (!client) initClient();
    logger.info(`placeLimitOrder intent: ${side} ${quantity}@${price}`);
    if (client && typeof client.newOrder === 'function') {
      return await client.newOrder({ symbol, side, type: 'LIMIT', quantity: quantity.toString(), price: price.toString(), timeInForce: 'GTC', ...opts });
    }
    return await sendSignedRequest('POST', '/fapi/v1/order', { symbol, side, type: 'LIMIT', quantity: quantity.toString(), price: price.toString(), timeInForce: 'GTC', ...opts });
  } catch (err) { logger.error(`placeLimitOrder err: ${err.response ? JSON.stringify(err.response.data) : (err.message || JSON.stringify(err))}`); throw err; }
}

async function placeMarketOrder(symbol, side, quantity, opts = {}) {
  try {
    if (!client) initClient();
    logger.info(`placeMarketOrder intent: ${side} ${quantity}`);
    if (client && typeof client.newOrder === 'function') {
      return await client.newOrder({ symbol, side, type: 'MARKET', quantity: quantity.toString(), ...opts });
    }
    return await sendSignedRequest('POST', '/fapi/v1/order', { symbol, side, type: 'MARKET', quantity: quantity.toString(), ...opts });
  } catch (err) { logger.error(`placeMarketOrder err: ${err.response ? JSON.stringify(err.response.data) : (err.message || JSON.stringify(err))}`); throw err; }
}

async function cancelOrder(symbol, orderId) {
  try {
    if (!client) initClient();
    if (client && typeof client.cancelOrder === 'function') {
      return await client.cancelOrder({ symbol, orderId });
    }
    return await sendSignedRequest('DELETE', '/fapi/v1/order', { symbol, orderId });
  } catch (err) { logger.error('cancelOrder err: ' + (err.response ? JSON.stringify(err.response.data) : (err.message || JSON.stringify(err)))); throw err; }
}

async function fetchOpenOrders(symbol = cfg.symbol) {
  try {
    if (!client) initClient();
    if (client && typeof client.getOpenOrders === 'function') {
      return await client.getOpenOrders(symbol);
    }
    const data = await sendSignedRequest('GET', '/fapi/v1/openOrders', { symbol });
    return data;
  } catch (err) { logger.error('fetchOpenOrders err: ' + (err.response ? JSON.stringify(err.response.data) : err.message)); throw err; }
}

function usdToQty(usdSize, price) {
  const qty = usdSize / price;
  const step = cfg.symbolLotSize.stepSize || 0.0001;
  const minQty = cfg.symbolLotSize.minQty || 0.001;
  const rounded = Math.floor(qty / step) * step;
  return Math.max(rounded, minQty);
}

module.exports = {
  initClient,
  startUserDataStream,
  stopUserDataStream,
  setLeverage,
  setHedgeMode,
  fetchTicker,
  fetchBalance,
  fetchPosition,
  placeLimitOrder,
  placeMarketOrder,
  cancelOrder,
  fetchOpenOrders,
  usdToQty,
  emitter
};