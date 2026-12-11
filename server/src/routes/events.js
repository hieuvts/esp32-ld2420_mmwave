const express = require('express');

// GET /api/events (raw rows) and DELETE /api/events (clear database)
module.exports = function eventsRoutes({ repo, config }) {
  const router = express.Router();

  router.get('/api/events', (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 5000);
    res.json({
      tz: config.TZ,
      summary: repo.getSummary(),
      recent: repo.listRecent(limit),
    });
  });

  // Requires an explicit { "confirm": "CLEAR" } body so it can't be triggered by accident
  router.delete('/api/events', (req, res) => {
    if (req.body?.confirm !== 'CLEAR') {
      return res.status(400).json({ ok: false, error: 'Confirmation required' });
    }
    const deleted = repo.clearAll();
    console.log(`[${new Date().toISOString()}] Cleared ${deleted} radar_events rows (ip=${req.ip || ''})`);
    res.json({ ok: true, deleted });
  });

  return router;
};
