const express = require('express');
const { analyzePatterns, resolveWindowRange } = require('../services/patterns');

const clamp = (v, fallback, min, max) => Math.min(Math.max(Number(v) || fallback, min), max);

// GET /api/patterns?window=24h&closeCm=110&lingerSec=15
module.exports = function patternsRoutes({ repo, config }) {
  const router = express.Router();

  router.get('/api/patterns', (req, res) => {
    const summary = repo.getSummary();
    const nowMs = Date.now();
    const range = resolveWindowRange(String(req.query.window || '24h'), {
      nowMs,
      tz: config.TZ,
      firstAtMs: summary?.first_at || null,
    });

    const closeCm = clamp(req.query.closeCm, 110, 20, 600);
    const lingerSec = clamp(req.query.lingerSec, 15, 3, 600);

    const rows = repo.listBetween(range.startMs, range.endMs);
    const report = analyzePatterns(rows, {
      tz: config.TZ,
      closeCm,
      lingerSec,
      now: Math.min(nowMs, range.endMs),
      startMs: range.startMs,
      endMs: range.endMs,
    });

    res.json({
      tz: config.TZ,
      params: {
        window: range.window,
        start_at: range.startMs,
        end_at: range.endMs,
        closeCm,
        lingerSec,
      },
      summary,
      ...report,
      recent_raw: repo.listRecent(30),
    });
  });

  return router;
};
