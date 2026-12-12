// Entry point: wire config + database + app, start listening, shut down cleanly.
const config = require('./src/config');
const { openDb } = require('./src/db');
const { createApp } = require('./src/app');

const repo = openDb(config.DB_PATH);
const app = createApp({ repo, config });

const server = app.listen(config.PORT, '0.0.0.0', () => {
  console.log(`[Collector] Listening on http://0.0.0.0:${config.PORT} (DB: ${config.DB_PATH}, TZ: ${config.TZ})`);
});

// Keep idle sockets open longer than Traefik's 60s default upstream pool timeout (prevents 502 races)
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

function shutdown() {
  console.log('\n[Collector] Shutting down...');
  server.close(() => {
    repo.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
