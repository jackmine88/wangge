/**
 * 主入口：初始化交易客户端，设置杠杆/对冲模式，
 * 启动 user data websocket（exch.startUserDataStream），
 * 等待用户流就绪或短超时后调用 strategy.runOnce() 初始化网格并进入定期 reconcilation。
 *
 * 本文件已修改为在启动时主动调用 exch.startUserDataStream() 并在收到首个 user data 事件或超时后继续启动策略。
 */

const cfg = require('./config');
const exch = require('./exchange');
const strategy = require('./strategy');
const logger = require('./logger');

async function startUserDataStreamWithRetry(retries = 3, delayMs = 3000) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const emitter = await exch.startUserDataStream(); // may throw
      // wait for either a first user event (orderUpdate/accountUpdate/userData) or a short timeout
      const ready = await new Promise((resolve) => {
        let finished = false;
        const timeout = setTimeout(() => {
          if (!finished) {
            finished = true;
            resolve(false); // timed out
          }
        }, 3000);

        const onEvent = () => {
          if (!finished) {
            finished = true;
            clearTimeout(timeout);
            resolve(true);
          }
        };

        emitter.once('orderUpdate', onEvent);
        emitter.once('accountUpdate', onEvent);
        emitter.once('userData', onEvent);
      });

      if (ready) {
        logger.info(`User data stream started (attempt ${attempt}) and received an initial event.`);
      } else {
        logger.info(`User data stream started (attempt ${attempt}) but no initial user event within timeout.`);
      }
      return emitter;
    } catch (err) {
      logger.error(`startUserDataStream attempt ${attempt} failed: ${err.message || err}`);
      if (attempt < retries) {
        logger.info(`Retrying startUserDataStream in ${delayMs}ms...`);
        await new Promise(r => setTimeout(r, delayMs));
      } else {
        throw err;
      }
    }
  }
}

async function main() {
  if (!cfg.apiKey || !cfg.apiSecret) {
    logger.error('Missing API Key / Secret in env. Abort.');
    process.exit(1);
  }

  // init REST client
  exch.initClient();

  // set leverage (best-effort)
  try {
    await exch.setLeverage(cfg.symbol, cfg.leverage);
  } catch (err) {
    logger.warn('setLeverage failed: ' + (err.message || err));
  }

  // try to set hedge mode
  try {
    await exch.setHedgeMode(true);
  } catch (err) {
    logger.warn('setHedgeMode failed or not supported: ' + (err.message || err));
  }

  // start user data stream and wait for short readiness
  try {
    await startUserDataStreamWithRetry(4, 3000);
  } catch (err) {
    logger.error('Failed to start user data stream after retries: ' + (err.message || err));
    logger.warn('Continuing in degraded mode (no user data stream). Strategy will still try to run but responsiveness will be reduced.');
  }

  // Run strategy initialization once (will subscribe to events inside)
  try {
    await strategy.runOnce();
  } catch (err) {
    logger.error('strategy.runOnce failed: ' + (err.message || err));
  }

  // Periodic reconciliation / safety-run
  setInterval(async () => {
    try {
      await strategy.runOnce();
    } catch (err) {
      logger.error('Periodic strategy.runOnce err: ' + (err.message || err));
    }
  }, cfg.pollIntervalMs);

  logger.info('Bot started for ' + cfg.symbol);
}

// graceful shutdown: stop user data stream and exit
async function shutdown(signal) {
  try {
    logger.info(`Received ${signal}, shutting down...`);
    try {
      await exch.stopUserDataStream();
      logger.info('User data stream stopped.');
    } catch (err) {
      logger.warn('Error stopping user data stream: ' + (err.message || err));
    }
    // allow strategy to perform cleanup if it exposes such method in future
    setTimeout(() => {
      logger.info('Shutdown complete, exiting.');
      process.exit(0);
    }, 1000);
  } catch (err) {
    logger.error('Shutdown err: ' + (err.message || err));
    process.exit(1);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (r) => logger.error('unhandledRejection: ' + (r && (r.stack || r.message) || r)));
process.on('uncaughtException', (err) => {
  logger.error('uncaughtException: ' + (err && (err.stack || err.message) || err));
  // try to shutdown gracefully
  shutdown('uncaughtException');
});

main().catch(err => {
  logger.error('Fatal err on start: ' + (err && (err.stack || err.message) || err));
  process.exit(1);
});