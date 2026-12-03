'use strict';

const crypto = require('crypto');

let ephemeralSalt = null;
const PLACEHOLDER_SALT = 'change-me-to-a-random-64-char-hex-string-in-production';

function getFractalSalt() {
  const configuredSalt = process.env.FRACTAL_SALT;
  if (configuredSalt && configuredSalt !== PLACEHOLDER_SALT) return configuredSalt;
  if (!ephemeralSalt) {
    ephemeralSalt = crypto.randomBytes(32).toString('hex');
    const isProduction = process.env.REPLIT_DEPLOYMENT === '1' || process.env.NODE_ENV === 'production';
    if (!isProduction) {
      console.warn('⚠️  FRACTAL_SALT not set — one ephemeral development salt is active; IDs and capsule proofs will not survive restart.');
    }
  }
  return ephemeralSalt;
}

module.exports = { getFractalSalt };