// Dry run: show which grid orders WOULD be placed without executing placeLimitOrder
// Usage: node scripts/dry_run_init.js
const cfg = require('../src/config');
const exch = require('../src/exchange');

(async ()=>{
  try {
    console.log('Fetching ticker...');
    const t = await exch.fetchTicker(cfg.symbol);
    const center = t && t.price;
    if(!center){ console.error('Cannot fetch ticker'); process.exit(1); }
    console.log('Center price:', center);
    const up = [], down = [];
    for (let i = 1; i <= (cfg.gridUpDown || 4); i++){
      const pct = (cfg.gridStepPct || 0.5) * i / 100.0;
      up.push(center * (1 + pct));
      down.push(center * (1 - pct));
    }
    up.sort((a,b)=>a-b);
    down.sort((a,b)=>a-b).reverse();
    console.log('Planned DOWN grid:');
    for (let i=0;i<down.length;i++){
      const price = (typeof exch.roundPrice === 'function') ? exch.roundPrice(cfg.symbol, down[i]) : Number(down[i].toFixed(cfg.pricePrecision||2));
      const usdSize = cfg.baseOrderUSD;
      const qty = (typeof exch.usdToQty === 'function') ? exch.usdToQty(usdSize, price) : (usdSize/price);
      const est = (typeof exch.estimateOrderImpact === 'function') ? exch.estimateOrderImpact(qty, price, false) : { notional: qty*price, feeUsd: 0, slippageUsd: 0 };
      console.log(` BUY lvl ${i+1}: price=${price}, qty=${qty}, estNotional=${(est.notional||qty*price).toFixed(4)}, fee=${(est.feeUsd||0).toFixed(6)}, slip=${(est.slippageUsd||0).toFixed(6)}`);
    }
    console.log('Planned UP grid:');
    for (let i=0;i<up.length;i++){
      const price = (typeof exch.roundPrice === 'function') ? exch.roundPrice(cfg.symbol, up[i]) : Number(up[i].toFixed(cfg.pricePrecision||2));
      const usdSize = cfg.baseOrderUSD;
      const qty = (typeof exch.usdToQty === 'function') ? exch.usdToQty(usdSize, price) : (usdSize/price);
      const est = (typeof exch.estimateOrderImpact === 'function') ? exch.estimateOrderImpact(qty, price, false) : { notional: qty*price, feeUsd: 0, slippageUsd: 0 };
      console.log(` SELL lvl ${i+1}: price=${price}, qty=${qty}, estNotional=${(est.notional||qty*price).toFixed(4)}, fee=${(est.feeUsd||0).toFixed(6)}, slip=${(est.slippageUsd||0).toFixed(6)}`);
    }
    console.log('Dry run completed.');
    process.exit(0);
  } catch (e) {
    console.error('dry run err:', e && (e.response? JSON.stringify(e.response.data): e.message));
    process.exit(1);
  }
})();