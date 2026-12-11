const express = require('express');

// GET /healthz — used by the Docker healthcheck (Arcane "Healthy" badge)
module.exports = function healthRoutes() {
  const router = express.Router();
  router.get('/healthz', (_req, res) => res.json({ ok: true }));
  return router;
};
