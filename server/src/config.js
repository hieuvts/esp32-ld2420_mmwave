const path = require('node:path');

// Single place for all environment-driven settings
module.exports = {
  PORT: Number(process.env.PORT || 8080),
  DB_PATH: process.env.DB_PATH || path.join(__dirname, '..', 'data', 'radar.db'),
  TZ: process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone,
};
