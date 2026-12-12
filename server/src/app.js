const path = require('node:path');
const express = require('express');

const healthRoutes = require('./routes/health');
const radarRoutes = require('./routes/radar');
const eventsRoutes = require('./routes/events');
const patternsRoutes = require('./routes/patterns');
const deviceHealthRoutes = require('./routes/deviceHealth');

// Builds the Express app. Kept separate from listen() so it can be reused in tests.
function createApp({ repo, config }) {
  const app = express();

  // Trust LAN reverse proxies (Traefik) so req.ip reads X-Forwarded-For (the real ESP32 IP)
  app.set('trust proxy', 'loopback, linklocal, uniquelocal');
  app.use(express.json({ limit: '16kb' }));

  const deps = { repo, config };
  app.use(healthRoutes(deps));
  app.use(radarRoutes(deps));
  app.use(eventsRoutes(deps));
  app.use(patternsRoutes(deps));
  app.use(deviceHealthRoutes(deps));

  // Local offline vendor assets from node_modules (no external CDN, no bundler)
  const vendorRoot = path.join(__dirname, '..', 'node_modules');
  app.use('/vendor/bootstrap', express.static(path.join(vendorRoot, 'bootstrap', 'dist')));
  app.use('/vendor/chartjs', express.static(path.join(vendorRoot, 'chart.js', 'dist')));
  app.use('/vendor/chartjs-zoom', express.static(path.join(vendorRoot, 'chartjs-plugin-zoom', 'dist')));

  // Dashboard: plain static files (index.html, css/, js/) — no build step
  app.use(express.static(path.join(__dirname, '..', 'public')));

  return app;
}

module.exports = { createApp };
