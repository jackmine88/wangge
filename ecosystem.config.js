module.exports = {
  apps: [
    {
      name: 'ethusdt-grid-bot',
      script: 'src/bot.js',
      env: {
        NODE_ENV: 'production'
      },
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      watch: false,
      max_restarts: 10
    }
  ]
};