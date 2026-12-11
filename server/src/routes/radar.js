const express = require('express');

const toInt = (v) => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : 0);

// POST /api/radar — ingestion endpoint called by the ESP32 (REPORT_TO_URL)
module.exports = function radarRoutes({ repo }) {
  const router = express.Router();

  router.post('/api/radar', (req, res) => {
    const body = req.body || {};
    if (typeof body.presence === 'undefined') {
      return res.status(400).json({ ok: false, error: 'Missing presence field' });
    }

    const event = {
      receivedAt: Date.now(),
      espTs: toInt(body.timestamp),
      presence: body.presence ? 1 : 0,
      distanceCm: toInt(body.distance_cm),
      mode: typeof body.mode === 'string' ? body.mode.slice(0, 16) : 'unknown',
      // req.ip honours X-Forwarded-For from Traefik ("trust proxy" in app.js)
      sourceIp: (req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, ''),
    };

    const id = repo.insertEvent(event);
    console.log(
      `[${new Date(event.receivedAt).toISOString()}] #${id} presence=${event.presence ? 'ON ' : 'OFF'} ` +
        `dist=${event.distanceCm}cm mode=${event.mode} ip=${event.sourceIp}`
    );
    res.json({ ok: true, id });
  });

  return router;
};
