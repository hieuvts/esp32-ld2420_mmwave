const express = require('express');
const { analyzePatterns } = require('../services/patterns');

const WINDOWS_MS = {
  '24h': 24 * 3600 * 1000,
  '7d': 7 * 24 * 3600 * 1000,
  '30d': 30 * 24 * 3600 * 1000,
};

const clamp = (v, fallback, min, max) => Math.min(Math.max(Number(v) || fallback, min), max);

// GET /api/patterns?window=7d&closeCm=110&lingerSec=15
module.exports = function patternsRoutes({ repo, config }) {
  const router = express.Router();

  router.get('/api/patterns', (req, res) => {
    const win = WINDOWS_MS[req.query.window] ? String(req.query.window) : req.query.window === 'all' ? 'all' : '7d';
    const closeCm = clamp(req.query.closeCm, 110, 20, 600);
    const lingerSec = clamp(req.query.lingerSec, 15, 3, 600);
    const sinceMs = WINDOWS_MS[win] ? Date.now() - WINDOWS_MS[win] : 0;

    const report = analyzePatterns(repo.listSince(sinceMs), { tz: config.TZ, closeCm, lingerSec });

    res.json({
      tz: config.TZ,
      params: { window: win, closeCm, lingerSec },
      summary: repo.getSummary(),
      ...report,
      recent_raw: repo.listRecent(30),
    });
  });

  return router;
};
