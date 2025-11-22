# ETH/USDT 永续合约量化 Bot (Grid + Martingale + Scalp)

说明（快速上手）：
1. 在服务器上安装 Node 18+，克隆项目。
2. 复制 `.env.example` 为 `.env` 并填写 Binance API Key/Secret 与参数。
3. 安装依赖：
   npm install
4. 先在测试网验证：将 USE_TESTNET=true，确保 API Key 为测试网 Key。
5. 启动：
   pm2 start ecosystem.config.js
   或者直接： node src/bot.js

主要特性：
- 在基准价两侧布置网格限价单（可下 BUY / SELL）。
- 网格成交后触发剥头皮小额止盈单（快速平仓）。
- 若价格继续逆向，会按马丁倍数下安全单以摊薄成本。
- 状态持久化到 state.json，重启后继续。
- 基本风控：最大加仓层数、全局止损提醒、最大风险资金限制。

重要安全提示：
- 强烈建议先在测试网和小资金上反复验证逻辑与参数。
- 网格+马丁为高风险策略，请限定最大投入与严格止损。
- 本仓位管理与资金计算为简化实现，实盘务必加强 slippage、手续费、资金占用等计算。

pm2 示例配置：
- 使用 `pm2 start ecosystem.config.js` 启动（示例在仓库根目录）。

如需功能增强（择一或多项）：
- 真正的成交回调（使用 Websocket/usdm user data stream）替代轮询，提高反应速度；
- 动态网格（基于波动率或 ATR 自动调节网格间距与数量）；
- 更严谨的资金管理（按账户余额自动调整每单 USD 尺寸）；
- 完整回测模块。

免责声明：代码仅为范例参考，不构成投资建议。实盘前请充分测试并承担风险。