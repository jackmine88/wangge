// 基本配置与从环境变量读取，全部使用 process.env，可按需扩展
require('dotenv').config();

const cfg = {
  // API
  apiKey: process.env.BINANCE_API_KEY,
  apiSecret: process.env.BINANCE_API_SECRET,
  useTestnet: (process.env.USE_TESTNET || 'false').toLowerCase() === 'true',

  // 交易对与杠杆
  symbol: process.env.SYMBOL || 'ETHUSDT',
  leverage: parseInt(process.env.LEVERAGE || '5', 10), // 5x 更保守

  // 资金与下单尺寸（以 USD 计）
  startingCapitalUSD: parseFloat(process.env.STARTING_CAPITAL_USD || '1000'), // 起始资金 1000 USDT
  baseOrderUSD: parseFloat(process.env.BASE_ORDER_USD || '10'), // 初始每单美元（更保守）
  maxUsdtRisk: parseFloat(process.env.MAX_USDT_RISK || '400'), // 最大投入风险（示例）

  // 网格与马丁
  gridUpDown: parseInt(process.env.GRID_UP_DOWN || '4', 10), // 两侧各 4 个
  gridStepPct: parseFloat(process.env.GRID_STEP_PCT || '0.6'), // 网格间距 0.6%
  martingaleMultiplier: parseFloat(process.env.MARTINGALE_MULTIPLIER || '1.6'),
  maxMartinLevels: parseInt(process.env.MAX_MARTIN_LEVELS || '3', 10),

  // 剥头皮与止损
  scalpTPpct: parseFloat(process.env.SCALP_TP_PCT || '0.25'), // 0.25%
  globalStopLossPct: parseFloat(process.env.GLOBAL_STOP_LOSS_PCT || '6'),

  // 费用、滑点与资金费率估计（实盘请根据账户 / 交易对调整）
  makerFeePct: parseFloat(process.env.MAKER_FEE_PCT || '0.0002'), // 0.02%
  takerFeePct: parseFloat(process.env.TAKER_FEE_PCT || '0.0004'), // 0.04%
  estimatedSlippagePct: parseFloat(process.env.ESTIMATED_SLIPPAGE_PCT || '0.0008'), // 0.08% 估计
  // funding fee is paid/收取每个 funding interval，给出每小时或每期估计（以百分比计）
  estimatedFundingRatePctPer8h: parseFloat(process.env.EST_FUNDING_8H_PCT || '0.0001'), // 0.01% 每8小时假设

  // 轮询与持久化
  pollIntervalMs: parseInt(process.env.POLL_INTERVAL_MS || '3000', 10),
  stateFile: './state.json',
  maxConcurrentOrders: 30, // safety

  // 下单精度（需按交易对实际规则调整）
  symbolLotSize: {
    stepSize: parseFloat(process.env.SYMBOL_STEP_SIZE || '0.0001'),
    minQty: parseFloat(process.env.SYMBOL_MIN_QTY || '0.001')
  },

  // user data stream 保活间隔（ms）
  listenKeyKeepaliveMs: parseInt(process.env.LISTENKEY_KEEPALIVE_MS || String(60 * 1000 * 30), 10) // 30min
};

module.exports = cfg;